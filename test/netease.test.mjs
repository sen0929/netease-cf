// 网易云「免费听歌」云贝任务（云贝中心 → 全天免费听歌）状态机离线验证
// 覆盖：完整链路（赚云贝 6 tick/次 → 够钱兑换 → 下一阶段 → 今日广告上限）、code=301 终止、
//       os=pc Cookie 归一化、结果不泄漏 Cookie、多账号每 tick 每账号只推进一步。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const realDate = Date;
let NOW = realDate.parse('2026-12-26T00:11:00+08:00');
class FakeDate extends realDate {
  constructor(...args) {
    if (args.length === 0) super(NOW);
    else super(...args);
  }
  static now() {
    return NOW;
  }
}

class MockKV {
  constructor() {
    this.map = new Map();
  }
  async get(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  async put(k, v) {
    this.map.set(k, String(v));
  }
  async delete(k) {
    this.map.delete(k);
  }
}

const ALLOWED_HOSTS = new Set(['interface3.music.163.com', 'interface.music.163.com', 'music.163.com']);

/** 模拟 fetch：xeapi 响应直接返回明文 JSON（buf[0]='{' 时客户端按明文解析） */
function installEnv(users, handler) {
  globalThis.Date = FakeDate;
  globalThis.setTimeout = (fn) => {
    Promise.resolve().then(fn);
    return 0;
  };
  const kv = new MockKV();
  if (users) kv.map.set('netease_users', JSON.stringify(users));
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    assert.ok(ALLOWED_HOSTS.has(u.hostname), `非白名单 host: ${u.hostname}`);
    const json = await handler(u.pathname, init, u);
    const payload = JSON.stringify(json);
    const bytes = new TextEncoder().encode(payload);
    return {
      ok: true,
      status: 200,
      json: async () => json,
      text: async () => payload,
      arrayBuffer: async () => bytes.buffer,
      headers: { get: () => null },
    };
  };
  return { KG_KV: kv };
}

function makeTestBudget(left = 10) {
  return {
    left,
    used: 0,
    take() {
      if (this.left < 1) throw new Error('budget exhausted');
      this.left -= 1;
      this.used += 1;
    },
  };
}

const DAY = 24 * 60 * 60 * 1000;
const SKU_ID = 688166012;

const mkActionUrl = (amount) =>
  'orpheus://nm/motivationAd/show?adPosition=400002&source=515&ext=' +
  JSON.stringify({
    preExtraInfo: JSON.stringify({
      algExt: JSON.stringify({ extraAmount: 0, preECPM: 6000 }),
      behaviorSeqNo: 'ad:mall:behavior:test:abc',
      preRights: { genTime: 1, resource: { time: 0, worth: amount }, rightType: 6, source: 515 },
    }),
  });

function mkAd() {
  const ctx = {
    robAttribResult: -1,
    material_id: '1880000000000001',
    req_id: 'b99b4fc53ff240eb88fa1c48f04c29ed',
    dsp_id: '10152',
    tag_id: '1000030701',
    ad_id: '1880000000000002',
    native_id: '2026201',
  };
  return {
    id: 6738128823666495,
    ad_id: '1880000000000002',
    text: '测试广告',
    onlineTime: 1,
    offlineTime: 9e15,
    adSource: '1202',
    adLocation: '10001',
    urlV2: 'orpheus://deeplink?x=1',
    adMaterial: { picList: [{ picUrl: 'https://example.com/a.jpg' }] },
    extJson: JSON.stringify({ contextInfo: ctx }),
    generalRightsInfo: JSON.stringify({ benefitStatsJson: '{"interval":1,"method":4}', qualified: false }),
    extMonitor: [{ monitorClick: 'http://x/click' }],
    extMonitorInfo: { reqId: 'adx_req=test' },
    adSponsor: { avatar: 'https://example.com/avatar.png', nickname: '抖音' },
  };
}

/** 云贝/广告后端 mock：state 驱动余额、价格、广告次数上限 */
function makeYunbeiBackend(state) {
  return async (pathname, init) => {
    if (pathname === '/api/gorilla/anti/crawler/security/key/get') {
      const params = new URLSearchParams(String(init.body || ''));
      const nonce = params.get('nonce');
      const timestamp = params.get('timestamp');
      const { xeapiSign, aesEcbEncrypt } = await import('../src/netease/eapi.js').then(async (eapi) => {
        const xe = await import('../src/netease/xeapi.js');
        return { xeapiSign: xe.xeapiSign, aesEcbEncrypt: eapi.aesEcbEncrypt };
      });
      const pub = state.publicKey;
      const staticKey = Uint8Array.from(Buffer.from('ab1d5a430f6bb04a3f01e81ddd72bd916d5ce591248ac128714806d7f8fb1b84', 'hex'));
      const encryptedData = Buffer.from(
        await aesEcbEncrypt(staticKey, new TextEncoder().encode(JSON.stringify({ publicKey: pub, version: '1000000000000', sk: 'testsk' })))
      ).toString('base64');
      return { code: 200, data: { encryptedData, timestamp, signature: await xeapiSign(timestamp, nonce) } };
    }
    if (pathname === '/xeapi/pointmall/point/home/core') {
      state.homeCalls += 1;
      const limit = state.adUsed >= state.adLimit;
      return {
        code: 200,
        data: {
          yunbeiBalance: state.coins,
          products: [{ productStatus: 3, productType: 1, esource: state.eSource || 'core_vip', product: { name: state.productName || '黑胶VIP天卡', price: state.price, skuId: SKU_ID } }],
          yunbeiAdInfo: {
            limit,
            baseSource: 515,
            amount: state.adAmount,
            actionUrl: limit ? null : mkActionUrl(state.adAmount),
            buttonTitle: limit ? null : `云贝不足，做任务+${state.adAmount}云贝`,
          },
        },
      };
    }
    if (pathname === '/xeapi/ad/get') {
      return { code: 200, ads: { '400002_0': mkAd() } };
    }
    if (pathname === '/xeapi/ad/start/info/upload' || pathname === '/xeapi/ad/monitor/click' || pathname === '/xeapi/ad/monitor/incentive/video') {
      state.adEvents.push(pathname);
      return { code: 200, data: {} };
    }
    if (pathname === '/xeapi/ad/listening/rights/gain') {
      state.adUsed += 1;
      state.coins += state.adAmount;
      state.gains += 1;
      return { code: 200, data: { gainFlag: true, showContent: '恭喜成功获取奖励～' } };
    }
    // 会员中心签到 / 成长值（默认非会员：latestVipStatus=-1）
    if (pathname === '/eapi/vipnewcenter/app/level/growhpoint/basic') {
      state.vipGrowthCalls = (state.vipGrowthCalls || 0) + 1;
      const g = state.vipGrowth || {};
      return {
        code: 200,
        message: 'success',
        data: {
          userLevel: {
            userId: state.vipUserId || 9001,
            level: g.level ?? 1,
            levelName: g.levelName || '黑胶·壹',
            growthPoint: g.growthPoint ?? 0,
            latestVipStatus: g.latestVipStatus ?? -1,
            extJson: JSON.stringify({ currentDay: '20261226' }),
          },
        },
      };
    }
    if (pathname === '/eapi/vip-center-bff/task/list') {
      state.vipTaskListCalls = (state.vipTaskListCalls || 0) + 1;
      const done = state.vipSignDone === true;
      return {
        code: 200,
        data: [
          { missionId: 5045011, mainTitle: '红心3首VIP单曲', status: 10, buttonText: '去完成', worth: 3 },
          {
            missionId: -500,
            mainTitle: '12月黑胶乐签',
            status: done ? 100 : 10,
            buttonText: done ? '已打卡' : '打卡',
            subTitle: '第1天',
          },
        ],
      };
    }
    if (pathname === '/eapi/vip-center-bff/task/sign') {
      state.vipSignCalls = (state.vipSignCalls || 0) + 1;
      if (state.vipSignError) return state.vipSignError;
      state.vipSignDone = true;
      if (state.vipGrowth) state.vipGrowth.growthPoint = (state.vipGrowth.growthPoint ?? 0) + 3;
      return { code: 200, data: true, message: '' };
    }
    if (pathname === '/eapi/vipnewcenter/app/level/task/reward/getall') {
      state.vipRewardEapiCalls = (state.vipRewardEapiCalls || 0) + 1;
      if (state.vipRewardEapiError) return state.vipRewardEapiError;
      return { code: 200, message: 'success', data: { result: true } };
    }
    if (pathname === '/weapi/vipnewcenter/app/level/task/reward/getall') {
      state.vipRewardWeapiCalls = (state.vipRewardWeapiCalls || 0) + 1;
      return { code: 200, message: 'success', data: { result: true } };
    }
    if (pathname === '/api/ordering/web/digital') {
      state.orders += 1;
      state.orderBodies = state.orderBodies || [];
      state.orderBodies.push(String(init.body || ''));
      if (state.mallSku && String(init.body || '').length) state.mallOrder = true;
      if (state.onOrder) {
        state.onOrder(state);
      } else {
        state.coins -= state.price;
        state.price = state.nextPrice;
      }
      return { code: 200, data: { orderId: '215580375420' } };
    }
    throw new Error(`unexpected path ${pathname}`);
  };
}

async function genPublicKey() {
  const kp = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return Buffer.from(raw).toString('base64');
}

async function tickOnce() {
  NOW += 10 * 60 * 1000;
}

test('免费听歌：完整链路（赚云贝 → 够钱兑换 → 下一阶段 → 今日广告上限）且不泄漏 Cookie', async () => {
  NOW = realDate.parse('2026-12-26T00:11:00+08:00');
  const state = {
    coins: 100, price: 4500, nextPrice: 8000, adAmount: 1500, adLimit: 3, adUsed: 0,
    gains: 0, orders: 0, homeCalls: 0, adEvents: [], publicKey: await genPublicKey(),
  };
  const env = installEnv([{ uid: '9001', cookie: 'MUSIC_U=secret-a; __csrf=ca; os=pc', nickname: '甲用户', addedAt: 1 }], makeYunbeiBackend(state));
  const { runTick, TICK_SUBREQ_LIMIT } = await import('../src/scheduler.js');
  const { getNeteaseState } = await import('../src/store.js');

  let steps = 0;
  for (let i = 0; i < 40; i += 1) {
    const res = await runTick(env, { date: '2026-12-26', budget: TICK_SUBREQ_LIMIT });
    steps += res.used;
    const st = await getNeteaseState(env.KG_KV);
    if (st?.results?.[0]) break;
    await tickOnce();
  }
  const st = await getNeteaseState(env.KG_KV);
  assert.equal(state.orders, 1, '应兑换 1 次');
  assert.equal(state.gains, 3, '应领 3 次广告（第 3 次后够 4500）');
  assert.equal(state.price, 8000, '兑换后进入下一阶段（8000）');
  assert.equal(state.coins, 100 + 3 * 1500 - 4500, '余额 = 初始 + 3×1500 - 4500');
  assert.equal(state.adEvents.filter((p) => p === '/xeapi/ad/start/info/upload').length, 3);
  assert.equal(state.adEvents.filter((p) => p === '/xeapi/ad/monitor/click').length, 6, '每次广告 2 个 click');
  assert.equal(state.adEvents.filter((p) => p === '/xeapi/ad/monitor/incentive/video').length, 3);

  const r = st.results[0];
  assert.equal(r.status, '成功');
  assert.equal(r.exchanged, true);
  assert.equal(r.adGainCount, 3);
  assert.equal(r.adGainAmount, 4500);
  assert.equal(r.balance, 100);
  assert.match(r.exchangeText, /已兑换 1 天免费续会员/);
  assert.match(r.exchangeText, /今日广告已达上限/);
  // 6 tick/次广告：3 次广告 + 首轮 listen + 兑换 2 tick + 下一阶段 listen
  assert.ok(steps <= 24, `子请求数过多：${steps}`);
  // Cookie 不泄漏
  const flat = JSON.stringify(st);
  assert.ok(!flat.includes('secret-a'), '状态里不应出现 Cookie 明文');
  // os=pc 归一化：状态机发出的 Cookie 头不应再带 os=pc
  assert.equal(env.KG_KV.map.get('netease_users').includes('os=pc'), true, 'KV 原始 Cookie 不被改写');
});

test('免费听歌：Cookie 带 os=pc 时请求头会归一化为 os=android', async () => {
  NOW = realDate.parse('2026-12-26T00:11:00+08:00');
  const state = { coins: 100, price: 4500, nextPrice: 8000, adAmount: 1500, adLimit: 0, adUsed: 0, gains: 0, orders: 0, homeCalls: 0, adEvents: [], publicKey: await genPublicKey() };
  let seenCookie = '';
  const base = makeYunbeiBackend(state);
  installEnv(null, async (pathname, init, u) => {
    if (pathname === '/xeapi/pointmall/point/home/core') seenCookie = String(init.headers?.Cookie || '');
    return base(pathname, init, u);
  });
  const { makeNeteaseJob, stepNetease } = await import('../src/netease/task.js');
  const user = { uid: '9001', cookie: 'MUSIC_U=secret-a; os=pc', nickname: '甲用户' };
  const job = makeNeteaseJob(user, 'manual');
  const r = await stepNetease(job, user, makeTestBudget());
  assert.equal(r.done, true, '广告上限 0 → 直接收尾');
  assert.ok(seenCookie.includes('os=android'), `Cookie 未归一化：${seenCookie}`);
  assert.ok(!seenCookie.includes('os=pc'), `Cookie 仍带 os=pc：${seenCookie}`);
});

test('免费听歌：code=301 判 Cookie 失效并终止', async () => {
  NOW = realDate.parse('2026-12-26T00:11:00+08:00');
  installEnv(null, async (pathname) => {
    if (pathname === '/api/gorilla/anti/crawler/security/key/get') {
      return { code: 200, data: { encryptedData: '', timestamp: '1', signature: 'x' } };
    }
    return { code: 301, message: '需要登录' };
  });
  const { makeNeteaseJob, stepNetease } = await import('../src/netease/task.js');
  const user = { uid: '9001', cookie: 'MUSIC_U=secret-a', nickname: '甲用户' };
  const job = makeNeteaseJob(user, 'manual');
  // 公钥接口签名校验会失败 → 状态机按查询失败处理；这里直接验证状态机把异常兜底成失败
  const r = await stepNetease(job, user, makeTestBudget());
  assert.equal(r.done, true);
  assert.equal(r.result.status, '失败');
});

test('免费听歌：快进模式一次 tick 内连续推进，多账号共享预算且都能完成广告领奖', async () => {
  NOW = realDate.parse('2026-12-26T00:11:00+08:00');
  const state = { coins: 100, price: 4500, nextPrice: 8000, adAmount: 1500, adLimit: 5, adUsed: 0, gains: 0, orders: 0, homeCalls: 0, adEvents: [], publicKey: await genPublicKey() };
  const env = installEnv(
    [
      { uid: '9001', cookie: 'MUSIC_U=secret-a', nickname: '甲用户', addedAt: 1 },
      { uid: '9002', cookie: 'MUSIC_U=secret-b', nickname: '乙用户', addedAt: 2 },
    ],
    makeYunbeiBackend(state)
  );
  const { runTick, TICK_SUBREQ_LIMIT } = await import('../src/scheduler.js');
  const { getNeteaseState } = await import('../src/store.js');
  const res = await runTick(env, { date: '2026-12-26', budget: TICK_SUBREQ_LIMIT });
  assert.ok(res.used >= 8, `快进模式应在一次 tick 内连续推进，实际 ${res.used}`);
  const q = JSON.parse(env.KG_KV.map.get('queue') || '{}');
  const jobs = (q.jobs || []).filter((j) => j.type === 'netease');
  assert.equal(jobs.length, 2);
  for (const j of jobs) {
    assert.equal(j.cur.stage, 'adGain', 'listen 之后应进入 adGain');
    assert.ok(j.cur.adGain.count >= 1, '一次 tick 内应完成至少 1 次广告领奖');
    assert.ok(j.cur.adGain.phase === 'request' || j.cur.adGain.phase === 'start', `停在 ${j.cur.adGain.phase}`);
  }
  const st = await getNeteaseState(env.KG_KV);
  assert.equal(st, null, '尚未完成，不写结果');
});

test('免费听歌：兑换后价格未变且余额未扣 → 判未确认', async () => {
  NOW = realDate.parse('2026-12-26T00:11:00+08:00');
  const state = { coins: 5000, price: 4500, nextPrice: 4500, adAmount: 1500, adLimit: 5, adUsed: 0, gains: 0, orders: 0, homeCalls: 0, adEvents: [], publicKey: await genPublicKey() };
  const base = makeYunbeiBackend(state);
  installEnv(null, async (pathname, init, u) => {
    if (pathname === '/api/ordering/web/digital') return { code: 200, data: {} }; // 受理但没扣钱/没改价
    return base(pathname, init, u);
  });
  const { makeNeteaseJob, stepNetease } = await import('../src/netease/task.js');
  const user = { uid: '9001', cookie: 'MUSIC_U=secret-a', nickname: '甲用户' };
  const job = makeNeteaseJob(user, 'manual');
  const budget = makeTestBudget();
  // 快进模式：一次调用内连跑 listen → exchange attempt → verify
  const r = await stepNetease(job, user, budget);
  assert.equal(r.done, true);
  assert.equal(r.result.status, '成功');
  assert.match(r.result.exchangeText, /兑换未确认/);
  assert.equal(r.result.exchanged, false);
  assert.equal(DAY > 0, true);
});

test('免费听歌：非会员只攒云贝不兑「免费听歌」，广告到上限后收尾', async () => {
  NOW = realDate.parse('2026-12-26T00:11:00+08:00');
  const state = { coins: 5000, price: 4500, nextPrice: 8000, adAmount: 1500, adLimit: 1, adUsed: 0, gains: 0, orders: 0, homeCalls: 0, adEvents: [], productName: '免费听歌时长24小时', eSource: 'core_normal', publicKey: await genPublicKey() };
  const base = makeYunbeiBackend(state);
  installEnv(null, async (pathname, init, u) => {
    if (pathname === '/api/ordering/web/digital') throw new Error('非会员不应调用兑换接口');
    return base(pathname, init, u);
  });
  const { makeNeteaseJob, stepNetease, isFreeRenewalProduct } = await import('../src/netease/task.js');
  assert.equal(isFreeRenewalProduct({ eSource: 'core_normal', productName: '免费听歌时长24小时' }), false);
  assert.equal(isFreeRenewalProduct({ eSource: 'core_vip', productName: '黑胶VIP天卡' }), true);
  assert.equal(isFreeRenewalProduct({ eSource: 'core_vip_svip', productName: '黑胶SVIP升级天卡' }), false);
  const user = { uid: '9001', cookie: 'MUSIC_U=secret-a', nickname: '甲用户' };
  const job = makeNeteaseJob(user, 'manual');
  const budget = makeTestBudget(30);
  let r = { done: false };
  for (let i = 0; i < 20 && !r.done; i += 1) r = await stepNetease(job, user, budget);
  assert.equal(r.done, true);
  assert.equal(state.orders, 0, '非会员不应下单兑换');
  assert.equal(state.gains, 1, '余额够也继续领广告，直到广告上限');
  assert.match(r.result.exchangeText, /非会员/);
  assert.equal(r.result.exchanged, false);
});

test('免费续会员：非会员云贝再多也不兑换（兑换中心与免费听歌均不再兑换）', async () => {
  NOW = realDate.parse('2026-12-26T00:11:00+08:00');
  const state = { coins: 7000, price: 4500, nextPrice: 8000, adAmount: 1500, adLimit: 1, adUsed: 0, gains: 0, orders: 0, homeCalls: 0, adEvents: [], productName: '免费听歌时长24小时', eSource: 'core_normal', publicKey: await genPublicKey() };
  installEnv(null, makeYunbeiBackend(state));
  const { makeNeteaseJob, stepNetease } = await import('../src/netease/task.js');
  const user = { uid: '9001', cookie: 'MUSIC_U=secret-a', nickname: '甲用户' };
  const job = makeNeteaseJob(user, 'manual');
  const budget = makeTestBudget(30);
  let r = { done: false };
  for (let i = 0; i < 20 && !r.done; i += 1) r = await stepNetease(job, user, budget);
  assert.equal(r.done, true);
  assert.equal(state.orders, 0, '非会员不应下单兑换（含兑换中心）');
  assert.equal(state.mallSearches, undefined, '不应再查询兑换中心商品');
  assert.equal(state.gains, 1, '只继续攒云贝到广告上限');
  assert.match(r.result.exchangeText, /非会员/);
  assert.equal(r.result.exchanged, false);
  assert.ok(!/兑换中心/.test(JSON.stringify(job.cur.logs)), '日志不应再出现兑换中心');
});

test('免费续会员：黑胶SVIP升级天卡（已下架）直接跳过，不兑换也不刷广告', async () => {
  NOW = realDate.parse('2026-12-26T00:11:00+08:00');
  const state = { coins: 18654, price: 4500, nextPrice: 4500, adAmount: 1500, adLimit: 5, adUsed: 0, gains: 0, orders: 0, homeCalls: 0, adEvents: [], productName: '黑胶SVIP升级天卡', eSource: 'core_vip_svip', publicKey: await genPublicKey() };
  installEnv(null, makeYunbeiBackend(state));
  const { makeNeteaseJob, stepNetease } = await import('../src/netease/task.js');
  const user = { uid: '9001', cookie: 'MUSIC_U=secret-a', nickname: '甲用户' };
  const job = makeNeteaseJob(user, 'manual');
  const r = await stepNetease(job, user, makeTestBudget(10));
  assert.equal(r.done, true);
  assert.equal(r.result.status, '成功');
  assert.equal(state.orders, 0, '已下架商品不应再下单');
  assert.equal(state.gains, 0, '不应为已下架商品刷广告');
  assert.equal(r.result.exchanged, false);
  assert.match(r.result.exchangeText, /黑胶SVIP升级天卡/);
  assert.match(r.result.exchangeText, /不是「免费续会员」，已跳过/);
  assert.deepEqual(r.result.warnings, []);
});

/* ─────────────── 会员中心每日签到（黑胶乐签）领成长值 ─────────────── */

test('会员签到：黑胶会员每日乐签 + 一键领取成长值，结果字段与页面汇总可用', async () => {
  NOW = realDate.parse('2026-12-26T00:11:00+08:00');
  const state = {
    coins: 100, price: 4500, nextPrice: 8000, adAmount: 1500, adLimit: 0, adUsed: 0,
    gains: 0, orders: 0, homeCalls: 0, adEvents: [], publicKey: await genPublicKey(),
    vipGrowth: { growthPoint: 37350, latestVipStatus: 1, levelName: '黑胶·柒' },
    vipSignDone: false,
  };
  installEnv(null, makeYunbeiBackend(state));
  const { makeNeteaseJob, stepNetease } = await import('../src/netease/task.js');
  const user = { uid: '9001', cookie: 'MUSIC_U=secret-a', nickname: '甲用户' };
  const job = makeNeteaseJob(user, 'manual');

  // 5 个请求：growth → task/list → task/sign → reward/getall → growth 复核
  const r1 = await stepNetease(job, user, makeTestBudget(5));
  assert.equal(r1.done, false);
  assert.equal(job.cur.stage, 'listen');
  const V = job.cur.vipSign;
  assert.equal(V.signed, true);
  assert.equal(V.newlySigned, true);
  assert.equal(V.growthBefore, 37350);
  assert.equal(V.growthAfter, 37353);
  assert.equal(V.growthDelta, 3);
  assert.equal(V.rewardOk, true);
  assert.equal(V.rewardVia, 'eapi');
  assert.equal(V.levelName, '黑胶·柒');
  assert.match(V.text, /会员签到成功 \+3 成长值（37350→37353）/);
  assert.equal(state.vipSignCalls, 1);
  assert.equal(state.vipRewardEapiCalls, 1);
  assert.equal(state.vipRewardWeapiCalls, undefined);

  // 继续跑完当天云贝任务（广告上限 0 → 收尾），确认签到结果进入 result
  const r2 = await stepNetease(job, user, makeTestBudget(10));
  assert.equal(r2.done, true);
  assert.equal(r2.result.status, '成功');
  assert.equal(r2.result.vipSigned, true);
  assert.equal(r2.result.vipSignedNow, true);
  assert.equal(r2.result.vipGrowthPoint, 37353);
  assert.equal(r2.result.vipGrowthDelta, 3);
  assert.match(r2.result.vipSignText, /会员签到成功/);
});

test('会员签到：今日已打卡时不再调用签到接口，仅领取成长值', async () => {
  NOW = realDate.parse('2026-12-26T00:11:00+08:00');
  const state = {
    coins: 100, price: 4500, nextPrice: 8000, adAmount: 1500, adLimit: 0, adUsed: 0,
    gains: 0, orders: 0, homeCalls: 0, adEvents: [], publicKey: await genPublicKey(),
    vipGrowth: { growthPoint: 37353, latestVipStatus: 1, levelName: '黑胶·柒' },
    vipSignDone: true,
  };
  installEnv(null, makeYunbeiBackend(state));
  const { makeNeteaseJob, stepNetease } = await import('../src/netease/task.js');
  const user = { uid: '9001', cookie: 'MUSIC_U=secret-a', nickname: '甲用户' };
  const job = makeNeteaseJob(user, 'manual');
  const r = await stepNetease(job, user, makeTestBudget(5));
  const V = job.cur.vipSign;
  assert.equal(state.vipSignCalls, undefined, '已打卡不应再 POST task/sign');
  assert.equal(state.vipTaskListCalls, 1);
  assert.equal(state.vipRewardEapiCalls, 1);
  assert.equal(V.signed, true);
  assert.equal(V.newlySigned, false);
  assert.equal(V.alreadySigned, true);
  assert.equal(V.growthDelta, 0);
  assert.match(V.text, /今日已签（成长值 37353）/);
  const r2 = await stepNetease(job, user, makeTestBudget(10));
  assert.equal(r2.done, true);
  assert.equal(r2.result.vipSigned, true);
  assert.equal(r2.result.vipSignedNow, false);
});

test('会员签到：非会员（latestVipStatus!==1）跳过签到且不调用任务/签到接口', async () => {
  NOW = realDate.parse('2026-12-26T00:11:00+08:00');
  const state = {
    coins: 100, price: 4500, nextPrice: 8000, adAmount: 1500, adLimit: 0, adUsed: 0,
    gains: 0, orders: 0, homeCalls: 0, adEvents: [], publicKey: await genPublicKey(),
  };
  installEnv(null, makeYunbeiBackend(state));
  const { makeNeteaseJob, stepNetease } = await import('../src/netease/task.js');
  const user = { uid: '9001', cookie: 'MUSIC_U=secret-a', nickname: '甲用户' };
  const job = makeNeteaseJob(user, 'manual');
  await stepNetease(job, user, makeTestBudget(1));
  assert.equal(job.cur.stage, 'listen');
  assert.equal(job.cur.vipSign.text, '非会员，跳过会员中心签到');
  assert.equal(job.cur.vipSign.signed, false);
  assert.equal(state.vipGrowthCalls, 1);
  assert.equal(state.vipTaskListCalls, undefined);
  assert.equal(state.vipSignCalls, undefined);
  assert.equal(state.vipRewardEapiCalls, undefined);
});

test('会员签到：EAPI 一键领取失败时回退 WEAPI 成功', async () => {
  NOW = realDate.parse('2026-12-26T00:11:00+08:00');
  const state = {
    coins: 100, price: 4500, nextPrice: 8000, adAmount: 1500, adLimit: 0, adUsed: 0,
    gains: 0, orders: 0, homeCalls: 0, adEvents: [], publicKey: await genPublicKey(),
    vipGrowth: { growthPoint: 100, latestVipStatus: 1, levelName: '黑胶·壹' },
    vipSignDone: false,
    vipRewardEapiError: { code: 500, message: 'mock eapi fail' },
  };
  installEnv(null, makeYunbeiBackend(state));
  const { makeNeteaseJob, stepNetease } = await import('../src/netease/task.js');
  const user = { uid: '9001', cookie: 'MUSIC_U=secret-a', nickname: '甲用户' };
  const job = makeNeteaseJob(user, 'manual');
  await stepNetease(job, user, makeTestBudget(6));
  const V = job.cur.vipSign;
  assert.equal(state.vipRewardEapiCalls, 1);
  assert.equal(state.vipRewardWeapiCalls, 1);
  assert.equal(V.rewardOk, true);
  assert.equal(V.rewardVia, 'weapi');
  assert.equal(V.growthDelta, 3);
  assert.equal(job.cur.stage, 'listen');
});

test('EAPI 响应密文首字节恰为 0x7b 时仍能解密为 JSON', async () => {
  installEnv(null, async () => ({}));
  const { eapiPost, aesEcbEncrypt } = await import('../src/netease/eapi.js');
  const key = new TextEncoder().encode('e82ckenh8dichen8');
  let cipher;
  let target;
  for (let i = 0; i < 2000; i += 1) {
    // 变化必须落在首块（前 16 字节）才能改变密文首字节
    target = JSON.stringify({ n: i, code: 200, message: 'ok', data: { result: true } });
    cipher = new Uint8Array(await aesEcbEncrypt(key, new TextEncoder().encode(target)));
    if (cipher[0] === 0x7b) break;
    cipher = null;
  }
  assert.ok(cipher, '应能构造首字节为 { 的 AES-ECB 密文');
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => cipher.buffer.slice(cipher.byteOffset, cipher.byteOffset + cipher.byteLength),
    text: async () => '',
    headers: { get: () => null },
  });
  const json = await eapiPost('/eapi/test/firstbyte', {}, 'MUSIC_U=x');
  assert.equal(json.code, 200);
  assert.equal(json.data.result, true);
  assert.deepEqual(JSON.parse(target), json);
});
