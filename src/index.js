// 酷狗自动领取 + 网易云云贝 —— Cloudflare Workers 入口
//   概念版：/youth/* 概念 VIP（听歌 1 天 + 广告 8 次）
//   酷狗音乐：/mstc/musicsymbol/v1 豪华 VIP（5 档任务 + 5000 币兑换 1 天）
//   网易云音乐：/weapi/pointmall/user/sign 云贝签到 + /weapi/point/today/get 今日云贝
import { beijingDate } from './checkin.js';
import { ensureCoinDay, coinQuery } from './coin.js';
import { runTick, markManualPlan, TICK_CRON, TICK_SUBREQ_LIMIT } from './scheduler.js';
import { warmMintEndpoint, checkMintPushSecret, pushTokenPool } from './mint.js';
import {
  getUsers,
  upsertUser,
  removeUser,
  getState,
  clearState,
  getCoinState,
  getNeteaseUsers,
  addNeteaseUser,
  removeNeteaseUser,
  getNeteaseState,
  saveNeteaseState,
  clearNeteaseState,
} from './store.js';
import { qrKey, qrCheck, userDetail } from './kugou/endpoints.js';
import { cryptoMd5, cryptoAesEncrypt, cryptoAesDecrypt, cryptoRSAEncrypt } from './kugou/crypto.js';
import { fetchNeteaseAccount, fetchNeteaseQrKey, checkNeteaseQrLogin } from './netease/api.js';
import { weapiEncrypt } from './netease/weapi.js';
import { neteaseOpaqueId } from './netease/task.js';

const QR_TTL = 120; // 二维码有效期（秒）

// 只保留 1 条 cron（免费版每账号共 5 条，省下来给别的任务）：
// 每 10 分钟一次 tick，每次最多 3 个子请求；每天的定点计划（00:10 网易云云贝、01:10 概念版、01:20 豪华 VIP + 金币 A、
// 02:40 金币 B）由 tick 按北京时间判断到期后入队，等价于原来的多条定点 cron
const CRON_TICK = TICK_CRON; // 1,11,21,31,41,51 * * * *

export default {
  /**
   * 定时任务 —— 只有一条 tick cron
   */
  async scheduled(event, env, ctx) {
    const cron = event.cron;
    if (cron === CRON_TICK) {
      // 配置了 mint_endpoint 时顺带探活，避免免费容器（Render 15 分钟空闲睡眠）冷启动
      ctx.waitUntil(warmMintEndpoint(env.KG_KV).catch(() => false));
      return ctx.waitUntil(runTick(env));
    }
    console.warn(`[cron] unknown expression ignored: ${cron}`);
  },

  /**
   * HTTP 路由
   */
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const type = normalizeType(url.searchParams.get('type'));
    const qrType = normalizeQrType(url.searchParams.get('type'));

    try {
      switch (path) {
        case '/':
          return html(await renderStatus(env));
        case '/login': {
          const { loginPage } = await import('./pages.js');
          return html(loginPage());
        }
        case '/api/qr':
          if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);
          return handleQrGen(env, qrType);
        case '/api/qr/status':
          return handleQrStatus(request, env, qrType);
        case '/api/checkin':
          if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);
          return handleManualCheckin(request, env, type);
        case '/api/state':
          return json({ state: await getState(env.KG_KV, type) });
        case '/api/accounts':
          if (request.method === 'GET') return handleAccountsList(env, type);
          if (request.method === 'DELETE') return handleAccountDelete(request, env, type);
          return json({ ok: false, error: 'method not allowed' }, 405);
        case '/api/svip/status':
          return handleSvipStatus(env);
        case '/api/coin/status':
          return handleCoinStatus(env);
        case '/api/netease/status':
          if (request.method !== 'GET') return json({ ok: false, error: 'method not allowed' }, 405);
          return handleNeteaseStatus(env);
        case '/api/netease/account':
          if (request.method === 'DELETE') return handleNeteaseDelete(request, env);
          return json({ ok: false, error: 'method not allowed' }, 405);
        case '/api/netease/checkin':
          if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);
          return handleManualNetease(request, env);
        case '/api/mint/pool':
          if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);
          return handleMintPoolPush(request, env);
        case '/probe':
          return json(await runProbe());
        default:
          return new Response('Not Found', { status: 404 });
      }
    } catch (e) {
      console.error('unhandled error:', e);
      return json({ ok: false, error: String(e?.message || e) }, 500);
    }
  },
};

/**
 * 豪华 VIP 的账号来源：
 *   1. 优先用「酷狗音乐」扫码的独立账号池
 *   2. 没有时回退到概念版账号池（同一个酷狗账号也能领，避免重复扫码）
 */
async function resolveListKind(env, kind) {
  if (kind !== 'std') return 'concept';
  const std = await getUsers(env.KG_KV, 'std');
  return std.length > 0 ? 'std' : 'concept';
}

/* ─────────────── 状态页 ─────────────── */

async function renderStatus(env) {
  const [
    conceptState,
    stdState,
    conceptAccounts,
    stdOwnAccounts,
    conceptUsers,
    stdUsers,
    conceptCoinState,
    stdCoinState,
    neteaseUsers,
    neteaseState,
  ] = await Promise.all([
    getState(env.KG_KV, 'concept'),
    getState(env.KG_KV, 'std'),
    buildAccounts(env, 'concept'),
    buildAccounts(env, 'std'),
    getUsers(env.KG_KV, 'concept'),
    getUsers(env.KG_KV, 'std'),
    getCoinState(env.KG_KV, 'concept'),
    getCoinState(env.KG_KV, 'std'),
    getNeteaseUsers(env.KG_KV),
    getNeteaseState(env.KG_KV),
  ]);
  // 没有「酷狗音乐」专用账号时，实际执行会回退到概念版账号池，页面也按回退展示
  const stdFallback = stdOwnAccounts.length === 0 && conceptAccounts.length > 0;
  const coinUsers = stdFallback ? conceptUsers : stdUsers;
  const coinState = stdFallback ? conceptCoinState : stdCoinState;
  const { statusPage } = await import('./pages.js');
  return statusPage({
    conceptState,
    stdState,
    conceptAccounts,
    stdAccounts: stdFallback ? conceptAccounts : stdOwnAccounts,
    stdFallback,
    coinRows: buildCoinRows(coinUsers, coinState),
    coinState,
    neteaseAccounts: buildNeteaseAccounts(neteaseUsers),
    neteaseState,
  });
}

/** 网易云账号面板（只输出脱敏昵称 + 不透明 id，Cookie 不出现在前端） */
function buildNeteaseAccounts(users) {
  return (users || []).map((u) => ({
    id: neteaseOpaqueId(u.uid),
    nickname: u.nickname ? maskDisplayName(u.nickname) : maskIdentifier(u.uid),
    addedAt: u.addedAt || null,
  }));
}

/** 金币面板的一行（只输出脱敏昵称，不暴露 userid） */
function buildCoinRows(users, coinState) {
  return users.map((u) => {
    const st = coinState?.users?.[String(u.userid)] || {};
    const ex = st.exchange || {};
    return {
      nickname: u.nickname ? maskDisplayName(u.nickname) : maskIdentifier(u.userid),
      coins: Number(st.coins || 0),
      balance: st.balance == null ? null : Number(st.balance),
      days: Number(ex.days || 0),
      chest: Number(st.chest || 0),
      meals: Array.isArray(st.meals) ? st.meals.length : 0,
      order: (ex.orders || []).slice(-1)[0] || '',
    };
  });
}

/* ─────────────── 扫码登录 ─────────────── */

async function handleQrGen(env, type) {
  if (type === 'netease') return handleNeteaseQrGen(env);
  try {
    const res = await qrKey();
    const key = res.body?.data?.qrcode;
    if (!key) {
      return json({ ok: false, error: `获取二维码失败: ${JSON.stringify(res.body)?.slice(0, 300)}` });
    }
    // 生成 SVG（服务端渲染，浏览器直接展示）
    const svg = await renderQrSvg(`https://h5.kugou.com/apps/loginQRCode/html/index.html?qrcode=${key}`);
    // 存 2 分钟，并记录二维码归属的账号池（防止两类扫码串号）
    await env.KG_KV.put(`qr:${key}`, JSON.stringify({ created: Date.now(), type }), {
      expirationTtl: QR_TTL,
    });
    return json({ ok: true, key, svg, type });
  } catch (e) {
    return json({ ok: false, error: String(e?.body?.msg || e?.message || e) });
  }
}

async function handleQrStatus(request, env, type) {
  if (type === 'netease') return handleNeteaseQrStatus(request, env);
  const url = new URL(request.url);
  const key = url.searchParams.get('key');
  if (!key) return json({ status: -1, error: 'missing key' });

  const rec = await env.KG_KV.get(`qr:${key}`);
  if (!rec) return json({ status: 0 }); // 过期或不存在

  try {
    const meta = JSON.parse(rec);
    if (meta?.type && meta.type !== type) {
      return json({ status: -1, error: '二维码类型不匹配，请重新生成' });
    }
  } catch {
    /* 旧数据忽略 */
  }

  try {
    const res = await qrCheck(key);
    const data = res.body?.data || {};
    const status = Number(data.status ?? 1);
    if (status === 4) {
      const userid = data.userid;
      const token = data.token;
      if (userid && token) {
        // 扫码响应里已带昵称（标准版登录），没有时再查一次详情
        let nickname = String(data.nickname || '').trim();
        if (!nickname) {
          try {
            const detail = await userDetail({ userid, token });
            nickname = detail?.body?.data?.nickname || '';
          } catch {
            /* 忽略 */
          }
        }
        await upsertUser(env.KG_KV, { userid, token, nickname }, type);
        await env.KG_KV.delete(`qr:${key}`); // 一次性
        return json({ status: 4, nickname, type });
      }
      return json({ status: -1, error: '登录成功但缺少 token' });
    }
    return json({ status });
  } catch (e) {
    return json({ status: -1, error: String(e?.body?.msg || e?.message || e) });
  }
}

async function handleNeteaseQrGen(env) {
  try {
    const res = await fetchNeteaseQrKey();
    if (!res.ok || !res.unikey) {
      return json({ ok: false, error: `获取网易云二维码失败: ${res.message || `code=${res.code}`}` });
    }
    const key = res.unikey;
    const svg = await renderQrSvg(`https://music.163.com/login?codekey=${encodeURIComponent(key)}`);
    // 2 分钟有效；同时保存本次会话临时 Cookie，轮询 client/login 时带上
    await env.KG_KV.put(
      `qr:${key}`,
      JSON.stringify({ created: Date.now(), type: 'netease', cookie: res.cookie || '' }),
      { expirationTtl: QR_TTL }
    );
    return json({ ok: true, key, svg, type: 'netease' });
  } catch (e) {
    return json({ ok: false, error: String(e?.body?.msg || e?.message || e) });
  }
}

async function handleNeteaseQrStatus(request, env) {
  const url = new URL(request.url);
  const key = url.searchParams.get('key');
  if (!key) return json({ status: -1, error: 'missing key' });

  const rec = await env.KG_KV.get(`qr:${key}`);
  if (!rec) return json({ status: 0 });

  let meta = null;
  try {
    meta = JSON.parse(rec);
    if (meta?.type && meta.type !== 'netease') {
      return json({ status: -1, error: '二维码类型不匹配，请重新生成' });
    }
  } catch {
    /* 旧数据忽略 */
  }

  try {
    const res = await checkNeteaseQrLogin(key, meta?.cookie || '');
    const code = Number(res.code);
    if (code === 800) {
      await env.KG_KV.delete(`qr:${key}`);
      return json({ status: 0 }); // 过期
    }
    if (code === 801) return json({ status: 1, type: 'netease' }); // 等待扫码
    if (code === 802) return json({ status: 2, type: 'netease' }); // 已扫码待确认
    if (code === 803) {
      if (!res.cookie) {
        return json({ status: -1, error: res.message || '登录成功但未获取到 Cookie' });
      }
      const info = await fetchNeteaseAccount(res.cookie);
      if (!info.ok) {
        const detail = info.message ? ` ${info.message}` : '';
        return json({ status: -1, error: `账号校验失败（code=${info.code}${detail}）` });
      }
      await addNeteaseUser(env.KG_KV, { uid: info.uid, cookie: res.cookie, nickname: info.nickname });
      await env.KG_KV.delete(`qr:${key}`); // 一次性
      console.log(`netease account saved via qr: ${maskIdentifier(info.uid)}`);
      return json({
        status: 4,
        type: 'netease',
        nickname: info.nickname ? maskDisplayName(info.nickname) : maskIdentifier(info.uid),
      });
    }
    return json({ status: -1, error: res.message || `登录失败（code=${code}）` });
  } catch (e) {
    return json({ status: -1, error: String(e?.body?.msg || e?.message || e) });
  }
}

/** 二维码 SVG 渲染（动态 import qrcode 包，见 qr-render.js） */
async function renderQrSvg(text) {
  const { toSvg } = await import('./qr-render.js');
  return toSvg(text);
}

/* ─────────────── 账号管理 ─────────────── */

/**
 * 账号的不透明标识：md5(userid) 前 8 位。
 * 页面只拿到它，真实 userid 与 token 永不出现在前端。
 */
function opaqueId(userid) {
  return cryptoMd5(`kg:${userid}`).slice(0, 8);
}

/** 账号列表（脱敏，绝不返回 token） */
async function buildAccounts(env, kind) {
  const users = await getUsers(env.KG_KV, kind);
  const state = await getState(env.KG_KV, kind);

  // 从最近一次执行结果里补状态，方便一眼看到各号情况
  const byNickname = new Map();
  for (const r of state?.results || []) {
    if (r.nickname) byNickname.set(r.nickname, r);
  }

  return users.map((u) => {
    const maskedNickname = u.nickname ? maskDisplayName(u.nickname) : '';
    const r = maskedNickname ? byNickname.get(maskedNickname) : null;
    return {
      id: opaqueId(u.userid),
      nickname: maskedNickname || maskIdentifier(u.userid),
      addedAt: u.addedAt || null,
      vipExpiry: r?.vipExpiry || '',
      lastStatus: r?.status || '',
      svipOrder: r?.orderNo || '',
      svipProgress: kind === 'std' && r ? `${r.done || 0}/${r.max || 5}` : '',
    };
  });
}

/** 账号列表 API */
async function handleAccountsList(env, type) {
  const accounts = await buildAccounts(env, type);
  return json({ ok: true, type, count: accounts.length, accounts });
}

/** 删除账号 */
async function handleAccountDelete(request, env, type) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: '请求体必须是 JSON' }, 400);
  }

  const id = String(body.id || '').trim();
  if (!id) return json({ ok: false, error: '缺少 id' }, 400);

  const users = await getUsers(env.KG_KV, type);
  // 用同样的哈希比对，前端无法反推真实 userid
  const target = users.find((u) => opaqueId(u.userid) === id);
  if (!target) return json({ ok: false, error: '账号不存在（可能已删除）' }, 404);

  await removeUser(env.KG_KV, target.userid, type);

  // 全删光时一并清掉历史状态，避免状态页残留已删账号的信息
  const remaining = (await getUsers(env.KG_KV, type)).length;
  if (remaining === 0) await clearState(env.KG_KV, type);

  console.log(`account deleted [${type}]: ${maskIdentifier(target.userid)}, remaining=${remaining}`);
  return json({ ok: true, type, remaining });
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

/* ─────────────── 只读：豪华 VIP 状态 ─────────────── */

async function handleSvipStatus(env) {
  const { svipQuery } = await import('./svip.js');
  const listKind = await resolveListKind(env, 'std');
  const users = await getUsers(env.KG_KV, listKind);
  const results = [];

  for (const u of users) {
    const row = {
      nickname: u.nickname ? maskDisplayName(u.nickname) : maskIdentifier(u.userid),
      source: listKind,
      ok: false,
      eligible: false,
      done: 0,
      max: 5,
      unitCoins: 1000,
      exchangeStatus: 0,
      orderNo: '',
      needCoins: 0,
      canExchange: false,
      error: '',
    };
    try {
      const { info, detail, errcode, raw } = await svipQuery(u);
      row.ok = info.ok;
      row.eligible = info.eligible;
      row.done = info.done;
      row.max = info.max;
      row.unitCoins = info.unitCoins;
      row.exchangeStatus = info.exchangeStatus;
      row.orderNo = info.orderNo;
      row.error = info.ok ? '' : raw?.error || `errcode ${errcode}`;
      if (detail) {
        row.needCoins = detail.coins;
        row.canExchange = detail.canExchange;
      }
    } catch (e) {
      row.error = e?.body?.msg || e?.message || String(e);
    }
    results.push(row);
  }

  return json({ ok: true, source: listKind, count: results.length, results });
}

/* ─────────────── 只读：金币余额 / 今日进度 ─────────────── */

async function handleCoinStatus(env) {
  const listKind = await resolveListKind(env, 'std');
  const users = await getUsers(env.KG_KV, listKind);
  const date = beijingDate();
  const state = ensureCoinDay(await getCoinState(env.KG_KV, listKind), date);
  const results = [];

  for (const u of users) {
    try {
      results.push(await coinQuery(u, state));
    } catch (e) {
      results.push({
        nickname: u.nickname ? maskDisplayName(u.nickname) : maskIdentifier(u.userid),
        ok: false,
        error: e?.body?.msg || e?.message || String(e),
      });
    }
  }

  return json({ ok: true, source: listKind, date, count: results.length, results });
}

/* ─────────────── 网易云音乐 · 云贝账号 ─────────────── */

async function handleNeteaseStatus(env) {
  const users = await getNeteaseUsers(env.KG_KV);
  const state = await getNeteaseState(env.KG_KV);
  return json({ ok: true, count: users.length, accounts: buildNeteaseAccounts(users), state });
}

async function handleNeteaseDelete(request, env) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: '请求体必须是 JSON' }, 400);
  }

  const id = String(body?.id || '').trim();
  if (!id) return json({ ok: false, error: '缺少 id' }, 400);

  const users = await getNeteaseUsers(env.KG_KV);
  const target = users.find((u) => neteaseOpaqueId(u.uid) === id);
  if (!target) return json({ ok: false, error: '账号不存在（可能已删除）' }, 404);

  await removeNeteaseUser(env.KG_KV, target.uid);
  const remaining = (await getNeteaseUsers(env.KG_KV)).length;

  // 同步清理当天队列里的该账号 job / 结果，避免后续其它账号回写状态时把它带回页面
  const queueRaw = await env.KG_KV.get('queue');
  if (queueRaw) {
    try {
      const q = JSON.parse(queueRaw);
      let touched = false;
      if (Array.isArray(q.jobs)) {
        const nextJobs = q.jobs.filter((j) => !(j?.type === 'netease' && String(j.uid) === String(target.uid)));
        if (nextJobs.length !== q.jobs.length) {
          q.jobs = nextJobs;
          touched = true;
        }
      }
      if (q.netease && typeof q.netease === 'object') {
        if (q.netease.results && String(target.uid) in q.netease.results) {
          delete q.netease.results[String(target.uid)];
          touched = true;
        }
        if (Array.isArray(q.netease.order)) {
          const nextOrder = q.netease.order.filter((id) => String(id) !== String(target.uid));
          if (nextOrder.length !== q.netease.order.length) {
            q.netease.order = nextOrder;
            touched = true;
          }
        }
      }
      if (touched) await env.KG_KV.put('queue', JSON.stringify(q));
    } catch {
      /* 队列损坏时忽略，下一 tick 会重建 */
    }
  }

  // 清理状态页里这个账号的历史结果；全删时清空整个状态
  if (remaining === 0) {
    await clearNeteaseState(env.KG_KV);
  } else {
    const state = await getNeteaseState(env.KG_KV);
    if (state && Array.isArray(state.results)) {
      const results = state.results.filter((r) => r?.id !== id);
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
      await saveNeteaseState(env.KG_KV, {
        ...state,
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
        },
      });
    }
  }

  console.log(`netease account deleted: ${maskIdentifier(target.uid)}, remaining=${remaining}`);
  return json({ ok: true, remaining });
}

/* ─────────────── GitHub Actions 预铸 token 写入 ─────────────── */

async function handleMintPoolPush(request, env) {
  const auth = await checkMintPushSecret(env.KG_KV, request.headers.get('x-mint-secret'));
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);
  if (Number(request.headers.get('content-length') || 0) > 65536) {
    return json({ ok: false, error: 'payload too large' }, 413);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'invalid json' }, 400);
  }
  const raw = Array.isArray(body) ? body : body?.tokens;
  if (!Array.isArray(raw) || !raw.length) return json({ ok: false, error: 'missing tokens' }, 400);
  const res = await pushTokenPool(env.KG_KV, raw);
  if (!res.ok) return json(res, 400);
  console.log(`[mint-push] received=${res.received} total=${res.total}`);
  return json(res);
}

/* ─────────────── 手动执行（流式输出） ─────────────── */

async function handleManualCheckin(request, env, type) {
  const listKind = await resolveListKind(env, type);
  const users = await getUsers(env.KG_KV, listKind);
  if (users.length === 0) {
    return json({ ok: false, error: '未配置账号，请先扫码登录' }, 400);
  }

  // 流式返回日志，保持连接（HTTP 请求无墙钟限制）
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const write = (s) => writer.write(encoder.encode(s));

  const task = async () => {
    try {
      // 手动触发也走队列：只标记计划并立刻推进一个 tick（≤3 子请求），其余步骤由定时 tick 续跑
      const plan = await markManualPlan(env, type);
      write(
        `[手动] 已加入队列：${
          plan.type === 'std' ? '豪华 VIP + 金币批次 A' : '概念版签到'
        }（${plan.date}）\n`
      );
      const res = await runTick(env, {
        date: plan.date,
        manual: plan,
        budget: TICK_SUBREQ_LIMIT,
        onLog: (m) => write(`${m}\n`),
      });
      write(
        `\n本次已推进 ${res.used} 个子请求；剩余步骤由每 5 分钟定时任务继续，稍后刷新状态页查看结果。\n`
      );
    } catch (e) {
      try {
        write(`异常中止: ${e?.message || e}\n`);
      } catch {
        /* 流已关闭 */
      }
    } finally {
      try {
        await writer.close();
      } catch {
        /* 已关闭 */
      }
    }
  };
  task(); // 不 await，立即返回流

  return new Response(readable, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

async function handleManualNetease(request, env) {
  const users = await getNeteaseUsers(env.KG_KV);
  if (users.length === 0) {
    return json({ ok: false, error: '未配置网易云账号，请先扫码登录' }, 400);
  }

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const write = (s) => writer.write(encoder.encode(s));

  const task = async () => {
    try {
      const plan = await markManualPlan(env, 'netease');
      write(`[手动] 已加入队列：网易云云贝签到（${plan.date}）\n`);
      const res = await runTick(env, {
        date: plan.date,
        manual: plan,
        budget: TICK_SUBREQ_LIMIT,
        onLog: (m) => write(`${m}\n`),
      });
      write(
        `\n本次已推进 ${res.used} 个子请求；剩余步骤由每 5 分钟定时任务继续，稍后刷新状态页查看结果。\n`
      );
    } catch (e) {
      try {
        write(`异常中止: ${e?.message || e}\n`);
      } catch {
        /* 流已关闭 */
      }
    } finally {
      try {
        await writer.close();
      } catch {
        /* 已关闭 */
      }
    }
  };
  task();

  return new Response(readable, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

/* ─────────────── crypto 探针 ─────────────── */

async function runProbe() {
  const out = { ok: true, tests: {} };
  try {
    const h = cryptoMd5('1234567890');
    out.tests.md5 = h === 'e807f1fcf82d132f9bb018ca6738a19f' ? 'ok' : `fail: ${h}`;
    if (out.tests.md5 !== 'ok') out.ok = false;
  } catch (e) {
    out.tests.md5 = `error: ${e.message}`;
    out.ok = false;
  }
  try {
    const enc = await cryptoAesEncrypt('hello kg', { key: 'c24f74ca2820225badc01946dba4fdf7', iv: 'adc01946dba4fdf7' });
    const dec = await cryptoAesDecrypt(enc, 'c24f74ca2820225badc01946dba4fdf7', 'adc01946dba4fdf7');
    out.tests.aes = dec === 'hello kg' ? 'ok' : `fail: ${dec}`;
    if (out.tests.aes !== 'ok') out.ok = false;
  } catch (e) {
    out.tests.aes = `error: ${e.message}`;
    out.ok = false;
  }
  try {
    const pk = cryptoRSAEncrypt({ token: 'abc', clienttime: 1700000000 });
    out.tests.rsa = /^[0-9a-f]{256}$/.test(pk) ? 'ok' : `fail: len=${pk.length}`;
    if (out.tests.rsa !== 'ok') out.ok = false;
  } catch (e) {
    out.tests.rsa = `error: ${e.message}`;
    out.ok = false;
  }
  try {
    // 固定随机 key 的 WEAPI 向量（与 Node crypto 参考实现逐字节对照）
    const enc = await weapiEncrypt({ type: '1', foo: 'bar' }, 'TestSecret123456');
    const wantParams = 'PIBFiB6FWPf71Kq8lEx05IbBHrlzup8XnTGmZIdF7LFLj0+1wYO6SLHFJ8Dmjl09';
    const wantKey =
      '874d2df72238ddfb4f2ccb3832e25f115536c0c41ea21352cd6fb5984a62a74d02bcbf21102fb5651c3d360ce6b13cc757c2c8d37bb92e3e8a4338d12902bbf76719ab1a8d0513cedd7965d8f9ec5fc5743dc69371a4807ccb7b285c0ee394b8ea8cfe31d99835d92b5e03aefdbbc1853cd2242ce05ef44e895423458cea84b1';
    out.tests.weapi = enc.params === wantParams && enc.encSecKey === wantKey ? 'ok' : 'fail: mismatch';
    if (out.tests.weapi !== 'ok') out.ok = false;
  } catch (e) {
    out.tests.weapi = `error: ${e.message}`;
    out.ok = false;
  }
  out.date = beijingDate();
  return out;
}

/* ─────────────── 工具 ─────────────── */

function normalizeType(raw) {
  const v = String(raw || '').toLowerCase();
  if (v === 'std' || v === 'svip' || v === 'music') return 'std';
  return 'concept';
}

function normalizeQrType(raw) {
  const v = String(raw || '').toLowerCase();
  if (v === 'netease' || v === 'music163' || v === 'cloudmusic' || v === 'wy') return 'netease';
  return normalizeType(v);
}

function html(body) {
  return new Response(body, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
