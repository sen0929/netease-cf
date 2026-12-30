// 网易云「免费听歌」云贝任务（云贝中心 → 全天免费听歌）
// 流程（全部走 XEAPI，已用真机抓包 + Frida 明文 hook 对齐）：
//   1. POST /xeapi/pointmall/point/home/core
//        → data.products[0].product = { name: '免费听歌时长24小时', price, skuId }
//        → data.yunbeiAdInfo = { amount, actionUrl(含 preExtraInfo), baseSource=515, limit }
//        → data.yunbeiBalance = 当前云贝
//   2. 云贝不足时「赚云贝」：ad/get(400002_0) → ad/start/info/upload → ad/monitor/click(10/12)
//        → ad/monitor/incentive/video(stageType=2) → ad/listening/rights/gain（真实 reqParam）
//   3. 云贝够时兑换：POST /xeapi/ordering/web/digitalResources
//        { business:'YunBei', paymentMethod:4, digitalResources:[{business:'YunBei',quantity:1,skuID}],
//          ext:{sceneCode:'YB00102',eSource:'core_normal',price}, from:'h5', checkToken }
import { xeapiPostApp, XEAPI_APP_DEVICE_ID } from './xeapi.js';

export const AD_POSITION = 400002;
export const AD_TYPE_ID = '400002_0';

/** KV 里存的 Cookie 带 os=pc，xeapi 会返回空包；换成 App 的 os=android 才能正常返回 */
export function normalizeXeapiCookie(cookie) {
  const c = String(cookie || '');
  if (!/(?:^|;\s*)os=pc(?:;|$)/.test(c)) return c;
  return c.replace(/(^|;\s*)os=pc(?=;|$)/, '$1os=android; appver=9.6.48');
}

function adDeviceProfile(adReqId) {
  const DEVICE_ID = XEAPI_APP_DEVICE_ID;
  return {
    terminal: 'Redmi+K30+Pro',
    network: 1,
    op: 0,
    dev_type: 1,
    resolution: { width: 1080, height: 2356 },
    adReqId,
    memory: '7982895104',
    disk: '114895597568',
    mobilename: 'Redmi K30 Pro',
    ipv4: '',
    ipv6: '',
    android_id: DEVICE_ID,
    manufacturer: 'Redmi',
    lbs: '{"latitude":"4.9E-324","longitude":"4.9E-324"}',
    opensdkVer: 638067200,
    wxApiVer: '671106352',
    wxInstalled: true,
    supportWechatCanvas: true,
    supportQuickApp: true,
    oaid: 'e85b57f1741cb806',
    newAgent:
      'Mozilla/5.0 (Linux; Android 12; Redmi K30 Pro Build/SKQ1.211006.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/96.0.4664.104 Mobile Safari/537.36 NeteaseMusic/9.6.48.261222213418',
    useragent:
      'Mozilla/5.0 (Linux; Android 12; Redmi K30 Pro Build/SKQ1.211006.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/96.0.4664.104 Mobile Safari/537.36 NeteaseMusic/9.6.48.261222213418',
    teenMode: false,
    homePageType: 1,
    sourceFrame: 'note',
    subOsName: '',
    subOsVersion: '',
    adDeviceId: '4ff0423b-9c84-4c12-aff0-a8f35a7f43c1',
    extDevJson: '{"ad_device_id":"4ff0423b-9c84-4c12-aff0-a8f35a7f43c1"}',
    bootMark: 'e609811d-2834-4675-a66e-b4d3f7c688af',
    updateMark: '1798359337.384999698',
    isNativeSampling: false,
  };
}

function devExt() {
  return {
    teenMode: false,
    homePageType: 1,
    sourceFrame: 'note',
    opensdkVer: 638067200,
    wxApiVer: '671106352',
    wxInstalled: true,
    supportWechatCanvas: true,
    supportQuickApp: true,
    subOsName: '',
    subOsVersion: '',
    memory: '7982895104',
    disk: '114895597568',
    adDeviceId: '4ff0423b-9c84-4c12-aff0-a8f35a7f43c1',
    extDevJson: '{"ad_device_id":"4ff0423b-9c84-4c12-aff0-a8f35a7f43c1"}',
    oaid: 'e85b57f1741cb806',
    ipv4: '',
    ipv6: '',
    bootMark: 'e609811d-2834-4675-a66e-b4d3f7c688af',
    updateMark: '1798359337.384999698',
  };
}

function escSlashes(s) {
  return String(s).replace(/\//g, '\\/');
}

/** 解析 actionUrl 里的 ext.preExtraInfo（含 preRights） */
export function parseAdActionUrl(actionUrl) {
  const m = /ext=(\{.*\})/.exec(String(actionUrl || ''));
  if (!m) return null;
  try {
    const ext = JSON.parse(m[1]);
    const pre = ext.preExtraInfo ? JSON.parse(ext.preExtraInfo) : null;
    return { preExtraInfo: ext.preExtraInfo, pre };
  } catch {
    return null;
  }
}

/**
 * 云贝中心首页：免费听歌商品 + 赚云贝广告入口 + 余额
 * @returns {{ok:boolean, balance:number|null, price:number|null, skuId:number|null, productName:string,
 *            ad:null|{amount:number, source:number, actionUrl:string, preExtraInfo:string, limit:boolean}}}
 */
export async function fetchListenHome(cookie) {
  const c = normalizeXeapiCookie(cookie);
  const r = await xeapiPostApp('/xeapi/pointmall/point/home/core', {}, c);
  const d = r?.data || {};
  const prodWrap = Array.isArray(d.products) ? d.products[0] : null;
  const p = prodWrap?.product || {};
  const adInfo = d.yunbeiAdInfo || {};
  let ad = null;
  if (adInfo.actionUrl) {
    const parsed = parseAdActionUrl(adInfo.actionUrl);
    if (parsed?.preExtraInfo) {
      ad = {
        amount: Number(adInfo.amount) || 0,
        source: Number(adInfo.baseSource) || 515,
        actionUrl: String(adInfo.actionUrl),
        preExtraInfo: parsed.preExtraInfo,
        limit: adInfo.limit === true,
        buttonTitle: String(adInfo.buttonTitle || ''),
      };
    }
  }
  return {
    ok: Number(r?.code) === 200,
    code: Number(r?.code ?? -1),
    message: String(r?.message || ''),
    balance: d.yunbeiBalance != null ? Number(d.yunbeiBalance) : null,
    eSource: String(prodWrap?.esource || 'core_normal'),
    price: p.price != null ? Number(p.price) : null,
    skuId: p.skuId != null ? Number(p.skuId) : null,
    productName: String(p.name || ''),
    ad,
  };
}

/**
 * 请求一条广告素材（ad/get），返回可序列化的广告快照（存 job.cur，供后续上报/领奖）
 */
export async function requestYunbeiAd(cookie, { source, preExtraInfo }) {
  const c = normalizeXeapiCookie(cookie);
  const adReqId = `18274035318_${Date.now()}_${Math.floor(Math.random() * 9000 + 1000)}`;
  const ext = {
    ...adDeviceProfile(adReqId),
    source,
    backupUrl: '',
    preExtraInfo,
    bizReportInfo: '',
  };
  const r = await xeapiPostApp(`/xeapi/ad/get?type_ids=%5B%22${AD_TYPE_ID}%22%5D`, {
    adextjson: escSlashes(JSON.stringify(ext)),
  }, c);
  if (Number(r?.code) !== 200 || !r?.ads?.[AD_TYPE_ID]) {
    return { ok: false, code: Number(r?.code ?? -1), message: String(r?.message || 'ad/get 无广告') };
  }
  const ad = r.ads[AD_TYPE_ID];
  const ctx = JSON.parse(ad.extJson || '{}').contextInfo || {};
  const gr = ad.generalRightsInfo ? JSON.parse(ad.generalRightsInfo) : {};
  return {
    ok: true,
    snap: {
      adReqId,
      t0: Date.now(),
      source,
      preExtraInfo,
      id: ad.id,
      adId: ad.ad_id,
      text: ad.text || '',
      onlineTime: ad.onlineTime,
      offlineTime: ad.offlineTime,
      adSource: ad.adSource,
      adLocation: ad.adLocation,
      urlV2: ad.urlV2 || '',
      picUrls: (ad.adMaterial?.picList || []).map((p) => p.picUrl),
      contextInfo: ctx,
      generalRightsInfo: ad.generalRightsInfo || '',
      benefitStatsJson: gr.benefitStatsJson || '',
      extMonitor: ad.extMonitor || [],
      extMonitorInfo: ad.extMonitorInfo || {},
      sponsor: { avatar: ad.adSponsor?.avatar || '', nickname: ad.adSponsor?.nickname || '' },
      reqUid: ctx.req_id || '',
    },
  };
}

function buildDevInfo(snap, adReqId) {
  return { ...adDeviceProfile(adReqId), ext: devExt() };
}

function buildAdData(snap, adReqId, now = Date.now()) {
  const ctx = snap.contextInfo || {};
  return {
    appState: 0,
    impressid: `${adReqId}_${Math.floor(now / 1000)}_${Math.floor(Math.random() * 90 + 10)}`,
    dp_app_name: '',
    autoReportClick: false,
    pid: '',
    source: snap.source,
    type: AD_POSITION,
    clientTime: now,
    material_bottom: 0,
    material_unit_id: 0,
    onlineTime: snap.onlineTime,
    offlineTime: snap.offlineTime,
    relativePosition: 0,
    id: snap.id,
    text: snap.text,
    is_install: 0,
    absolutePosition: 0,
    rights_info: snap.benefitStatsJson,
    imgs: snap.picUrls,
    incentiveClick: 0,
    showTime: 0,
    adSource: snap.adSource,
    dspid: ctx.dsp_id,
    url: snap.urlV2,
    context_info: JSON.stringify(ctx),
    extMonitorInfo: snap.extMonitorInfo,
    requestid: adReqId,
    isNativeSampling: false,
    location: snap.adLocation,
    monitors: snap.extMonitor,
    resourceType: -1,
    adPosition: AD_POSITION,
  };
}

/** 广告开始上报（stageType=1） */
export async function reportAdStart(cookie, snap) {
  const c = normalizeXeapiCookie(cookie);
  const adData = buildAdData(snap, snap.adReqId);
  return xeapiPostApp('/xeapi/ad/start/info/upload', {
    dev_info: JSON.stringify(buildDevInfo(snap, snap.adReqId)),
    incentive_video: JSON.stringify({ stageType: 1, playDuration: 0, videoDuration: 30 }),
    ad_data: JSON.stringify(adData),
  }, c);
}

/** 点击上报（action_id 10 / 12） */
export async function reportAdClick(cookie, snap) {
  const c = normalizeXeapiCookie(cookie);
  const adReqId = `18274035318_${Date.now()}_${Math.floor(Math.random() * 9000 + 1000)}`;
  const adData = JSON.stringify(buildAdData(snap, adReqId));
  const devInfo = JSON.stringify(buildDevInfo(snap, adReqId));
  const r10 = await xeapiPostApp('/xeapi/ad/monitor/click', {
    action_id: '10', channel: 'music', dev_info: devInfo, ad_data: adData,
  }, c);
  const r12 = await xeapiPostApp('/xeapi/ad/monitor/click', {
    action_id: '12', channel: 'music', dev_info: devInfo, ad_data: adData,
  }, c);
  return { ok: Number(r10?.code) === 200 && Number(r12?.code) === 200, r10, r12 };
}

/** 视频激励上报（stageType=2） */
export async function reportAdVideo(cookie, snap) {
  const c = normalizeXeapiCookie(cookie);
  const adReqId = `18274035318_${Date.now()}_${Math.floor(Math.random() * 9000 + 1000)}`;
  const adData = buildAdData(snap, adReqId);
  return xeapiPostApp('/xeapi/ad/monitor/incentive/video', {
    dev_info: JSON.stringify(buildDevInfo(snap, adReqId)),
    incentive_video: JSON.stringify({ stageType: 2, playDuration: 0, videoDuration: 30 }),
    ad_data: JSON.stringify(adData),
  }, c);
}

/** 领奖：ad/listening/rights/gain（真实 reqParam 结构） */
export async function claimAdRights(cookie, snap, { exposureTime, clickTime } = {}) {
  const c = normalizeXeapiCookie(cookie);
  const preExtraInfo = snap.preExtraInfo;
  const appInfo = JSON.stringify({
    avatar: snap.sponsor?.avatar || '',
    productName: snap.sponsor?.nickname || '',
    pkgName: 'com.ss.android.ugc.aweme',
  });
  const reqParam = {
    extraRightsGainMethod: 0,
    rightsExtJson: preExtraInfo,
    installed: 0,
    extraRightsGainDuration: 0,
    exposureTime: exposureTime || snap.t0,
    contextInfo: JSON.stringify(snap.contextInfo || {}),
    playContinuously: false,
    appInfo,
    rightsGainDuration: 0,
    clickTime: clickTime || Date.now(),
    rightsGainType: 0,
    source: snap.source,
    userId: 18274035318,
    extraRightsType: 0,
    rightsGainMethod: 4,
    creativeType: 2,
    nextRightsGainDuration: 0,
    sniffTime: 0,
    generalRightsInfo: snap.generalRightsInfo,
    reqUid: snap.reqUid,
    preExtraInfo,
    bizReportInfo: '',
    adPosition: AD_POSITION,
    ext: JSON.stringify({ preExtraInfo, bizReportInfo: '' }),
  };
  const r = await xeapiPostApp('/xeapi/ad/listening/rights/gain', {
    reqParam: JSON.stringify(reqParam),
    checkToken: '',
  }, c);
  return {
    ok: Number(r?.code) === 200 && r?.data?.gainFlag === true,
    code: Number(r?.code ?? -1),
    message: String(r?.message || r?.data?.showContent || ''),
    gainFlag: r?.data?.gainFlag === true,
  };
}

/**
 * 云贝下单兑换（2026-12-28 真机 Frida 抓包确认：App 走的是**明文表单** POST /api/ordering/web/digital）
 *   URL : https://interface3.music.163.com/api/ordering/web/digital
 *   Head: X-antiCheatToken: <token>、X-MUSIC-LOC-SITE: 300_rn-cloudshell-center@index、
 *         cm_no_encrypt_native_tag_20220105: false、Cookie、x-music-u、App UA
 *   Body: business=YunBei&paymentMethod=4&digitalResources=[{business:'YunBei',quantity:1,skuID}]
 *         &ext={sceneCode:'YB00102',eSource,price}&from=h5&checkToken=<同 header token>
 * 注意：服务端风控要求 checkToken（= X-antiCheatToken，易盾 WatchMan 下发的 17x 位 hex，一次有效）；
 *       缺失/已用返回 HTTP 200 + code=407「为保障交易安全，需重新验证您的身份信息」。
 */
export async function exchangeListen(cookie, { skuId, price, eSource = 'core_normal', sceneCode = 'YB00102', checkToken = '' } = {}) {
  const c = normalizeXeapiCookie(cookie);
  const tok = String(checkToken || '');
  const mu = c.match(/(?:^|;\s*)MUSIC_U=([^;]+)/)?.[1] || '';
  const headers = {
    'User-Agent': 'NeteaseMusic/9.6.50.261228131914(9006050);Dalvik/2.1.0 (Linux; U; Android 12; Redmi K30 Pro Build/SKQ1.211006.001)',
    'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
    'X-MUSIC-LOC-SITE': '300_rn-cloudshell-center@index',
    cm_no_encrypt_native_tag_20220105: 'false',
    Cookie: c,
  };
  if (mu) headers['x-music-u'] = mu;
  if (tok) headers['X-antiCheatToken'] = tok;
  const body = new URLSearchParams({
    business: 'YunBei',
    paymentMethod: '4',
    digitalResources: JSON.stringify([{ business: 'YunBei', quantity: 1, skuID: Number(skuId) }]),
    ext: JSON.stringify({ sceneCode, eSource, price: Number(price) }),
    from: 'h5',
    checkToken: tok,
  }).toString();
  const res = await fetch('https://interface3.music.163.com/api/ordering/web/digital', {
    method: 'POST',
    headers,
    body,
  });
  const text = await res.text();
  let r = null;
  try { r = JSON.parse(text); } catch { r = null; }
  if (!r) {
    return { ok: false, code: -1, message: `HTTP ${res.status}`, orderID: null, data: null };
  }
  return {
    ok: Number(r?.code) === 200,
    code: Number(r?.code ?? -1),
    message: String(r?.msg || r?.message || ''),
    orderID: r?.orderID ?? null,
    data: r,
  };
}


