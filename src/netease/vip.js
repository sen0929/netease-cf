// 网易云音乐「会员中心签到」（黑胶乐签）领成长值接口封装（EAPI，2026-12-30 实测）
//
// 链路：
//   1. GET 成长值状态 /eapi/vipnewcenter/app/level/growhpoint/basic
//        → data.userLevel.latestVipStatus === 1 表示黑胶会员有效
//        → data.userLevel.growthPoint 当前成长值；extJson 含 todayScore 等
//   2. GET 会员任务列表 /eapi/vip-center-bff/task/list
//        → missionId=-500 / mainTitle 含「乐签」的条目即每日会员中心签到
//        → status=10 未打卡、status=100 已打卡（buttonText 已打卡/已完成）
//   3. POST 签到 /eapi/vip-center-bff/task/sign  { header:{}, isNew:"1", e_r:true }
//        → code=200 且 data=true；重复签到同样返回 data=true，所以必须先查任务状态
//   4. POST 一键领取成长值 /eapi/vipnewcenter/app/level/task/reward/getall
//        → data.result=true；EAPI 失败时回退 WEAPI /weapi/vipnewcenter/app/level/task/reward/getall
//
// 实测（账号 1497142639，黑胶·柒）：签到后 task.status 10→100、growthPoint 37350→37353（+3），
//   todayScore 12→15；sign/info 旧接口当天不会落 recordId，不能用来判定是否已签到。
import { eapiPost } from './eapi.js';
import { weapiPost } from './weapi.js';

const COMMON_BODY = { deviceId: '', os: 'iOS', verifyId: 1, header: {}, e_r: true };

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

/**
 * 查询会员成长值状态。
 * 返回 { ok, code, message, userId, level, levelName, growthPoint, latestVipStatus, todayScore, currentDay, monthTaskTotalScore }
 */
export async function fetchVipGrowth(cookie) {
  const json = await eapiPost(
    '/eapi/vipnewcenter/app/level/growhpoint/basic',
    { ...COMMON_BODY },
    cookie
  );
  const code = codeOf(json);
  const ul = json?.data?.userLevel && typeof json.data.userLevel === 'object' ? json.data.userLevel : {};
  let ext = {};
  try {
    ext = JSON.parse(ul.extJson || '{}') || {};
  } catch {
    ext = {};
  }
  return {
    ok: code === 200,
    code,
    message: messageOf(json),
    userId: ul.userId == null ? '' : String(ul.userId),
    level: numberOrNull(ul.level),
    levelName: String(ul.levelName || ''),
    growthPoint: numberOrNull(ul.growthPoint),
    latestVipStatus: numberOrNull(ul.latestVipStatus),
    todayScore: numberOrNull(ext.todayScore),
    currentDay: String(ext.currentDay || ''),
    monthTaskTotalScore: numberOrNull(ext.monthTaskTotalScore),
  };
}

function normalizeTask(raw) {
  return {
    missionId: numberOrNull(raw?.missionId),
    missionType: numberOrNull(raw?.missionType),
    missionCode: String(raw?.missionCode || ''),
    mainTitle: String(raw?.mainTitle || ''),
    subTitle: String(raw?.subTitle || ''),
    buttonText: String(raw?.buttonText || ''),
    status: numberOrNull(raw?.status),
    worth: numberOrNull(raw?.worth),
    vip: raw?.vip === true,
  };
}

/** 查询会员任务列表（含每日黑胶乐签） */
export async function fetchVipTaskList(cookie) {
  const json = await eapiPost(
    '/eapi/vip-center-bff/task/list',
    { deviceId: '', os: 'iOS', verifyId: 1, header: {}, isNew: 1, e_r: true },
    cookie
  );
  const code = codeOf(json);
  const tasks = Array.isArray(json?.data) ? json.data.map(normalizeTask) : [];
  return { ok: code === 200, code, message: messageOf(json), tasks };
}

/** 是否每日黑胶乐签任务（missionId=-500，或标题含「乐签」/「黑胶…签」） */
export function isVipSignTask(task) {
  const title = String(task?.mainTitle || '');
  return (
    Number(task?.missionId) === -500 ||
    title.includes('乐签') ||
    (title.includes('黑胶') && title.includes('签'))
  );
}

/** 任务是否已打卡：status=100 或按钮文案为已打卡/已完成 */
export function isVipSignTaskDone(task) {
  return (
    Number(task?.status) === 100 ||
    /已打卡|已完成/.test(String(task?.buttonText || ''))
  );
}

export function findVipSignTask(tasks) {
  return (Array.isArray(tasks) ? tasks : []).find(isVipSignTask) || null;
}

/** 执行每日会员中心签到（黑胶乐签）；重复签到也会返回 data=true，需先查任务状态 */
export async function signVipTask(cookie) {
  const json = await eapiPost(
    '/eapi/vip-center-bff/task/sign',
    { header: {}, isNew: '1', e_r: true },
    cookie
  );
  const code = codeOf(json);
  return {
    ok: code === 200 && json?.data === true,
    code,
    data: json?.data === true,
    message: messageOf(json),
  };
}

/** 一键领取所有已完成会员任务的成长值（EAPI） */
export async function claimVipGrowthRewardsEapi(cookie) {
  const json = await eapiPost(
    '/eapi/vipnewcenter/app/level/task/reward/getall',
    { ...COMMON_BODY },
    cookie
  );
  const code = codeOf(json);
  const result = json?.data?.result === true;
  return { ok: code === 200 && result, code, result, message: messageOf(json), via: 'eapi' };
}

/** 一键领取成长值（WEAPI 回退） */
export async function claimVipGrowthRewardsWeapi(cookie) {
  const json = await weapiPost('/weapi/vipnewcenter/app/level/task/reward/getall', {}, cookie);
  const code = codeOf(json);
  const result = json?.data?.result === true;
  return { ok: code === 200 && result, code, result, message: messageOf(json), via: 'weapi' };
}
