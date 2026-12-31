// 每日任务调度器 —— 把原来塞在 4 条 cron 里的循环拆成可持久化的「队列 + 每 10 分钟小步推进」
//
// 背景（Workers 免费版）：每次调用只有 10ms CPU、最多 50 个子请求、KV 每天 1000 次写、账号级 5 条 cron。
// 旧实现一条 cron 里连续打几十个子请求，CPU 直接 20~60ms。现在只保留 1 条 cron：
//   - 每 10 分钟一次 tick（1,11,21,31,41,51 * * * *），最多执行 3 个子请求
//   - 每天的网易云云贝（00:10）/ 概念版（01:10）/ 豪华 VIP + 金币 A（01:20）/ 金币 B（02:40）计划由 tick 按北京时间判断到期后入队，
//     等价于原来多条定点 cron，但不再占用 cron 额度（账号只用了 2/5 条：本 Worker 1 条 + workbuddy 1 条）
//   - 所有流程进度/游标落在 KV（queue / coin_state(_std) / state(_std) / netease_state），可跨 tick 续跑
//
// 队列 job 类型：
//   netease  网易云云贝（多阶段状态机，每步 1 个子请求；等待/冷却不耗预算）
//   concept  概念版签到（1 个子请求一步：验 token → 周日刷新 → 听歌 → 广告×8 → VIP 到期）
//   svip     豪华 VIP（1 个子请求一步：task/info → 礼品详情 → submit×N → 复查 → 兑换 → 确认）
//   farm     金币批次 A/B（复用 runCoinFarm，每次把剩余预算花完）
//   chest    宝箱 1105（常驻，按 next_award_time 到点领）
//   meal     餐补 1108（常驻，每小时查一次 info）
//   exchange 兑换豪华 VIP（常驻，余额/金币够了才发起新一轮尝试）
import { beijingDate } from './checkin.js';
import {
  getUsers,
  getCoinState,
  saveCoinState,
  saveState,
  getNeteaseUsers,
  saveNeteaseState,
} from './store.js';
import { makeNeteaseJob, neteaseOpaqueId, stepNetease } from './netease/task.js';
import {
  runCoinFarm,
  runChest,
  runExchange,
  ensureCoinDay,
  makeBudget,
  beijingHour,
  getUserState,
  EXCHANGE_LADDER,
} from './coin.js';
import {
  deriveDevice,
  svipTaskInfo,
  svipGiftDetail,
  svipSubmit,
  svipExchange,
  parseTaskInfo,
  parseGiftDetail,
  parseSubmit,
  parseExchange,
  limitText,
  SVIP_GIFT_ID,
} from './kugou/svip.js';
import {
  loginByToken,
  userDetail,
  youthListenSong,
  youthVip,
  userVipDetail,
} from './kugou/endpoints.js';
import { sendWecomMessage, formatDailyReport, formatTokenWarning } from './notify.js';
import { fetchFreshTokens, tryReplenishTokens } from './mint.js';

/** 调度队列的 cron 表达式（需与 wrangler.jsonc 保持一致） */
export const TICK_CRON = '1,6,11,16,21,26,31,36,41,46,51,56 * * * *';
/** 每次 tick 最多消耗的子请求数（10ms CPU 下留足余量） */
export const TICK_SUBREQ_LIMIT = 24;

const QUEUE_KEY = 'queue';
const MANUAL_PLAN_KEY = 'plan_manual';
// 每日计划的北京时间（当天第几分钟）：网易云云贝 00:10、概念版 01:10、豪华 VIP + 金币 A 01:20、金币 B 02:40
const PLAN_AT_MIN = { netease: 10, concept: 70, svip: 80, coinb: 160 };
// 队列刚建立（新的一天 / 新部署）时，计划时间已过去超过这个分钟数就不再补跑当天计划（避免中午部署把当天任务重跑一遍）
const FRESH_SKIP_GRACE_MIN = 30;
const RECURRING = ['chest', 'meal', 'exchange'];
const EXCHANGE_RETRY_MS = 30 * 60 * 1000;

/* ─────────────── 小工具 ─────────────── */

function maskIdentifier(value) {
  const s = String(value ?? '');
  if (s.length === 0) return '';
  if (s.length <= 2) return '*'.repeat(s.length);
  if (s.length <= 6) return `${s[0]}***${s[s.length - 1]}`;
  return `${s.slice(0, 3)}***${s.slice(-2)}`;
}

function maskDisplayName(name) {
  const s = String(name ?? '');
  if (s.length === 0) return '';
  if (s.length === 1) return `${s[0]}********`;
  if (s.length === 2) return `${s[0]}********${s[1]}`;
  return `${s.slice(0, 3)}***${s.slice(-2)}`;
}

function displayName(user) {
  return user.nickname ? maskDisplayName(user.nickname) : maskIdentifier(user.userid);
}

/** 北京时间当天第几分钟（0~1439） */
function beijingMinuteOfDay() {
  const bj = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return bj.getUTCHours() * 60 + bj.getUTCMinutes();
}

function parseJson(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 把刷新后的 token 写回对应账号池（尽量少写：仅 token 真变了才 put） */
async function saveUserToken(env, kind, uid, token) {
  const key = kind === 'std' ? 'userinfo_std' : 'userinfo';
  const raw = await env.KG_KV.get(key);
  let list = parseJson(raw);
  if (!Array.isArray(list)) return;
  let changed = false;
  for (const u of list) {
    if (String(u?.userid) === String(uid) && u.token !== token) {
      u.token = token;
      changed = true;
    }
  }
  if (changed) await env.KG_KV.put(key, JSON.stringify(list));
}

/* ─────────────── 概念版签到（checkinOne 的可暂停状态机） ─────────────── */

function summarizeResponse(resp) {
  const b = resp?.body ?? resp;
  if (!b || typeof b !== 'object') return { raw: String(b).slice(0, 200) };
  return {
    status: b.status,
    error_code: b.error_code,
    code: b.code,
    msg: b.msg || b.message || b.error,
  };
}

function makeConceptJob(user, kind, uid, trigger, id) {
  const bj = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return {
    id,
    type: 'concept',
    kind,
    uid,
    trigger,
    cur: {
      stage: 'detail',
      isSunday: bj.getUTCDay() === 0,
      safeNickname: '',
      adTries: 0,
      claimTotal: 0,
      claimCount: 0,
      adFailed: false,
      listenStatus: '未知',
      vipExpiry: '未知',
      logs: [],
    },
  };
}

async function stepConcept(job, user, budget, env) {
  const cur = job.cur;
  const logs = cur.logs;
  const add = (level, msg) => logs.push({ level, msg, t: Date.now() });
  const finish = (extra) => ({
    done: true,
    result: {
      nickname: cur.safeNickname || maskIdentifier(user.userid),
      status: '失败',
      listen: cur.listenStatus || '未知',
      vipClaim: `${cur.claimCount || 0}/${cur.claimTotal || 0}`,
      vipExpiry: cur.vipExpiry || '未知',
      error: '',
      logs,
      ...extra,
    },
  });

  if (budget.left < 1) return { done: false };

  if (cur.stage === 'detail') {
    budget.take();
    let res;
    try {
      res = await userDetail(user);
    } catch (e) {
      add('error', `token 验证请求失败: ${e?.body?.msg || e?.message || e}`);
      return finish({
        status: '失败',
        listen: '未知',
        vipClaim: '0/0',
        vipExpiry: '未知',
        error: 'token 验证请求失败',
      });
    }
    if (res?.body?.data?.nickname == null) {
      add('error', `token 过期或账号不存在, userid: ${maskIdentifier(user.userid)}`);
      return finish({
        status: '失败',
        listen: '账号不存在',
        vipClaim: '0/8',
        vipExpiry: '未知',
        error: 'token过期或账号不存在',
      });
    }
    cur.safeNickname = maskDisplayName(res.body.data.nickname);
    add('info', `账号 ${cur.safeNickname} 开始领取VIP...`);
    cur.stage = cur.isSunday ? 'refresh' : 'listen';
    return { done: false };
  }

  if (cur.stage === 'refresh') {
    budget.take();
    try {
      const refreshToken = await loginByToken(user);
      if (
        refreshToken?.body?.status == 1 &&
        refreshToken?.body?.data?.token &&
        refreshToken.body.data.token !== user.token
      ) {
        const fresh = refreshToken.body.data.token;
        user.token = fresh;
        await saveUserToken(env, job.kind, job.uid, fresh);
        add('warn', `账号 ${cur.safeNickname} 需要刷新token`);
      }
    } catch (e) {
      add('warn', `token 刷新失败（不影响本次签到）: ${e?.body?.msg || e?.message || e}`);
    }
    cur.stage = 'listen';
    return { done: false };
  }

  if (cur.stage === 'listen') {
    budget.take();
    add('info', '开始听歌领取VIP...');
    try {
      const listen = await youthListenSong(user);
      if (listen?.body?.status === 1) {
        add('success', '听歌领取成功');
        cur.listenStatus = '成功';
      } else if (listen?.body?.error_code === 130012) {
        add('success', '今日已领取');
        cur.listenStatus = '今日已领取';
      } else {
        add('error', `听歌领取失败: ${JSON.stringify(summarizeResponse(listen))}`);
        cur.listenStatus = '失败';
      }
    } catch (e) {
      if (e?.body?.error_code === 130012) {
        add('success', '今日已领取');
        cur.listenStatus = '今日已领取';
      } else {
        add('error', `听歌领取异常: ${JSON.stringify(e?.body || e?.message || e)}`);
        cur.listenStatus = '失败';
      }
    }
    add('info', '开始领取VIP(广告)...');
    cur.stage = 'ad';
    return { done: false };
  }

  if (cur.stage === 'ad') {
    const i = (cur.adTries || 0) + 1;
    cur.adTries = i;
    budget.take();
    let stop = false;
    try {
      const ad = await youthVip(user);
      cur.claimTotal = i;
      if (ad?.body?.status === 1) {
        add('success', `第${i}次领取成功`);
        cur.claimCount = (cur.claimCount || 0) + 1;
        if (i >= 8) stop = true;
      } else if (ad?.body?.error_code === 30002) {
        add('info', '今天次数已用光');
        stop = true;
      } else {
        add('error', `第${i}次领取失败: ${JSON.stringify(summarizeResponse(ad))}`);
        cur.adFailed = true;
        stop = true;
      }
    } catch (e) {
      if (e?.body?.error_code === 30002) {
        add('info', '今天次数已用光');
        stop = true;
      } else {
        add('error', `第${i}次领取异常: ${JSON.stringify(e?.body || e?.message || e)}`);
        cur.adFailed = true;
        stop = true;
      }
    }
    if (stop) cur.stage = 'vipdetail';
    return { done: false };
  }

  if (cur.stage === 'vipdetail') {
    budget.take();
    let vipDetailFailed = false;
    try {
      const vip_details = await userVipDetail(user);
      if (
        vip_details?.body?.status === 1 &&
        Array.isArray(vip_details.body.data?.busi_vip) &&
        vip_details.body.data.busi_vip.length > 0
      ) {
        cur.vipExpiry = vip_details.body.data.busi_vip[0].vip_end_time;
        add('info', `VIP到期时间：${cur.vipExpiry}`);
      } else {
        add('error', '获取VIP详情失败');
        vipDetailFailed = true;
      }
    } catch (e) {
      add('error', `获取VIP详情异常: ${JSON.stringify(e?.body || e?.message || e)}`);
      vipDetailFailed = true;
    }
    const hasError = cur.listenStatus === '失败' || cur.adFailed || vipDetailFailed;
    const status = hasError
      ? (cur.claimCount || 0) > 0 || cur.listenStatus === '成功'
        ? '部分失败'
        : '失败'
      : '成功';
    return finish({ status, error: hasError ? '详见日志' : '' });
  }

  return finish({ error: '未知阶段' });
}

/* ─────────────── 豪华 VIP（svipOne 的可暂停状态机） ─────────────── */

function svipErrorCode(body) {
  return Number(body?.errcode || body?.error_code || 0);
}

function describeSvipError(body) {
  const code = svipErrorCode(body);
  if (code === 11005) return '该账号暂无豪华 VIP 领取资格';
  if (code === 11002) return '登录态已失效，请重新扫码';
  const msg = body?.error || '';
  return msg || `请求失败${code ? `（${code}）` : ''}`;
}

function makeSvipJob(user, kind, uid, trigger, id) {
  return {
    id,
    type: 'svip',
    kind,
    uid,
    trigger,
    cur: {
      stage: 'info',
      refreshed: false,
      needRefresh: false,
      nickname: displayName(user),
      logs: [{ level: 'info', msg: '开始检查今日豪华 VIP 状态', t: Date.now() }],
      done: 0,
      max: 5,
      coins: 0,
      giftId: SVIP_GIFT_ID,
      unitCoins: 1000,
      orderNo: '',
      exchangeCoins: 0,
      pendingFail: '',
      pendingFailCode: 0,
    },
  };
}

async function stepSvip(job, user, budget, env) {
  const cur = job.cur;
  const logs = cur.logs;
  const add = (level, msg) => logs.push({ level, msg, t: Date.now() });
  const finish = (extra) => ({
    done: true,
    result: {
      nickname: cur.nickname,
      status: '失败',
      done: cur.done || 0,
      max: cur.max || 5,
      coins: cur.coins || 0,
      gift: '1天豪华VIP',
      orderNo: cur.orderNo || '',
      error: '',
      logs,
      ...extra,
    },
  });

  if (budget.left < 1) return { done: false };
  const device = deriveDevice(user);

  try {
    if (cur.stage === 'info') {
      budget.take();
      const infoBody = await svipTaskInfo(user, device);
      const code = svipErrorCode(infoBody);
      if (code === 11002 && !cur.refreshed) {
        cur.refreshed = true;
        cur.pendingFail = describeSvipError(infoBody);
        cur.pendingFailCode = code;
        add('warn', '登录态失效，尝试刷新 token');
        cur.stage = 'refresh';
        return { done: false };
      }
      const info = parseTaskInfo(infoBody);
      if (!info.ok) {
        const msg = describeSvipError(infoBody) || info.error;
        add('error', msg);
        return finish({ status: code === 11005 ? '无资格' : '失败', error: msg });
      }
      add('info', `今日进度 ${info.done}/${info.max}，单档 ${info.unitCoins} 币，礼品 ${info.giftId}`);
      if (!info.eligible) {
        add('warn', '该账号暂无领取资格');
        return finish({
          status: '无资格',
          done: info.done,
          max: info.max,
          error: '暂无领取资格',
        });
      }
      if (info.exchangeStatus === 2) {
        add('info', '今天已经领取过豪华 VIP，无需重复领取');
        return finish({
          status: '已领取过',
          done: info.done,
          max: info.max,
          orderNo: info.orderNo,
          gift: '1天豪华VIP',
        });
      }
      cur.giftId = info.giftId || SVIP_GIFT_ID;
      cur.unitCoins = info.unitCoins || 1000;
      cur.max = info.max || 5;
      cur.done = info.done || 0;
      cur.stage = 'detail';
      return { done: false };
    }

    if (cur.stage === 'refresh') {
      budget.take();
      try {
        const r = await loginByToken(user);
        const fresh = r?.body?.data?.token;
        if (r?.body?.status === 1 && fresh && fresh !== user.token) {
          user.token = fresh;
          await saveUserToken(env, job.kind, job.uid, fresh);
          cur.needRefresh = true;
          add('info', 'token 已刷新');
          cur.stage = 'info';
          return { done: false };
        }
      } catch (e) {
        add('warn', `token 刷新失败: ${e?.body?.msg || e?.message || e}`);
      }
      const msg = cur.pendingFail || '登录态已失效，请重新扫码';
      add('error', msg);
      return finish({ status: cur.pendingFailCode === 11005 ? '无资格' : '失败', error: msg });
    }

    if (cur.stage === 'detail') {
      budget.take();
      const detail = parseGiftDetail(await svipGiftDetail(user, device, cur.giftId));
      if (!detail.ok) {
        const msg = describeSvipError({ errcode: detail.errcode, error: detail.error });
        add('error', `礼品详情查询失败：${msg}`);
        return finish({ status: '失败', done: cur.done, max: cur.max, error: msg });
      }
      if (detail.weekExceeded || detail.dayLimitHit || detail.userLimitHit || detail.intervalExceeded) {
        const msg = `当前不可领取（${limitText(detail)}）`;
        add('warn', msg);
        return finish({ status: '跳过', done: cur.done, max: cur.max, error: msg });
      }
      cur.stage = cur.done < cur.max ? 'submit' : 'detail2';
      return { done: false };
    }

    if (cur.stage === 'submit') {
      if (cur.done >= cur.max) {
        cur.stage = 'detail2';
        return { done: false };
      }
      budget.take();
      const i = cur.done;
      const got = parseSubmit(await svipSubmit(user, device, cur.unitCoins));
      if (!got.ok || got.coins <= 0) {
        const msg = `第 ${i + 1} 档执行失败: ${describeSvipError({ errcode: got.errcode, error: got.error })}`;
        add('error', msg);
        return finish({ status: '失败', done: cur.done, max: cur.max, coins: cur.coins, error: msg });
      }
      cur.coins = (cur.coins || 0) + got.coins;
      cur.done = i + 1;
      add('info', `第 ${cur.done}/${cur.max} 档完成，+${got.coins} 币（本轮累计 ${cur.coins}）`);
      if (cur.done >= cur.max) cur.stage = 'detail2';
      return { done: false };
    }

    if (cur.stage === 'detail2') {
      budget.take();
      const detail = parseGiftDetail(await svipGiftDetail(user, device, cur.giftId));
      if (!detail.ok) {
        const msg = describeSvipError({ errcode: detail.errcode, error: detail.error });
        add('error', `兑换前复查失败：${msg}`);
        return finish({ status: '失败', done: cur.done, max: cur.max, coins: cur.coins, error: msg });
      }
      if (!detail.canExchange) {
        const msg = `当前不可领取（${limitText(detail)}）`;
        add('warn', msg);
        return finish({ status: '未达标', done: cur.done, max: cur.max, coins: cur.coins, error: msg });
      }
      add('info', `正在兑换（需要 ${detail.coins} 币）`);
      cur.exchangeCoins = detail.coins;
      cur.stage = 'exchange';
      return { done: false };
    }

    if (cur.stage === 'exchange') {
      budget.take();
      const exchange = parseExchange(
        await svipExchange(user, device, cur.exchangeCoins, cur.giftId)
      );
      if (!exchange.ok) {
        if (exchange.alreadyClaimed) {
          add('info', exchange.message);
          return finish({
            status: '已领取过',
            done: cur.done,
            max: cur.max,
            coins: cur.coins,
            error: '',
          });
        }
        add('error', exchange.message);
        return finish({
          status: '失败',
          done: cur.done,
          max: cur.max,
          coins: cur.coins,
          error: exchange.message,
        });
      }
      cur.orderNo = exchange.orderNo || '';
      cur.stage = 'confirm';
      return { done: false };
    }

    if (cur.stage === 'confirm') {
      budget.take();
      try {
        const after = parseTaskInfo(await svipTaskInfo(user, device));
        if (after.ok && after.orderNo) cur.orderNo = after.orderNo;
        if (after.ok) cur.done = Math.max(cur.done, after.done);
      } catch {
        /* 复查失败不影响结果 */
      }
      add('info', `已领取 1 天豪华 VIP${cur.orderNo ? `，订单号 ${cur.orderNo}` : ''}`);
      return finish({
        status: '已领取',
        done: cur.done,
        max: cur.max,
        coins: cur.coins,
        orderNo: cur.orderNo,
        error: '',
      });
    }
  } catch (e) {
    const msg = e?.body?.msg || e?.message || String(e);
    add('error', `流程异常: ${msg}`);
    return finish({ status: '失败', error: msg });
  }

  return finish({ error: '未知阶段' });
}

/* ─────────────── 兑换尝试状态机 ─────────────── */

function nextGiftCost(ex, target = 2) {
  const days = Number(ex.days || 0);
  const remaining = target - days;
  if (remaining <= 0) return 0;
  for (const gift of EXCHANGE_LADDER) {
    if (ex.used && ex.used[gift.id]) continue;
    if (gift.days > remaining) continue;
    return gift.coins;
  }
  return 0;
}

/** 是否该发起/续跑一次兑换尝试；是则返回 attemptKey */
function pickExchangeAttempt(st, nowMs) {
  const ex = st.exchange;
  if (Number(ex.days || 0) >= 2) {
    ex.need = 0;
    return null;
  }
  if (ex.pass && ex.pass !== ex.blocked) return ex.pass;
  if (ex.pick) return ex.pass || null;

  const nextCost = nextGiftCost(ex, 2);
  if (!nextCost) {
    ex.need = 0;
    return null;
  }
  const need = !!ex.need;
  const bal = ex.balance == null ? null : Number(ex.balance);
  const delta = Number(st.coins || 0) - Number(ex.coinMark || 0);
  const retryAt = Number(ex.retryAt || 0);

  let trigger = false;
  if (need) {
    trigger = true;
  } else if (nowMs >= retryAt) {
    if (bal == null) trigger = retryAt > 0; // 仅余额查询/网络失败后的定时重试
    else trigger = bal + delta >= nextCost;
  }
  if (!trigger) return null;

  ex.attempt = Number(ex.attempt || 0) + 1;
  ex.need = 0;
  ex.pass = `a${ex.attempt}`;
  ex.blocked = '';
  ex.pick = null;
  ex.balance = null;
  ex.retryAt = 0;
  return ex.pass;
}

/** 一次 runExchange 调用结束后：若本轮尝试已结束，记录金币基准与失败退避 */
function afterExchangeStep(st, used, nowMs) {
  if (!used) return;
  const ex = st.exchange;
  if (!ex.pass || ex.blocked !== ex.pass) return;
  ex.coinMark = Number(st.coins || 0);
  const nextCost = nextGiftCost(ex, 2);
  if (Number(ex.days || 0) >= 2 || !nextCost) {
    ex.retryAt = 0;
    return;
  }
  const bal = ex.balance == null ? null : Number(ex.balance);
  if (bal == null || bal >= nextCost) ex.retryAt = nowMs + EXCHANGE_RETRY_MS;
  else ex.retryAt = 0;
}

/* ─────────────── 队列读写 ─────────────── */

function newQueue(date) {
  return {
    date,
    createdAt: Date.now(),
    rr: 0,
    plans: {},
    manualSeq: 0,
    jobs: [],
    svip: { results: {} },
    concept: { results: {}, order: [] },
    netease: { results: {}, order: [] },
  };
}

function normalizeQueue(q) {
  if (!Array.isArray(q.jobs)) q.jobs = [];
  q.rr = Number(q.rr || 0);
  if (!q.plans || typeof q.plans !== 'object') q.plans = {};
  q.manualSeq = Number(q.manualSeq || 0);
  if (!q.svip || typeof q.svip !== 'object') q.svip = { results: {} };
  if (!q.svip.results || typeof q.svip.results !== 'object') q.svip.results = {};
  if (!q.concept || typeof q.concept !== 'object') q.concept = { results: {}, order: [] };
  if (!q.concept.results || typeof q.concept.results !== 'object') q.concept.results = {};
  if (!Array.isArray(q.concept.order)) q.concept.order = [];
  if (!q.netease || typeof q.netease !== 'object') q.netease = { results: {}, order: [] };
  if (!q.netease.results || typeof q.netease.results !== 'object') q.netease.results = {};
  if (!Array.isArray(q.netease.order)) q.netease.order = [];
}

function removeJob(q, job) {
  const i = q.jobs.indexOf(job);
  if (i >= 0) q.jobs.splice(i, 1);
}

function addSvipPlanJobs(q, kind, users, trigger, suffix, manualIds) {
  for (const u of users) {
    const uid = String(u.userid);
    const activeSvip = q.jobs.find(
      (j) => j.type === 'svip' && j.kind === kind && String(j.uid) === uid
    );
    if (suffix) {
      // 手动重跑：即使今天已有结果也重新来一轮；若已有进行中的任务，
      // 只在本次调用里把它排到手动态队列前面推进（不改它的定时任务身份）
      if (activeSvip) {
        manualIds?.add(activeSvip.id);
      } else {
        const job = makeSvipJob(u, kind, uid, trigger, `svip:${kind}:${uid}:m${suffix}`);
        q.jobs.unshift(job);
        manualIds?.add(job.id);
      }
    } else if (!activeSvip && !q.svip.results[uid]) {
      q.jobs.push(makeSvipJob(u, kind, uid, trigger, `svip:${kind}:${uid}`));
    }
    const farmA = q.jobs.find(
      (j) => j.type === 'farm' && j.batch === 'a' && j.kind === kind && String(j.uid) === uid
    );
    if (farmA) {
      if (manualIds) manualIds.add(farmA.id);
    } else {
      const job = {
        id: `farm:a:${kind}:${uid}`,
        type: 'farm',
        batch: 'a',
        kind,
        uid,
        trigger,
      };
      q.jobs.push(job);
      manualIds?.add(job.id);
    }
  }
}

function addCoinBJobs(q, kind, users) {
  for (const u of users) {
    const uid = String(u.userid);
    const exists = q.jobs.some(
      (j) => j.type === 'farm' && j.batch === 'b' && j.kind === kind && String(j.uid) === uid
    );
    if (!exists) {
      q.jobs.push({
        id: `farm:b:${kind}:${uid}`,
        type: 'farm',
        batch: 'b',
        kind,
        uid,
        trigger: 'cron',
      });
    }
  }
}

/* ─────────────── 结果写回状态页用的 state / state_std ─────────────── */

async function writeConceptState(env, q, trigger, users) {
  if (!Array.isArray(users) || users.length === 0) return;
  const results = [];
  for (const u of users) {
    const r = q.concept.results[String(u.userid)];
    if (r) results.push(r);
  }
  const success = results.filter((r) => r.status === '成功').length;
  await saveState(
    env.KG_KV,
    {
      date: q.date,
      results,
      summary: { total: results.length, success, fail: results.length - success },
      logs: [],
      finishedAt: Date.now(),
      trigger: trigger || 'cron',
    },
    'concept'
  );
}

async function writeStdState(env, q, coinState, kind, users, trigger) {
  if (!Array.isArray(users) || users.length === 0) return;
  const results = [];
  for (const u of users) {
    const r = q.svip.results[String(u.userid)];
    if (r) results.push(r);
  }
  if (results.length === 0) return;
  const success = results.filter((r) => r.status === '已领取' || r.status === '已领取过').length;
  const fail = results.filter((r) => r.status === '失败').length;
  const claimed = results.filter((r) => r.status === '已领取').length;
  let coins = 0;
  let days = 0;
  let coinDays = 0;
  let coinsSpent = 0;
  const accounts = [];
  const orders = [];
  for (const u of users) {
    const uid = String(u.userid);
    const st = coinState?.users?.[uid];
    if (!st) continue;
    const c = Number(st.coins || 0);
    const ex = st.exchange || {};
    const d = Number(ex.days || 0);
    coins += c;
    days += d;
    coinDays += Number(ex.coinDays || 0);
    coinsSpent += Number(ex.spent || 0);
    accounts.push({ nickname: displayName(u), coins: c, days: d, balance: st.balance ?? null });
    if (Array.isArray(ex.orders)) orders.push(...ex.orders);
  }
  await saveState(
    env.KG_KV,
    {
      date: q.date,
      results,
      summary: { total: results.length, success, fail, claimed },
      coin: { coins, accounts },
      exchange: { days: coinDays, coinsSpent, orders },
      logs: [],
      finishedAt: Date.now(),
      trigger: trigger || 'cron',
      source: kind,
    },
    'std'
  );
}

/** 网易云云贝结果写回状态页用的 netease_state */
async function writeNeteaseState(env, q, trigger) {
  const results = [];
  const order = Array.isArray(q.netease?.order) && q.netease.order.length
    ? q.netease.order
    : Object.keys(q.netease?.results || {});
  for (const uid of order) {
    const r = q.netease.results[String(uid)];
    if (r) results.push(r);
  }
  const success = results.filter((r) => r.status === '成功').length;
  const fail = results.filter((r) => r.status === '失败').length;
  const adGainCount = results.reduce((sum, r) => sum + (Number(r.adGainCount) || 0), 0);
  const adGainAmount = results.reduce((sum, r) => sum + (Number(r.adGainAmount) || 0), 0);
  const exchanged = results.filter((r) => r.exchanged === true).length;
  const exchangeDays = results.reduce((sum, r) => sum + (Number(r.exchangeCount) || 0), 0);
  const balanceKnown = results.some((r) => r.balanceKnown);
  const balance = results.reduce(
    (sum, r) => sum + (r.balanceKnown && r.balance != null ? Number(r.balance) || 0 : 0),
    0
  );
  const vipSigned = results.filter((r) => r.vipSigned === true).length;
  const vipSignedNow = results.filter((r) => r.vipSignedNow === true).length;
  const vipGrowthDelta = results.reduce((sum, r) => sum + (Number(r.vipGrowthDelta) || 0), 0);
  const yunbeiTaskClaimed = results.reduce((sum, r) => sum + (Number(r.yunbeiTaskClaimed) || 0), 0);
  await saveNeteaseState(env.KG_KV, {
    date: q.date,
    results,
    summary: {
      total: results.length,
      success,
      fail,
      adGainCount,
      adGainAmount,
      exchanged,
      exchangeDays,
      balance,
      balanceKnown,
      vipSigned,
      vipSignedNow,
      vipGrowthDelta,
      yunbeiTaskClaimed,
    },
    finishedAt: Date.now(),
    trigger: trigger || 'cron',
  });
}

/* ─────────────── 核心：每 10 分钟 tick ─────────────── */

/**
 * @param {object} env
 * @param {{budget?: number, manual?: {date: string, seq: number, type: 'concept'|'std'|'netease'}, onLog?: (m: string) => void}} opts
 */
export async function runTick(env, opts = {}) {
  const kv = env.KG_KV;
  const date = opts.date || beijingDate();
  const budget = makeBudget(Number(opts.budget ?? TICK_SUBREQ_LIMIT));
  const logs = [];
  const notifyLines = [];
  const push = (m) => {
    logs.push(m);
    if (typeof opts.onLog === 'function') {
      try {
        opts.onLog(m);
      } catch {
        /* 流已关闭等 */
      }
    }
  };

  const [queueRaw, pmRaw] = await Promise.all([kv.get(QUEUE_KEY), kv.get(MANUAL_PLAN_KEY)]);

  let q = parseJson(queueRaw);
  let fresh = false;
  if (!q || q.date !== date || !Array.isArray(q.jobs)) {
    q = newQueue(date);
    fresh = true;
  }
  normalizeQueue(q);
  let qDirty = fresh;
  // 本次调用（手动触发）需要优先推进的 job id 集合
  const manualIds = new Set();

  /* ── 0) 每日计划到期判断（用 1 条 tick cron 代替原来的 3 条定点 cron） ── */

  const dueMin = beijingMinuteOfDay();
  // 队列刚建立 / 旧版遗留队列（没有 createdAt）：当天计划时间已过去较久的，视为今天不再补跑
  if (fresh || !q.createdAt) {
    for (const k of Object.keys(PLAN_AT_MIN)) {
      if (dueMin >= PLAN_AT_MIN[k] + FRESH_SKIP_GRACE_MIN) q.plans[k] = date;
    }
    if (!q.createdAt) {
      q.createdAt = Date.now();
      qDirty = true;
    }
  }

  const usersCache = {};
  async function usersOf(kind) {
    if (!usersCache[kind]) usersCache[kind] = await getUsers(kv, kind);
    return usersCache[kind];
  }
  async function userOf(kind, uid) {
    const list = await usersOf(kind);
    return list.find((u) => String(u.userid) === String(uid)) || null;
  }
  const coinStates = {};
  const coinDirty = {};
  async function coinState(kind) {
    if (!coinStates[kind]) coinStates[kind] = ensureCoinDay(await getCoinState(kv, kind), date);
    return coinStates[kind];
  }

  let neteaseUsersCache = null;
  async function neteaseUsersOf() {
    if (!neteaseUsersCache) neteaseUsersCache = await getNeteaseUsers(kv);
    return neteaseUsersCache;
  }
  let neteaseCheckToken;
  async function neteaseCheckTokenOf() {
    if (neteaseCheckToken === undefined) {
      try {
        neteaseCheckToken = String((await kv.get('netease_check_token')) || '').trim();
      } catch {
        neteaseCheckToken = '';
      }
    }
    return neteaseCheckToken;
  }
  // 预铸 token 池：KV netease_check_tokens 为 JSON 数组，按需弹出一枚（一次有效）
  let poolBusy = null;
  async function takePoolCheckToken() {
    if (poolBusy) return poolBusy;
    poolBusy = (async () => {
      try {
        // 已配置铸造服务时，下单前即时铸造 1 枚新鲜 token（checkToken 有有效期，优先 JIT）
        const fresh = await fetchFreshTokens(kv, 1);
        if (fresh.ok && fresh.tokens.length) return fresh.tokens[0];
        const arr = JSON.parse((await kv.get('netease_check_tokens')) || '[]');
        if (!Array.isArray(arr) || !arr.length) return '';
        const tok = String(arr.shift() || '').trim();
        await kv.put('netease_check_tokens', JSON.stringify(arr));
        if (tok && (arr.length === 5 || arr.length === 0)) {
          const fill = await tryReplenishTokens(kv, { threshold: 5, target: 20 });
          if (fill.ok) {
            await sendWecomMessage(env, kv, `### checkToken 已自动补货\n> 新补 **${fill.added}** 枚，池内共 **${fill.total}** 枚。`);
          } else {
            // 预铸模式（无 mint_endpoint）或补货失败：池子见底时提醒手动/定时续 token
            await sendWecomMessage(env, kv, formatTokenWarning(arr.length));
          }
        }
        return tok;
      } catch {
        return '';
      }
    })();
    try { return await poolBusy; } finally { poolBusy = null; }
  }
  async function neteaseUserOf(uid) {
    const list = await neteaseUsersOf();
    const u = list.find((x) => String(x.uid) === String(uid)) || null;
    if (!u) return null;
    const token = await neteaseCheckTokenOf();
    return { ...u, checkToken: token, takeCheckToken: takePoolCheckToken };
  }

  // 当前「酷狗音乐」账号池：优先 std，空时回退 concept
  const stdUsers = await usersOf('std');
  const listKind = stdUsers.length > 0 ? 'std' : 'concept';
  const currentUsers = await usersOf(listKind);

  /* ── 1) 应用当天到期的计划（按北京时间判断，每个计划每天只入队一次） ── */

  let pM = parseJson(pmRaw);
  if (pM && pM.date !== date) pM = null;
  if (
    opts.manual &&
    opts.manual.date === date &&
    (!pM || Number(opts.manual.seq) > Number(pM.seq || 0))
  ) {
    pM = opts.manual;
  }

  // 00:10 起：网易云云贝签到 + 今日云贝
  if (dueMin >= PLAN_AT_MIN.netease && q.plans.netease !== date) {
    const nusers = await neteaseUsersOf();
    if (nusers.length) {
      q.netease.order = nusers.map((u) => String(u.uid));
      for (const u of nusers) {
        const uid = String(u.uid);
        if (q.netease.results[uid]) continue;
        const active = q.jobs.some((j) => j.type === 'netease' && String(j.uid) === uid);
        if (active) continue;
        q.jobs.push(makeNeteaseJob(u, 'cron'));
      }
    }
    q.plans.netease = date;
    qDirty = true;
  }

  // 01:10 起：概念版签到
  if (dueMin >= PLAN_AT_MIN.concept && q.plans.concept !== date) {
    const users = await usersOf('concept');
    if (users.length) {
      q.concept.order = users.map((u) => String(u.userid));
      for (const u of users) {
        const uid = String(u.userid);
        if (q.concept.results[uid]) continue;
        const active = q.jobs.some(
          (j) => j.type === 'concept' && String(j.uid) === uid
        );
        if (active) continue;
        q.jobs.push(makeConceptJob(u, 'concept', uid, 'cron', `concept:${uid}`));
      }
    }
    q.plans.concept = date;
    qDirty = true;
  }

  // 01:20 起：豪华 VIP 5 档 + 金币批次 A
  if (dueMin >= PLAN_AT_MIN.svip && q.plans.svip !== date) {
    if (currentUsers.length) addSvipPlanJobs(q, listKind, currentUsers, 'cron', '');
    q.plans.svip = date;
    qDirty = true;
  }

  // 02:40 起：金币批次 B + 再尝试一轮兑换
  if (dueMin >= PLAN_AT_MIN.coinb && q.plans.coinb !== date) {
    if (currentUsers.length) {
      addCoinBJobs(q, listKind, currentUsers);
      // 对齐旧 02:40 行为：批次 B 之后总要再尝试一轮兑换（余额/金币够了就兑）
      const cs = await coinState(listKind);
      for (const u of currentUsers) getUserState(cs, u.userid).exchange.need = 1;
      coinDirty[listKind] = true;
    }
    q.plans.coinb = date;
    qDirty = true;
  }

  if (pM && pM.date === date && Number(pM.seq) > q.manualSeq) {
    q.manualSeq = Number(pM.seq);
    const seq = Number(pM.seq);
    const type = pM.type === 'std' ? 'std' : pM.type === 'netease' ? 'netease' : 'concept';
    if (type === 'netease') {
      const users = await neteaseUsersOf();
      if (users.length) q.netease.order = users.map((u) => String(u.uid));
      for (const u of users) {
        const uid = String(u.uid);
        const active = q.jobs.find((j) => j.type === 'netease' && String(j.uid) === uid);
        if (active) {
          manualIds.add(active.id);
        } else {
          const job = makeNeteaseJob(u, 'manual', seq);
          q.jobs.unshift(job);
          manualIds.add(job.id);
        }
      }
      if (users.length) push(`[队列] 手动触发网易云云贝签到（${users.length} 个账号）`);
    } else if (type === 'concept') {
      const users = await usersOf('concept');
      q.concept.order = users.map((u) => String(u.userid));
      for (const u of users) {
        const uid = String(u.userid);
        const active = q.jobs.find((j) => j.type === 'concept' && String(j.uid) === uid);
        if (active) {
          // 已有进行中的概念版任务：不重复入队，本次调用优先推进它
          manualIds.add(active.id);
        } else {
          const job = makeConceptJob(u, 'concept', uid, 'manual', `concept:${uid}:m${seq}`);
          q.jobs.unshift(job);
          manualIds.add(job.id);
        }
      }
      if (users.length) push(`[队列] 手动触发概念版签到（${users.length} 个账号）`);
    } else if (currentUsers.length) {
      addSvipPlanJobs(q, listKind, currentUsers, 'manual', String(seq), manualIds);
      push(`[队列] 手动触发豪华 VIP + 金币批次 A（${currentUsers.length} 个账号）`);
    }
    q.rr = 0;
    qDirty = true;
  }

  /* ── 2) 常驻任务对齐（宝箱/餐补/兑换 跟着当前账号池走） ── */

  const uidSet = new Set(currentUsers.map((u) => String(u.userid)));
  const filtered = q.jobs.filter((j) => {
    if (j.type === 'chest' || j.type === 'meal' || j.type === 'exchange') {
      return j.kind === listKind && uidSet.has(String(j.uid));
    }
    return true;
  });
  if (filtered.length !== q.jobs.length) {
    q.jobs = filtered;
    qDirty = true;
  }
  for (const uid of uidSet) {
    for (const type of RECURRING) {
      const exists = q.jobs.some(
        (j) => j.type === type && j.kind === listKind && String(j.uid) === uid
      );
      if (!exists) {
        q.jobs.push({ id: `${type}:${listKind}:${uid}`, type, kind: listKind, uid });
        qDirty = true;
      }
    }
  }

  // 新的一天 / 队列刚建立且已过北京时间 02:00：为老 coin_state 补一次兑换尝试
  if (fresh && currentUsers.length && beijingHour() >= 2) {
    const cs = await coinState(listKind);
    let touched = false;
    for (const u of currentUsers) {
      const st = getUserState(cs, u.userid);
      if (Number(st.exchange?.days || 0) < 2) {
        st.exchange.need = 1;
        touched = true;
      }
    }
    if (touched) coinDirty[listKind] = true;
  }

  /* ── 3) 到期的时间型任务：宝箱 / 餐补 / 兑换（优先用预算） ── */

  // 手动触发时跳过常驻任务，把本次 ≤3 个子请求全部让给手动任务，避免「点了没反应」
  const manualMode = manualIds.size > 0;
  // 兑换 / 金币批次有变化时，刷新 state_std 里的汇总（状态页的 /api/state 保持最新）
  let stdStateDirty = false;

  for (const type of manualMode ? [] : RECURRING) {
    if (budget.left < 1) break;
    const jobs = q.jobs.filter((j) => j.type === type);
    for (const job of jobs) {
      if (budget.left < 1) break;
      const user = await userOf(job.kind, job.uid);
      if (!user) {
        removeJob(q, job);
        qDirty = true;
        continue;
      }
      const cs = await coinState(job.kind);
      const st = getUserState(cs, user.userid);
      const t = Date.now();
      const before = budget.used;
      try {
        if (type === 'chest') {
          if (st.chestExhausted || Number(st.chest || 0) >= 50) continue;
          if (t < Number(st.chestNextAt || 0)) continue;
          await runChest([user], push, { state: cs, date, budget, part: 'chest', reserve: 0 });
        } else if (type === 'meal') {
          if (st.mealExhausted || (st.meals || []).length >= 4) continue;
          if (!st.pendingMealId && t < Number(st.mealNextAt || 0)) continue;
          await runChest([user], push, { state: cs, date, budget, part: 'meal', reserve: 0 });
        } else {
          // 豪华 VIP 流程还没结束时不发起兑换：让 svip 流程自己用 3518 领第 1 天，
          // 否则金币兑换会抢先兑掉 3518，svip 流程只能拿到「已领取过」
          if (q.jobs.some((j) => j.type === 'svip' && String(j.uid) === String(job.uid))) continue;
          const attemptKey = pickExchangeAttempt(st, t);
          if (!attemptKey) continue;
          const beforeDays = Number(st.exchange.days || 0);
          const beforeOrders = (st.exchange.orders || []).length;
          await runExchange([user], push, {
            state: cs,
            date,
            budget,
            attemptKey,
            targetDays: 2,
            noDelay: true,
          });
          afterExchangeStep(st, budget.used > before, t);
          if (
            Number(st.exchange.days || 0) !== beforeDays ||
            (st.exchange.orders || []).length !== beforeOrders
          ) {
            stdStateDirty = true;
          }
        }
      } catch (e) {
        push(`[${type}] 账号 ${maskIdentifier(job.uid)} 异常：${e?.message || e}`);
      }
      if (budget.used > before) coinDirty[job.kind] = true;
    }
  }

  /* ── 4) 后台任务：概念版签到 / 豪华 VIP 先各推进 1 步，金币批次再用剩余预算 ── */

  // 手动调用只推进「本次手动触发关联的」任务（新入队的 + 已在队列中同账号的进行中任务），
  // 不碰其它定时任务；新入队的手动任务（trigger=manual）排在前面
  const manualFirst = (a, b) => (b.trigger === 'manual' ? 1 : 0) - (a.trigger === 'manual' ? 1 : 0);
  const slowJobs = q.jobs
    .filter((j) => j.type === 'netease' || j.type === 'concept' || j.type === 'svip')
    .filter((j) => !manualMode || manualIds.has(j.id))
    .sort(manualFirst);
  const farmJobs = q.jobs
    .filter((j) => j.type === 'farm')
    .filter((j) => !manualMode || manualIds.has(j.id))
    .sort(manualFirst);
  const bgCount = slowJobs.length + farmJobs.length;
  const rr = Number(q.rr || 0) || 0;
  let bgRan = false;

  async function runBackgroundJob(job) {
    if (job.type === 'netease') {
      const nuser = await neteaseUserOf(job.uid);
      if (!nuser) {
        removeJob(q, job);
        qDirty = true;
        if (!q.jobs.some((j) => j.type === 'netease')) await writeNeteaseState(env, q, job.trigger);
        return;
      }
      try {
        const r = await stepNetease(job, nuser, budget);
        qDirty = true;
        if (r.done) {
          removeJob(q, job);
          q.netease.results[String(job.uid)] = r.result;
          const parts = [`[网易云] ${r.result.nickname} ${r.result.status}`];
          if (r.result.vipSignText) parts.push(`会员签到:${r.result.vipSignText}`);
          if (r.result.yunbeiTaskText) parts.push(`云贝任务:${r.result.yunbeiTaskText}`);
          if (r.result.adGainText) parts.push(`广告:${r.result.adGainText}`);
          if (r.result.dayVipText) parts.push(`天卡:${r.result.dayVipText}`);
          if (r.result.exchangeText) parts.push(`兑换:${r.result.exchangeText}`);
          if (r.result.balanceKnown) parts.push(`余额:${r.result.balance}`);
          if (r.result.error) parts.push(r.result.error);
          else if (Array.isArray(r.result.warnings) && r.result.warnings.length) {
            parts.push(`注意:${r.result.warnings.join('；')}`);
          }
          const line = parts.join(' ');
          push(line);
          notifyLines.push(line);
          await writeNeteaseState(env, q, job.trigger);
        }
      } catch (e) {
        // 状态机内部已兜底接口错误；这里处理不可预期异常，避免 job 卡死
        removeJob(q, job);
        qDirty = true;
        const cur = job.cur || {};
        const msg = `流程异常: ${e?.message || e}`;
        q.netease.results[String(job.uid)] = {
          id: neteaseOpaqueId(job.uid),
          nickname: cur.nickname || maskIdentifier(job.uid),
          status: '失败',
          adGainCount: Number(cur.adGain?.count) || 0,
          adGainAmount: Number(cur.adGain?.amountTotal) || 0,
          adGainText: cur.adGainText || '',
          yunbeiTaskText: cur.yunbeiTask?.text || '',
          yunbeiTaskClaimed: Number(cur.yunbeiTask?.taskCount) || 0,
          vipSignText: cur.vipSign?.text || '',
          vipSigned: cur.vipSign?.signed === true,
          vipSignedNow: cur.vipSign?.newlySigned === true,
          vipGrowthPoint: cur.vipSign?.growthAfter ?? null,
          vipGrowthDelta: Number(cur.vipSign?.growthDelta) || 0,
          balance: cur.balanceKnown ? cur.balance ?? null : null,
          blockBalance: cur.balanceKnown ? cur.blockBalance ?? null : null,
          balanceKnown: !!cur.balanceKnown,
          dayVipCost: cur.dayVip?.cost ?? null,
          dayVipCoins: cur.dayVip?.coins ?? null,
          dayVipText: cur.dayVipText || '',
          exchanged: cur.exchangedAny === true,
          exchangeCount: Number(cur.exchangeCount) || 0,
          exchangeText: cur.exchangeText || '',
          warnings: Array.isArray(cur.warnings) ? cur.warnings : [],
          error: msg,
          logs: Array.isArray(cur.logs) ? cur.logs : [],
        };
        const line = `[网易云] 账号 ${maskIdentifier(job.uid)} ${msg}`;
        push(line);
        notifyLines.push(line);
        await writeNeteaseState(env, q, job.trigger);
      }
      return;
    }

    const user = await userOf(job.kind, job.uid);
    if (!user) {
      removeJob(q, job);
      qDirty = true;
      if (job.type === 'concept' && !q.jobs.some((j) => j.type === 'concept')) {
        await writeConceptState(env, q, job.trigger, await usersOf(job.kind));
      } else if (job.type === 'svip' && !q.jobs.some((j) => j.type === 'svip')) {
        const cs = await coinState(job.kind);
        await writeStdState(env, q, cs, job.kind, await usersOf(job.kind), job.trigger);
      }
      return;
    }

    try {
      if (job.type === 'concept') {
        const r = await stepConcept(job, user, budget, env);
        qDirty = true;
        if (r.done) {
          removeJob(q, job);
          const uid = String(job.uid);
          q.concept.results[uid] = r.result;
          const line = `[概念] ${r.result.nickname} ${r.result.status} 听歌:${r.result.listen} 广告:${r.result.vipClaim} 到期:${r.result.vipExpiry}`;
          push(line);
          notifyLines.push(line);
          if (!q.jobs.some((j) => j.type === 'concept')) {
            await writeConceptState(env, q, job.trigger, await usersOf(job.kind));
          }
        }
      } else if (job.type === 'svip') {
        const r = await stepSvip(job, user, budget, env);
        qDirty = true;
        if (r.done) {
          removeJob(q, job);
          const uid = String(job.uid);
          q.svip.results[uid] = r.result;
          const line =
            `[豪华VIP] ${r.result.nickname} ${r.result.status} ${r.result.done}/${r.result.max}` +
            `${r.result.orderNo ? ` 订单 ${r.result.orderNo}` : ''}` +
            `${r.result.error ? ` ${r.result.error}` : ''}`;
          push(line);
          notifyLines.push(line);
          const cs = await coinState(job.kind);
          const st = getUserState(cs, uid);
          if (r.result.status === '已领取') {
            if (Number(st.exchange.days || 0) < 1) st.exchange.days = 1;
            st.exchange.used[String(job.cur?.giftId || SVIP_GIFT_ID)] = 1;
          }
          st.exchange.need = 1;
          coinDirty[job.kind] = true;
          if (!q.jobs.some((j) => j.type === 'svip')) {
            await writeStdState(env, q, cs, job.kind, await usersOf(job.kind), job.trigger);
          }
        }
      } else {
        const cs = await coinState(job.kind);
        const before = budget.used;
        const farm = await runCoinFarm([user], push, {
          batch: job.batch,
          state: cs,
          date,
          budget,
          reserve: 0,
        });
        if (budget.used > before) coinDirty[job.kind] = true;
        if (farm.done) {
          removeJob(q, job);
          qDirty = true;
          stdStateDirty = true;
        }
      }
    } catch (e) {
      push(`[${job.type}] 账号 ${maskIdentifier(job.uid)} 异常：${e?.message || e}`);
    }
  }

  // 4a) 概念版 / 豪华 VIP：每 tick 每账号最多 1 个子请求；轮转起点保证多账号公平
  if (slowJobs.length && budget.left > 0) {
    const startS = manualMode ? 0 : ((rr % slowJobs.length) + slowJobs.length) % slowJobs.length;
    for (let n = 0; n < slowJobs.length && budget.left > 0; n += 1) {
      const job = slowJobs[(startS + n) % slowJobs.length];
      if (!q.jobs.includes(job)) continue;
      bgRan = true;
      await runBackgroundJob(job);
    }
  }

  // 4b) 金币批次：吃掉剩余预算；轮转起点让批次 A / B 公平
  if (farmJobs.length && budget.left > 0) {
    const startF = manualMode ? 0 : ((rr % farmJobs.length) + farmJobs.length) % farmJobs.length;
    for (let n = 0; n < farmJobs.length && budget.left > 0; n += 1) {
      const job = farmJobs[(startF + n) % farmJobs.length];
      if (!q.jobs.includes(job)) continue;
      bgRan = true;
      await runBackgroundJob(job);
    }
  }

  // 4c) 手动模式还有剩余预算（没有金币批次任务，如概念版签到）：继续推进手动慢任务，
  //     让点击「立即签到」时一次最多推进 3 步，而不是只走 1 步
  if (manualMode && budget.left > 0) {
    for (const job of slowJobs) {
      while (budget.left > 0 && q.jobs.includes(job)) {
        const b0 = budget.used;
        await runBackgroundJob(job);
        if (budget.used === b0) break;
      }
    }
  }

  if (bgRan && bgCount > 1) {
    q.rr = (rr + 1) % 1000000;
    qDirty = true;
  }

  /* ── 5) 持久化（每类 key 至多写一次） ── */

  for (const kind of Object.keys(coinStates)) {
    if (coinDirty[kind]) await saveCoinState(kv, coinStates[kind], kind);
  }
  if (qDirty) await kv.put(QUEUE_KEY, JSON.stringify(q));
  // 兑换 / 金币批次刚有进展且没有进行中的 svip 任务：刷新 state_std 的汇总
  if (
    stdStateDirty &&
    currentUsers.length &&
    !q.jobs.some((j) => j.type === 'svip') &&
    Object.keys(q.svip.results).length > 0
  ) {
    const cs = await coinState(listKind);
    await writeStdState(env, q, cs, listKind, currentUsers, 'cron');
  }

  if (notifyLines.length) {
    await sendWecomMessage(env, kv, formatDailyReport(notifyLines, date));
  }

  return { date, used: budget.used, logs };
}

/** 手动执行：只写一个带序号的计划标记 */
export async function markManualPlan(env, type) {
  const date = beijingDate();
  const seq = Date.now();
  const planType = type === 'std' ? 'std' : type === 'netease' ? 'netease' : 'concept';
  await env.KG_KV.put(MANUAL_PLAN_KEY, JSON.stringify({ date, seq, type: planType }));
  return { date, seq, type: planType };
}
