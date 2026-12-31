// 网易云「免费听歌」云贝任务状态机（云贝中心 → 全天免费听歌）
// 每阶段 1 个请求，可跨 tick 续跑：
//   listen（home/core 看余额/价格/广告入口）→ adGain（赚云贝：ad/get → start → click → video → rights/gain → 复核）
//   → exchange（云贝兑换 1 天免费听歌）→ 复核 → 下一阶段（价格会变，如 4500 → 8000）→ done
// 任意阶段 code=301 判「失败」并终止；其余异常记 warning 并继续。
import {
  fetchListenHome,
  requestYunbeiAd,
  reportAdStart,
  reportAdClick,
  reportAdVideo,
  claimAdRights,
  exchangeListen,
} from './yunbei.js';
import {
  fetchVipGrowth,
  fetchVipTaskList,
  findVipSignTask,
  isVipSignTaskDone,
  signVipTask,
  claimVipGrowthRewardsEapi,
  claimVipGrowthRewardsWeapi,
} from './vip.js';
import { cryptoMd5 } from '../kugou/crypto.js';
import {
  fetchYunbeiTaskList,
  fetchYunbeiTaskTodo,
  claimYunbeiTaskReward,
  fetchYunbeiReserveInfo,
  bookYunbeiReserve,
  receiveYunbeiReserve,
  reportVipCenterView,
} from './yunbeiTasks.js';

// 相邻两次广告领奖至少间隔（避免同 tick 内连点）
export const AD_GAIN_MIN_INTERVAL_MS = 30 * 1000;
// 曝光后至少停留多久才点广告（服务端校验 stayTime=8s）
export const AD_STAY_MIN_MS = 9000;
// 点击后到视频激励上报的最短间隔
export const AD_VIDEO_MIN_MS = 8000;
// 兑换完成后查询下一阶段前的冷却
export const NEXT_STAGE_MIN_WAIT_MS = 20 * 1000;
// 单账号每日最多自动兑换轮次
export const MAX_EXCHANGE_ROUNDS = 6;
// 单次 stepNetease 调用内最多连续推进的步数（一次广告完整链路 = 7 步：request/start/click×2/video/claim/verify）
export const MAX_STEPS_PER_CALL = 8;
// 浏览会员中心任务要求的停留时长（页面提示 15 秒）
export const VIP_CENTER_VIEW_MS = 15 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 当前商品是否为每天唯一要兑换的「免费续会员」黑胶VIP天卡：
 *   黑胶 VIP → eSource=core_vip、商品「黑胶VIP天卡」→ 兑换
 *   黑胶 SVIP → eSource=core_vip_svip、商品「黑胶SVIP升级天卡」（已下架）→ 不兑换
 *   非会员 → eSource=core_normal、商品「免费听歌时长24小时」→ 不兑换
 * 兑换中心一日卡（6000 云贝）也不再兑换，每天只在云贝中心兑「免费续会员」这一项。
 */
export function isFreeRenewalProduct(r) {
  const es = String(r?.eSource || '');
  const name = String(r?.productName || '');
  if (es === 'core_normal' || es === 'core_vip_svip') return false;
  if (/免费听歌|SVIP/i.test(name)) return false;
  return es === 'core_vip' || /黑胶VIP/.test(name);
}

/** 是否为非会员商品（免费听歌时长24小时）：不兑换，仅继续攒云贝 */
export function isNonMemberProduct(r) {
  const es = String(r?.eSource || '');
  const name = String(r?.productName || '');
  return es === 'core_normal' || /免费听歌/.test(name);
}
// 兼容旧字段名（结果页展示用）
export const DAY_VIP_FALLBACK_COST = 4500;

const REMOVED_STAGES = new Set(['dayVip']);

function fmtBjTime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

/** 账号的不透明标识（前端只拿到它，真实 uid / Cookie 永不出现在页面与状态里） */
export function neteaseOpaqueId(uid) {
  return cryptoMd5(`netease:${uid}`).slice(0, 12);
}

function maskDisplayName(name) {
  const s = String(name ?? '');
  if (s.length === 0) return '';
  if (s.length === 1) return `${s[0]}********`;
  if (s.length === 2) return `${s[0]}********${s[1]}`;
  return `${s.slice(0, 3)}***${s.slice(-2)}`;
}

function maskIdentifier(value) {
  const s = String(value ?? '');
  if (s.length === 0) return '';
  if (s.length <= 2) return '*'.repeat(s.length);
  if (s.length <= 6) return `${s[0]}***${s[s.length - 1]}`;
  return `${s.slice(0, 3)}***${s.slice(-2)}`;
}

function displayName(user) {
  return user?.nickname ? maskDisplayName(user.nickname) : maskIdentifier(user?.uid);
}

function baseCur(nickname) {
  return {
    nickname: nickname || '',
    stage: 'vipSign',
    balance: null,
    blockBalance: null,
    balanceKnown: false,
    vipSign: {
      phase: 'growth', // growth → tasks → sign → reward → verify → done
      eligible: null,
      signed: false,
      newlySigned: false,
      alreadySigned: false,
      signFailed: false,
      signError: '',
      growthBefore: null,
      growthAfter: null,
      growthDelta: 0,
      levelName: '',
      taskTitle: '',
      rewardOk: false,
      rewardVia: '',
      rewardTriedWeapi: false,
      text: '',
      done: false,
    },
    yunbeiTask: {
      phase: 'init', // init → todo → claim → reserve → reserveVerify → viewVip → done
      claims: [],
      hasViewVipTask: false,
      taskCount: 0,
      text: '',
      done: false,
    },
    adGain: {
      phase: 'request', // request → start → click → video → claim → verify
      adInfo: null,
      snap: null,
      count: 0,
      amountTotal: 0,
      pendingAmount: 0,
      coinsBefore: null,
      lastAt: 0,
      startAt: 0,
      clickTime: 0,
      text: '',
    },
    dayVip: { cost: null, coins: null, skuId: null, productName: '', eSource: 'core_normal', text: '' },
    exchange: { phase: 'attempt', mode: 'card', count: 0, beforePrice: null, beforeCoins: null, done: false, text: '' },
    exchangedAny: false,
    exchangeCount: 0,
    adGainText: '',
    dayVipText: '',
    exchangeText: '',
    logs: [],
    warnings: [],
    error: '',
  };
}

export function makeNeteaseJob(user, trigger, suffix) {
  const uid = String(user.uid);
  return {
    id: `netease:${uid}${suffix ? `:m${suffix}` : ''}`,
    type: 'netease',
    uid,
    trigger,
    cur: baseCur(displayName(user)),
  };
}

/** 兼容部署前遗留在队列里的旧版 job.cur（缺字段补齐，旧阶段重新从 listen 开始） */
function ensureCurFields(cur) {
  const defaults = baseCur(cur.nickname || '');
  if (!Array.isArray(cur.logs)) cur.logs = [];
  if (!Array.isArray(cur.warnings)) cur.warnings = [];
  for (const key of Object.keys(defaults)) {
    if (cur[key] === undefined || (cur[key] === null && !['balance', 'blockBalance'].includes(key))) {
      cur[key] = defaults[key];
    }
  }
  if (!cur.vipSign || typeof cur.vipSign !== 'object') cur.vipSign = {};
  for (const k of Object.keys(defaults.vipSign)) {
    if (cur.vipSign[k] === undefined) cur.vipSign[k] = defaults.vipSign[k];
  }
  if (!cur.adGain || typeof cur.adGain !== 'object') cur.adGain = {};
  for (const k of Object.keys(defaults.adGain)) {
    if (cur.adGain[k] === undefined) cur.adGain[k] = defaults.adGain[k];
  }
  if (!cur.yunbeiTask || typeof cur.yunbeiTask !== 'object') cur.yunbeiTask = {};
  for (const k of Object.keys(defaults.yunbeiTask)) {
    if (cur.yunbeiTask[k] === undefined) cur.yunbeiTask[k] = defaults.yunbeiTask[k];
  }
  if (!Array.isArray(cur.yunbeiTask.claims)) cur.yunbeiTask.claims = [];
  if (!cur.dayVip || typeof cur.dayVip !== 'object') cur.dayVip = {};
  for (const k of Object.keys(defaults.dayVip)) {
    if (cur.dayVip[k] === undefined) cur.dayVip[k] = defaults.dayVip[k];
  }
  if (!cur.exchange || typeof cur.exchange !== 'object') cur.exchange = {};
  for (const k of Object.keys(defaults.exchange)) {
    if (cur.exchange[k] === undefined) cur.exchange[k] = defaults.exchange[k];
  }
  if (typeof cur.error !== 'string') cur.error = '';
  if (typeof cur.adGainText !== 'string') cur.adGainText = '';
  if (typeof cur.dayVipText !== 'string') cur.dayVipText = '';
  if (typeof cur.exchangeText !== 'string') cur.exchangeText = '';
  if (REMOVED_STAGES.has(cur.stage)) cur.stage = 'listen';
  if (!['vipSign', 'yunbeiTask', 'listen', 'adGain', 'exchange', 'done'].includes(cur.stage)) cur.stage = 'listen';
}

/**
 * 推进一步。预算不足时返回 { done: false }；完成返回 { done: true, result }。
 * @param {object} job
 * @param {{uid: string, cookie: string, nickname?: string}} user
 * @param {{left: number, take: () => void}} budget
 */
export async function stepNetease(job, user, budget) {
  const cur = job.cur || (job.cur = baseCur(displayName(user)));
  ensureCurFields(cur);
  const logs = cur.logs;
  const add = (level, msg) => logs.push({ level, msg, t: Date.now() });
  const warn = (msg, logMsg = msg) => {
    if (!cur.warnings.includes(msg)) cur.warnings.push(msg);
    add('warn', logMsg);
  };

  const finish = (extra = {}) => ({
    done: true,
    result: {
      id: neteaseOpaqueId(user.uid),
      nickname: cur.nickname || displayName(user),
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
      balance: cur.balanceKnown ? cur.balance : null,
      blockBalance: cur.balanceKnown ? cur.blockBalance : null,
      balanceKnown: !!cur.balanceKnown,
      dayVipCost: cur.dayVip?.cost ?? null,
      dayVipCoins: cur.dayVip?.coins ?? null,
      dayVipText: cur.dayVipText || '',
      exchanged: cur.exchangedAny === true,
      exchangeCount: Number(cur.exchangeCount) || 0,
      exchangeText: cur.exchangeText || '',
      warnings: Array.isArray(cur.warnings) ? cur.warnings.slice() : [],
      error: cur.error || '',
      logs,
      ...extra,
    },
  });

  const failCookie = () => {
    add('error', 'Cookie 已失效（code=301）');
    cur.error = 'Cookie 已失效（code=301），请重新扫码登录';
    return finish({ status: '失败', error: cur.error });
  };

  const runOnce = async () => {
  if (budget.left < 1) return { done: false };

  const D = cur.dayVip;
  const G = cur.adGain;
  const X = cur.exchange;
  const V = cur.vipSign;

  /* ── 0) 会员中心每日签到（黑胶乐签）领成长值 ── */
  if (cur.stage === 'vipSign') {
    const goListen = (text) => {
      if (text) V.text = text;
      V.phase = 'done';
      V.done = true;
      cur.stage = 'yunbeiTask';
      add(V.signed ? 'success' : 'info', V.text);
      return { done: false };
    };

    if (V.phase === 'done') {
      cur.stage = 'yunbeiTask';
      return { done: false };
    }
    if (budget.left < 1) return { done: false };

    if (V.phase === 'growth') {
      budget.take();
      let g;
      try {
        g = await fetchVipGrowth(user.cookie);
      } catch (e) {
        warn(`会员成长值查询异常: ${e?.message || e}`);
        return goListen('会员中心签到：成长值查询异常');
      }
      if (g.code === 301) return failCookie();
      if (!g.ok) {
        warn(`会员成长值查询失败 code=${g.code}${g.message ? ` ${g.message}` : ''}`);
        return goListen(`会员中心签到：成长值查询失败 code=${g.code}`);
      }
      V.growthBefore = g.growthPoint;
      V.levelName = g.levelName || '';
      V.eligible = g.latestVipStatus === 1;
      if (!V.eligible) {
        // 非会员暂无黑胶乐签资格，跳过并继续云贝任务（换到 VIP 天卡后次日自动生效）
        return goListen('非会员，跳过会员中心签到');
      }
      V.phase = 'tasks';
      return { done: false };
    }

    if (V.phase === 'tasks') {
      budget.take();
      let tl;
      try {
        tl = await fetchVipTaskList(user.cookie);
      } catch (e) {
        warn(`会员任务列表查询异常: ${e?.message || e}`);
        return goListen('会员中心签到：任务列表查询异常');
      }
      if (tl.code === 301) return failCookie();
      if (!tl.ok) {
        warn(`会员任务列表查询失败 code=${tl.code}${tl.message ? ` ${tl.message}` : ''}`);
        V.taskTitle = '';
        V.phase = 'sign';
        return { done: false };
      }
      const task = findVipSignTask(tl.tasks);
      V.taskTitle = task?.mainTitle || '';
      if (task && isVipSignTaskDone(task)) {
        V.signed = true;
        V.alreadySigned = true;
        add('info', `会员中心今日已签（${V.taskTitle}）`);
        V.phase = 'reward';
        return { done: false };
      }
      V.phase = 'sign';
      return { done: false };
    }

    if (V.phase === 'sign') {
      budget.take();
      let r;
      try {
        r = await signVipTask(user.cookie);
      } catch (e) {
        warn(`会员中心签到异常: ${e?.message || e}`);
        V.signFailed = true;
        V.signError = String(e?.message || e);
        V.phase = 'reward';
        return { done: false };
      }
      if (r.code === 301) return failCookie();
      if (!r.ok) {
        warn(`会员中心签到失败 code=${r.code}${r.message ? ` ${r.message}` : ''}`);
        V.signFailed = true;
        V.signError = `code=${r.code}${r.message ? ` ${r.message}` : ''}`;
        V.phase = 'reward';
        return { done: false };
      }
      V.signed = true;
      V.newlySigned = true;
      add('success', '会员中心签到成功');
      V.phase = 'reward';
      return { done: false };
    }

    if (V.phase === 'reward') {
      budget.take();
      let r;
      try {
        r = await claimVipGrowthRewardsEapi(user.cookie);
      } catch (e) {
        r = { ok: false, code: -1, result: false, message: String(e?.message || e), via: 'eapi' };
      }
      if (r.code === 301) return failCookie();
      if (r.ok) {
        V.rewardOk = true;
        V.rewardVia = 'eapi';
        add('success', '会员成长值已一键领取');
        V.phase = 'verify';
        return { done: false };
      }
      if (V.rewardTriedWeapi || budget.left < 1) {
        warn(`成长值领取未成功 code=${r.code}${r.message ? ` ${r.message}` : ''}`);
        V.phase = 'verify';
        return { done: false };
      }
      V.rewardTriedWeapi = true;
      budget.take();
      let w;
      try {
        w = await claimVipGrowthRewardsWeapi(user.cookie);
      } catch (e) {
        w = { ok: false, code: -1, result: false, message: String(e?.message || e), via: 'weapi' };
      }
      if (w.code === 301) return failCookie();
      if (w.ok) {
        V.rewardOk = true;
        V.rewardVia = 'weapi';
        add('success', '会员成长值已一键领取（WEAPI）');
      } else {
        warn(`成长值领取未成功 EAPI code=${r.code} / WEAPI code=${w.code}`);
      }
      V.phase = 'verify';
      return { done: false };
    }

    if (V.phase === 'verify') {
      budget.take();
      let g = null;
      try {
        g = await fetchVipGrowth(user.cookie);
      } catch (e) {
        warn(`会员成长值复查异常: ${e?.message || e}`);
      }
      if (g && g.code === 301) return failCookie();
      if (g && g.ok) {
        V.growthAfter = g.growthPoint;
        if (!V.levelName && g.levelName) V.levelName = g.levelName;
        if (V.growthBefore != null && V.growthAfter != null) {
          V.growthDelta = V.growthAfter - V.growthBefore;
        }
      }
      if (V.signed) {
        if (V.newlySigned) {
          const after = V.growthAfter != null ? V.growthAfter : '?';
          V.text =
            V.growthDelta > 0
              ? `会员签到成功 +${V.growthDelta} 成长值（${V.growthBefore}→${after}）`
              : `会员签到成功（成长值 ${after}）`;
        } else {
          V.text = `今日已签（成长值 ${V.growthAfter != null ? V.growthAfter : V.growthBefore ?? '?'}）`;
        }
      } else if (V.signFailed) {
        V.text = `会员签到失败 ${V.signError || ''}`.trim();
      } else {
        V.text = '会员中心签到未确认';
      }
      V.phase = 'done';
      V.done = true;
      cur.stage = 'yunbeiTask';
      add(V.signed ? 'success' : 'warn', V.text);
      return { done: false };
    }

    return goListen('会员中心签到：未知阶段');
  }

  /* ── 0.5) 云贝中心「做任务得云贝」：领已完成任务奖励 + 预约领云贝 +（仅会员）浏览会员中心 ── */
  if (cur.stage === 'yunbeiTask') {
    const Y = cur.yunbeiTask;
    const goListenStage = () => {
      Y.phase = 'done';
      Y.done = true;
      cur.stage = 'listen';
      return { done: false };
    };
    if (Y.phase === 'done') return goListenStage();

    const setTaskText = (text) => {
      Y.text = text;
      if (text) add('info', text);
    };

    if (Y.phase === 'init') {
      budget.take();
      let tl = null;
      try {
        tl = await fetchYunbeiTaskList(user.cookie);
      } catch (e) {
        warn(`云贝任务列表查询异常: ${e?.message || e}`);
      }
      if (tl && tl.code === 301) return failCookie();
      if (tl && tl.ok) {
        Y.hasViewVipTask = tl.tasks.some((t) => Number(t.taskId) === 6758460 && t.completed !== true);
      } else if (tl) {
        warn(`云贝任务列表查询失败 code=${tl.code}${tl.message ? ` ${tl.message}` : ''}`);
      }
      Y.phase = 'todo';
      return { done: false };
    }

    if (Y.phase === 'todo') {
      budget.take();
      let td = null;
      try {
        td = await fetchYunbeiTaskTodo(user.cookie);
      } catch (e) {
        warn(`云贝待领奖励查询异常: ${e?.message || e}`);
      }
      if (td && td.code === 301) return failCookie();
      if (td && td.ok) {
        const claims = td.items.filter(
          (it) =>
            it.completed === true &&
            Number(it.userTaskId) > 0 &&
            it.taskName !== ''
        );
        Y.claims = claims.slice(0, 20);
        if (Y.claims.length > 0) {
          add('info', `云贝任务：发现 ${Y.claims.length} 项已完成奖励待领取`);
          Y.phase = 'claim';
        } else {
          Y.phase = 'reserve';
        }
      } else if (td) {
        warn(`云贝待领奖励查询失败 code=${td.code}${td.message ? ` ${td.message}` : ''}`);
        Y.phase = 'reserve';
      } else {
        Y.phase = 'reserve';
      }
      return { done: false };
    }

    if (Y.phase === 'claim') {
      if (!Array.isArray(Y.claims) || Y.claims.length === 0) {
        Y.phase = 'reserve';
        return { done: false };
      }
      budget.take();
      const claim = Y.claims.shift();
      let r;
      try {
        r = await claimYunbeiTaskReward(user.cookie, claim);
      } catch (e) {
        warn(`领取云贝任务「${claim.taskName}」异常: ${e?.message || e}`);
        return { done: false };
      }
      if (r.code === 301) return failCookie();
      if (r.ok) {
        Y.taskCount += 1;
        const pts = claim.taskPoint != null ? ` +${claim.taskPoint}` : '';
        add('success', `领取云贝任务「${claim.taskName}」${pts} 云贝`);
        Y.text = `已领取 ${Y.taskCount} 项云贝任务奖励`;
      } else {
        warn(`领取云贝任务「${claim.taskName}」未成功 code=${r.code}${r.message ? ` ${r.message}` : ''}`);
      }
      if (Y.claims.length === 0) Y.phase = 'reserve';
      return { done: false };
    }

    if (Y.phase === 'reserve') {
      budget.take();
      let info;
      try {
        info = await fetchYunbeiReserveInfo(user.cookie);
      } catch (e) {
        warn(`预约领云贝查询异常: ${e?.message || e}`);
        Y.phase = 'viewVip';
        return { done: false };
      }
      if (info.code === 301) return failCookie();
      if (!info.ok) {
        warn(`预约领云贝查询失败 code=${info.code}${info.message ? ` ${info.message}` : ''}`);
        Y.phase = 'viewVip';
        return { done: false };
      }
      const st = String(info.type || '').trim();
      if ((st === 'NO_PREV_NO_BOOK' || st === 'PREV_CLAIMED_NO_BOOKED') && info.reqId) {
        if (budget.left < 1) return { done: false };
        budget.take();
        let r;
        try {
          r = await bookYunbeiReserve(user.cookie, info.reqId);
        } catch (e) {
          warn(`预约领云贝报名异常: ${e?.message || e}`);
          Y.phase = 'viewVip';
          return { done: false };
        }
        if (r.code === 301) return failCookie();
        if (r.ok) {
          add('success', '预约领云贝：今日预约成功，明日可领奖励');
          Y.text = '预约领云贝：今日已预约';
        } else {
          warn(`预约领云贝报名未成功 code=${r.code}${r.message ? ` ${r.message}` : ''}`);
        }
        Y.phase = 'reserveVerify';
        return { done: false };
      }
      if (st === 'PREV_BOOKED_UNCLAIMED' && info.reqId && info.checkToken) {
        if (budget.left < 1) return { done: false };
        budget.take();
        let r;
        try {
          r = await receiveYunbeiReserve(user.cookie, { reqId: info.reqId, checkToken: info.checkToken });
        } catch (e) {
          warn(`领取预约云贝异常: ${e?.message || e}`);
          Y.phase = 'viewVip';
          return { done: false };
        }
        if (r.code === 301) return failCookie();
        if (r.ok) {
          const amt = r.currentAmount != null ? ` +${r.currentAmount}` : '';
          add('success', `预约领云贝：已领取${amt} 云贝`);
          Y.text = `预约领云贝：已领取${amt} 云贝`;
        } else {
          warn(`领取预约云贝未成功 code=${r.code}${r.message ? ` ${r.message}` : ''}`);
        }
        Y.phase = 'reserveVerify';
        return { done: false };
      }
      if (st === 'NO_PREV_BOOKED' || st === 'PREV_CLAIMED_BOOKED') {
        setTaskText('预约领云贝：本期已预约');
      } else if (st === 'PREV_BOOKED_UNCLAIMED') {
        warn('预约领云贝：奖励待领取但缺少 reqId/checkToken');
      } else if (!st) {
        warn('预约领云贝：活动信息为空，已跳过');
      } else {
        warn(`预约领云贝：未知状态 ${st}，已跳过`);
      }
      Y.phase = 'viewVip';
      return { done: false };
    }

    if (Y.phase === 'reserveVerify') {
      budget.take();
      try {
        const info = await fetchYunbeiReserveInfo(user.cookie);
        if (info.code === 301) return failCookie();
        if (info.ok) {
          if (info.type === 'NO_PREV_BOOKED' || info.type === 'PREV_CLAIMED_BOOKED') {
            add('success', '预约领云贝：状态已确认（本期已预约）');
          } else if (info.type === 'PREV_BOOKED_UNCLAIMED') {
            warn('预约领云贝：状态仍待领取，稍后下一轮再试');
          } else if (info.type === 'NO_PREV_NO_BOOK' || info.type === 'PREV_CLAIMED_NO_BOOKED') {
            warn('预约领云贝：状态未变为已预约');
          }
        }
      } catch (e) {
        warn(`预约领云贝复核异常: ${e?.message || e}`);
      }
      Y.phase = 'viewVip';
      return { done: false };
    }

    if (Y.phase === 'viewVip') {
      // 参考项目 2026-10-30 实测：该项是会员专属福利，非会员上报成功但进度永不推进
      if (V.eligible === true && Y.hasViewVipTask) {
        budget.take();
        try {
          await sleep(VIP_CENTER_VIEW_MS);
        } catch {}
        let r;
        try {
          r = await reportVipCenterView(user.cookie);
        } catch (e) {
          warn(`浏览会员中心上报异常: ${e?.message || e}`);
          r = null;
        }
        if (r && r.code === 301) return failCookie();
        if (r && r.ok) {
          add('success', '浏览会员中心：15 秒浏览上报成功');
        } else if (r) {
          warn(`浏览会员中心上报未成功 code=${r.code}${r.message ? ` ${r.message}` : ''}`);
        }
      } else if (Y.hasViewVipTask) {
        add('info', '浏览会员中心：非会员，已跳过（该任务仅黑胶会员进度有效）');
      }
      return goListenStage();
    }

    return goListenStage();
  }

  /* ── 1) 查询「免费听歌」任务状态 ── */
  if (cur.stage === 'listen') {
    // 兼容部署前已在 listen 阶段的旧任务：先补跑一次云贝任务
    if (cur.yunbeiTask && cur.yunbeiTask.phase !== 'done') {
      cur.stage = 'yunbeiTask';
      return { done: false };
    }
    if (D.nextCheckAt && Date.now() < Number(D.nextCheckAt)) return { done: false };
    budget.take();
    let r;
    try {
      r = await fetchListenHome(user.cookie);
    } catch (e) {
      warn(`免费听歌状态查询失败: ${e?.message || e}`);
      cur.stage = 'done';
      cur.error = `免费听歌状态查询失败: ${e?.message || e}`;
      return finish({ status: '失败', error: cur.error });
    }
    if (r.code === 301) return failCookie();
    if (!r.ok) {
      warn(`免费听歌状态查询失败 code=${r.code}${r.message ? ` ${r.message}` : ''}`);
      cur.stage = 'done';
      cur.error = `免费听歌状态查询失败 code=${r.code}`;
      return finish({ status: '失败', error: cur.error });
    }
    D.cost = r.price;
    D.coins = r.balance;
    D.skuId = r.skuId;
    D.eSource = r.eSource || 'core_normal';
    D.productName = r.productName || '免费听歌时长24小时';
    if (r.balance != null) {
      cur.balance = r.balance;
      cur.balanceKnown = true;
    }
    let text = `${D.productName} ${r.balance == null ? '?' : r.balance}/${r.price == null ? '?' : r.price}`;
    cur.dayVipText = text;
    add('info', `云贝进度：${text}`);

    if (r.price == null || r.skuId == null) {
      cur.stage = 'done';
      cur.error = '未找到免费听歌商品';
      return finish({ status: '失败', error: cur.error });
    }
    if (!isFreeRenewalProduct(r)) {
      const nonMember = isNonMemberProduct(r);
      if (!nonMember) {
        // 会员但商品不是「免费续会员」（如已下架的「黑胶SVIP升级天卡」）：直接跳过，不兑换也不刷广告
        const msg = `未兑换：当前商品「${D.productName}」不是「免费续会员」，已跳过`;
        cur.exchangeText = cur.exchangeText ? `${cur.exchangeText}；${msg}` : msg;
        add('info', msg);
        cur.stage = 'done';
        return finish({ status: '成功' });
      }
      // 非会员：不兑换任何商品，仅继续攒云贝
      add('info', `非会员：不兑换「${D.productName}」，仅攒云贝`);
      if (r.ad && !r.ad.limit && r.ad.preExtraInfo) {
        G.adInfo = r.ad;
        G.phase = 'request';
        G.coinsBefore = r.balance;
        cur.stage = 'adGain';
        return { done: false };
      }
      const msg = `未兑换：非会员，跳过「${D.productName}」（${r.balance ?? 0}/${r.price}）`;
      cur.exchangeText = cur.exchangeText ? `${cur.exchangeText}；${msg}` : msg;
      add('info', msg);
      cur.stage = 'done';
      return finish({ status: '成功' });
    }
    if ((r.balance ?? 0) >= r.price) {
      cur.stage = 'exchange';
      X.phase = 'attempt';
      X.beforePrice = r.price;
      X.beforeCoins = r.balance;
      X.done = false;
      return { done: false };
    }
    if (!r.ad || r.ad.limit || !r.ad.preExtraInfo) {
      const msg = `未兑换：${r.balance ?? 0}/${r.price}，今日广告已达上限`;
      cur.exchangeText = cur.exchangeText ? `${cur.exchangeText}；${msg}` : msg;
      add('info', msg);
      cur.stage = 'done';
      return finish({ status: '成功' });
    }
    G.adInfo = r.ad;
    G.phase = 'request';
    G.coinsBefore = r.balance;
    cur.stage = 'adGain';
    return { done: false };
  }

  /* ── 2) 赚云贝：看广告领云贝（source=515） ── */
  if (cur.stage === 'adGain') {
    if (!G.adInfo) {
      cur.stage = 'listen';
      return { done: false };
    }
    const leaveAdGain = (text) => {
      if (text) cur.adGainText = text;
      cur.stage = 'listen';
      G.phase = 'request';
      G.snap = null;
      return { done: false };
    };
    if (G.lastAt && Date.now() - G.lastAt < AD_GAIN_MIN_INTERVAL_MS) return { done: false };

    if (G.phase === 'request') {
      budget.take();
      let r;
      try {
        r = await requestYunbeiAd(user.cookie, G.adInfo);
      } catch (e) {
        warn(`广告素材请求异常: ${e?.message || e}`);
        return leaveAdGain('广告素材请求异常');
      }
      if (!r.ok) {
        warn(`广告素材请求失败 code=${r.code}${r.message ? ` ${r.message}` : ''}`);
        return leaveAdGain(`广告素材请求失败 code=${r.code}`);
      }
      G.snap = r.snap;
      G.phase = 'start';
      return { done: false };
    }

    if (G.phase === 'start') {
      budget.take();
      try {
        const r = await reportAdStart(user.cookie, G.snap);
        if (Number(r?.code) !== 200) warn(`广告开始上报失败 code=${r?.code}`);
      } catch (e) {
        warn(`广告开始上报异常: ${e?.message || e}`);
      }
      G.startAt = Date.now();
      G.phase = 'click';
      return { done: false };
    }

    if (G.phase === 'click') {
      const waitClick = AD_STAY_MIN_MS - (Date.now() - Number(G.startAt || 0));
      if (waitClick > 0) await sleep(waitClick);
      budget.take();
      try {
        const r = await reportAdClick(user.cookie, G.snap);
        if (!r.ok) warn('广告点击上报未全部成功');
      } catch (e) {
        warn(`广告点击上报异常: ${e?.message || e}`);
      }
      G.clickTime = Date.now();
      G.phase = 'video';
      return { done: false };
    }

    if (G.phase === 'video') {
      const waitVideo = AD_VIDEO_MIN_MS - (Date.now() - Number(G.clickTime || 0));
      if (waitVideo > 0) await sleep(waitVideo);
      budget.take();
      try {
        const r = await reportAdVideo(user.cookie, G.snap);
        if (Number(r?.code) !== 200) warn(`视频激励上报失败 code=${r?.code}`);
      } catch (e) {
        warn(`视频激励上报异常: ${e?.message || e}`);
      }
      G.phase = 'claim';
      return { done: false };
    }

    if (G.phase === 'claim') {
      budget.take();
      let r;
      try {
        r = await claimAdRights(user.cookie, G.snap, {
          exposureTime: G.snap?.t0,
          clickTime: G.clickTime || Date.now(),
        });
      } catch (e) {
        warn(`广告领奖异常: ${e?.message || e}`);
        return leaveAdGain('广告领奖异常');
      }
      if (!r.ok) {
        warn(`广告领奖未成功 code=${r.code}${r.message ? ` ${r.message}` : ''}`);
        return leaveAdGain(`广告领奖未成功 code=${r.code}${r.message ? ` ${r.message}` : ''}`);
      }
      G.pendingAmount = Number(G.adInfo?.amount) || 0;
      add('success', `广告领奖已受理 +${G.pendingAmount} 云贝，等待到账确认`);
      G.phase = 'verify';
      return { done: false };
    }

    if (G.phase === 'verify') {
      budget.take();
      let r;
      try {
        r = await fetchListenHome(user.cookie);
      } catch (e) {
        warn(`广告领奖复查异常: ${e?.message || e}`);
        return leaveAdGain('广告领奖复查异常');
      }
      if (!r.ok) {
        warn(`广告领奖复查失败 code=${r.code}`);
        return leaveAdGain('广告领奖复查失败');
      }
      const before = G.coinsBefore == null ? null : Number(G.coinsBefore);
      const after = r.balance;
      if (r.balance != null) {
        cur.balance = r.balance;
        cur.balanceKnown = true;
        D.coins = r.balance;
      }
      // 复核返回的 home/core 已包含最新价格/商品/广告入口，直接决定下一步，省掉一次 listen tick
      if (r.price != null) D.cost = r.price;
      if (r.skuId != null) D.skuId = r.skuId;
      if (r.eSource) D.eSource = r.eSource;
      if (r.productName) D.productName = r.productName;
      if (before == null || (after != null && after > before)) {
        G.count += 1;
        G.amountTotal += Number(G.pendingAmount) || 0;
        add('success', `广告领奖 +${G.pendingAmount} 云贝已到账（当前 ${after} 云贝，第 ${G.count} 次）`);
        G.lastAt = Date.now();
        G.pendingAmount = 0;
        G.phase = 'request';
        G.snap = null;
        G.adInfo = null;
        if (r.price != null && after != null && after >= r.price) {
          if (isFreeRenewalProduct(r)) {
            cur.stage = 'exchange';
            X.phase = 'attempt';
            X.beforePrice = r.price;
            X.beforeCoins = after;
            X.done = false;
            return { done: false };
          }
          if (!isNonMemberProduct(r)) {
            const msg = `未兑换：当前商品「${r.productName || D.productName}」不是「免费续会员」，已跳过`;
            cur.exchangeText = cur.exchangeText ? `${cur.exchangeText}；${msg}` : msg;
            add('info', msg);
            cur.stage = 'done';
            return finish({ status: '成功' });
          }
        }
        const nonMember = isNonMemberProduct(r);
        if (r.price != null && after != null && after >= r.price && nonMember) {
          add('info', `非会员：当前商品「${r.productName || D.productName}」不是「免费续会员」，跳过兑换，继续攒云贝`);
        }
        if (!r.ad || r.ad.limit || !r.ad.preExtraInfo) {
          const msg = nonMember
            ? `未兑换：非会员，跳过「${r.productName || D.productName}」（${after ?? 0}/${r.price ?? '?'}），今日广告已达上限`
            : `未兑换：${after ?? 0}/${r.price ?? '?'}，今日广告已达上限`;
          cur.exchangeText = cur.exchangeText ? `${cur.exchangeText}；${msg}` : msg;
          add('info', msg);
          cur.stage = 'done';
          return finish({ status: '成功' });
        }
        G.adInfo = r.ad;
        G.coinsBefore = after;
        cur.stage = 'adGain';
        return { done: false };
      }
      warn(`广告领奖复查未确认（云贝 ${before} → ${after == null ? '?' : after}）`);
      return leaveAdGain(`广告领奖复查未确认（${before}→${after == null ? '?' : after}）`);
    }

    return leaveAdGain(G.text || '');
  }

  /* ── 3) 云贝兑换「免费续会员」（黑胶VIP天卡，每日仅此一项） ── */
  if (cur.stage === 'exchange') {
    const cost = Number(D.cost) || 0;
    const coins = D.coins != null ? Number(D.coins) : cur.balanceKnown ? Number(cur.balance) || 0 : 0;
    const stopExchange = (text, ok = false) => {
      X.done = true;
      cur.exchangeText = cur.exchangeText ? `${cur.exchangeText}；${text}` : text;
      if (ok) {
        cur.exchangedAny = true;
        cur.exchangeCount = (Number(cur.exchangeCount) || 0) + 1;
      }
      cur.stage = 'done';
      return finish({ status: '成功' });
    };

    if (X.phase === 'attempt') {
      if (coins < cost) {
        cur.stage = 'listen';
        return { done: false };
      }
      if (D.skuId == null) return stopExchange('未兑换：缺少商品 skuId');
      budget.take();
      let tok = user.checkToken
        ? user.checkToken
        : (typeof user.takeCheckToken === 'function' ? await user.takeCheckToken() : '');
      let r;
      // 预铸池里的 token 可能过期/已被用过：遇到 407/420/430 时从池中再换一枚重试（固定 user.checkToken 不重试）
      const tokenRejected = new Set([407, 420, 430]);
      for (let attempt = 0; ; attempt += 1) {
        try {
          r = await exchangeListen(user.cookie, {
            skuId: D.skuId,
            price: cost,
            eSource: D.eSource || 'core_normal',
            checkToken: tok,
          });
        } catch (e) {
          warn(`兑换请求异常: ${e?.message || e}`);
          return stopExchange('兑换请求异常');
        }
        if (
          r.ok ||
          user.checkToken ||
          !tokenRejected.has(Number(r.code)) ||
          attempt >= 2 ||
          budget.left < 1 ||
          typeof user.takeCheckToken !== 'function'
        ) {
          break;
        }
        const nextTok = await user.takeCheckToken();
        if (!nextTok) break;
        warn(`兑换 checkToken 被拒 code=${r.code}，换池中下一枚重试`);
        tok = nextTok;
        budget.take();
      }
      if (r.code === 301) return failCookie();
      if (r.ok) {
        add('success', `兑换请求已受理（-${cost} 云贝）`);
        X.phase = 'verify';
        return { done: false };
      }
      warn(`兑换失败 code=${r.code}${r.message ? ` ${r.message}` : ''}`);
      return stopExchange(`兑换失败 code=${r.code}${r.message ? ` ${r.message}` : ''}`);
    }

    if (X.phase === 'verify') {
      budget.take();
      let r;
      try {
        r = await fetchListenHome(user.cookie);
      } catch (e) {
        warn(`兑换复核异常: ${e?.message || e}`);
        return stopExchange('兑换复核异常');
      }
      if (!r.ok) {
        warn(`兑换复核失败 code=${r.code}`);
        return stopExchange('兑换复核失败');
      }
      if (r.balance != null) {
        cur.balance = r.balance;
        cur.balanceKnown = true;
        D.coins = r.balance;
      }
      const priceChanged = r.price != null && X.beforePrice != null && Number(r.price) !== Number(X.beforePrice);
      const spent = X.beforeCoins != null && r.balance != null && Number(X.beforeCoins) - Number(r.balance) >= cost;
      if (priceChanged || spent) {
        cur.exchangeCount = (Number(cur.exchangeCount) || 0) + 1;
        cur.exchangedAny = true;
        cur.exchangeText = `已兑换 1 天免费续会员（${D.productName || '黑胶VIP天卡'}）：-${cost} 云贝`;
        add('success', cur.exchangeText);
        if (r.price != null && cur.exchangeCount < MAX_EXCHANGE_ROUNDS) {
          D.cost = r.price;
          D.coins = r.balance;
          if (r.eSource) D.eSource = r.eSource;
          D.nextCheckAt = Date.now() + NEXT_STAGE_MIN_WAIT_MS;
          X.phase = 'attempt';
          X.beforePrice = r.price;
          X.beforeCoins = r.balance;
          G.adInfo = null;
          G.phase = 'request';
          cur.stage = 'listen';
          return { done: false };
        }
        cur.stage = 'done';
        return finish({ status: '成功' });
      }
      return stopExchange('兑换未确认（云贝未扣减且价格未变）');
    }

    return stopExchange('未兑换');
  }

  if (cur.stage === 'done') return finish({ status: '成功' });

  cur.error = '未知阶段';
  return finish({ status: '失败', error: '未知阶段' });
  };

  // 快进模式：一次调用内连续推进多步（含 9s/8s 等待），直到预算用尽或没有进展
  let out = { done: false };
  for (let i = 0; i < MAX_STEPS_PER_CALL; i += 1) {
    if (budget.left < 1) break;
    const usedBefore = budget.used;
    out = await runOnce();
    if (out.done) return out;
    if (budget.used === usedBefore) break;
  }
  return out.done ? out : { done: false };
}
