// 网易云「云贝中心 → 做任务得云贝」低风险任务接口封装
//
// 已接入（全部为账号本人完成任务/领奖励，不涉及抽奖、分享、外部 App）：
//   1. 任务列表 / 待领奖励：WEAPI
//      - POST https://music.163.com/weapi/usertool/task/list/all/v3
//      - POST https://music.163.com/weapi/usertool/task/todo/query
//      - POST https://music.163.com/weapi/usertool/task/point/receive
//   2. 预约领云贝：EAPI（interface3）
//      - /eapi/new/yunbei/activity/reserve/info
//      - /eapi/new/yunbei/activity/reserve/booked
//      - /eapi/new/yunbei/activity/reserve/reward/receive
//   3. 浏览会员中心（仅黑胶会员有效）：WEAPI（interface）
//      - POST https://interface.music.163.com/weapi/vipnewcenter/app/level/task/external
import { weapiPost } from './weapi.js';
import { eapiPost } from './eapi.js';

const INTERFACE_OPTS = { host: 'interface.music.163.com' };
const EAPI_COMMON = { e_r: true, header: '{}' };

function codeOf(json) {
  const n = Number(json?.code);
  return Number.isFinite(n) ? n : -1;
}

function messageOf(json) {
  return String(json?.message || json?.msg || json?.error || '');
}

function numberOrNull(raw) {
  if (raw == null || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** 云贝任务列表 V3：返回 normal.list 中的任务（含 taskId / taskName / completed / taskPoint） */
export async function fetchYunbeiTaskList(cookie) {
  const json = await weapiPost('/weapi/usertool/task/list/all/v3', {}, cookie);
  const code = codeOf(json);
  const list = json?.data?.normal?.list;
  const tasks = Array.isArray(list)
    ? list.map((raw) => ({
        taskId: numberOrNull(raw?.taskId),
        taskName: String(raw?.taskName || ''),
        completed: raw?.completed === true,
        taskPoint: numberOrNull(raw?.taskPoint),
        actionType: numberOrNull(raw?.actionType),
        subAction: String(raw?.subAction || ''),
      }))
    : [];
  return { ok: code === 200, code, message: messageOf(json), tasks };
}

/** 查询当前可领取的已完成任务奖励（todo/query） */
export async function fetchYunbeiTaskTodo(cookie) {
  const json = await weapiPost('/weapi/usertool/task/todo/query', {}, cookie);
  const code = codeOf(json);
  const list = Array.isArray(json?.data)
    ? json.data
    : Array.isArray(json?.data?.list)
      ? json.data.list
      : [];
  const items = list.map((raw) => ({
    completed: raw?.completed === true,
    depositCode: numberOrNull(raw?.depositCode),
    period: numberOrNull(raw?.period),
    taskName: String(raw?.taskName || ''),
    taskPoint: numberOrNull(raw?.taskPoint),
    userTaskId: numberOrNull(raw?.userTaskId),
  }));
  return { ok: code === 200, code, message: messageOf(json), items };
}

/** 领取一项已完成任务的云贝奖励（一次只能领一个） */
export async function claimYunbeiTaskReward(cookie, claim) {
  const userTaskId = numberOrNull(claim?.userTaskId);
  if (userTaskId == null || userTaskId <= 0) {
    return { ok: false, code: -1, message: '缺少 userTaskId' };
  }
  const body = {
    period: String(claim?.period == null ? 1 : claim.period),
    userTaskId: String(userTaskId),
    depositCode: String(claim?.depositCode == null ? 0 : claim.depositCode),
  };
  const json = await weapiPost('/weapi/usertool/task/point/receive', body, cookie);
  const code = codeOf(json);
  return {
    ok: code === 200 && json?.data !== false,
    code,
    message: messageOf(json),
    data: json?.data,
  };
}

/** 预约领云贝活动信息 */
export async function fetchYunbeiReserveInfo(cookie) {
  const json = await eapiPost('/eapi/new/yunbei/activity/reserve/info', { ...EAPI_COMMON }, cookie);
  const code = codeOf(json);
  const d = json?.data && typeof json.data === 'object' ? json.data : {};
  return {
    ok: code === 200 && json?.success !== false,
    code,
    message: messageOf(json),
    success: json?.success !== false,
    type: String(d?.type || ''),
    reqId: String(d?.reqId || ''),
    checkToken: String(d?.checkToken || ''),
    currentAmount: numberOrNull(d?.currentAmount),
  };
}

/** 预约领云贝：本期预约 */
export async function bookYunbeiReserve(cookie, reqId) {
  const json = await eapiPost(
    '/eapi/new/yunbei/activity/reserve/booked',
    { ...EAPI_COMMON, reqId: String(reqId || '') },
    cookie
  );
  const code = codeOf(json);
  return { ok: code === 200 && json?.success !== false, code, message: messageOf(json), success: json?.success !== false };
}

/** 预约领云贝：领取上一期预约奖励 */
export async function receiveYunbeiReserve(cookie, { reqId, checkToken } = {}) {
  const json = await eapiPost(
    '/eapi/new/yunbei/activity/reserve/reward/receive',
    { ...EAPI_COMMON, reqId: String(reqId || ''), checkToken: String(checkToken || '') },
    cookie
  );
  const code = codeOf(json);
  return {
    ok: code === 200 && json?.success !== false,
    code,
    message: messageOf(json),
    success: json?.success !== false,
    currentAmount: numberOrNull(json?.data?.currentAmount),
  };
}

/** 上报「浏览会员中心」任务（仅黑胶会员账号有效；非会员上报成功但进度不推进） */
export async function reportVipCenterView(cookie) {
  const json = await weapiPost(
    '/weapi/vipnewcenter/app/level/task/external',
    { type: 1 },
    cookie,
    INTERFACE_OPTS
  );
  const code = codeOf(json);
  const inner = json?.data && typeof json.data === 'object' ? json.data : {};
  const innerCode = codeOf(inner);
  return {
    ok: code === 200 && innerCode === 200 && inner?.data === true,
    code,
    innerCode,
    message: messageOf(json) || messageOf(inner),
  };
}
