// 数据层：所有云端读写统一经云函数 dataApi（代理 cloud1 文档库），前端不直接连数据库
// 角色判定走云函数 whoami（基于微信 OPENID 静默返回 role），无需登录框。

// 2026-11-12 幂等修复：写操作绝不自动重试。
// 云函数「超时」不等于「没执行」——写库可能已经成功，客户端重试会造成重复下单、
// 重复生成邀请码、重复开收据、重复扣标记。只有读操作与 ping 预热才在冷启动偶发超时时重试。
// 新增写 action 时，务必同步加进这个清单。
const NO_RETRY_ACTIONS = [
  'bindBoss', 'ownerBoot', 'settleOrder', 'clearOrder', 'setOrderItemPrice', 'saveDish', 'batchSetPrices', 'deleteDish', 'saveQr',
  'saveRoom', 'saveBooking', 'deleteBooking', 'appendBookingDishes', 'approveStaff', 'removeStaff',
  'requestStaff', 'submitReservation', 'cancelReservation', 'savePreorder', 'staffSavePreorder',
  'genInvite', 'resetInvite', 'removeCompanion', 'joinByInvite', 'publishSession',
  'confirmReservation', 'rejectReservation', 'updateReservationDishes', 'closeSession',
  'sweepPending', 'markArrived', 'pushReminders', 'resetDailyFlags', 'saveKitchenManual',
  'tagLibrarySave', 'tagLibraryToggle', 'aiApplyTags',
];

// 统一调用 dataApi 云函数；result.error 视为业务失败并抛错
async function callApi(action, payload, attempt = 0) {
  try {
    const { result } = await wx.cloud.callFunction({ name: 'dataApi', data: { action, ...(payload || {}) } });
    if (!result || result.error) throw new Error((result && result.error) || '请求失败');
    return result.data;
  } catch (e) {
    if (attempt < 2 && NO_RETRY_ACTIONS.indexOf(action) === -1) {
      await new Promise((r) => setTimeout(r, 600));
      return callApi(action, payload, attempt + 1);
    }
    throw e;
  }
}

/* ===== 菜品缓存（2026-12-21：动画期间预加载，进菜单秒显）=====
 * 内存缓存仅本次小程序进程有效。开门动画播放时 gate.enter() 调 warmDishes() 拉一次，
 * 顾客进菜单页 loadDishes() 直接读缓存 → 不再现拉 156 道菜，消除"进去转圈"。
 * - TTL 60s：覆盖「入席→进菜单」窗口，又不会让今日时价旧太久；命中后后台静默刷新供下次用新价。
 * - 失败回退：预拉/现拉失败但有旧缓存 → 用旧缓存，绝不白屏；网络恢复后下次进页面自愈。
 * - 去重：_dishInFlight 保证动画与菜单页不会各拉一次。
 * - 不涉及云函数 / 金额链：时价结算仍由 submitOrder 云端按 dishId 复核，显示缓存不影响账。
 */
let _dishCache = null;
let _dishFetchedAt = 0;
let _dishInFlight = null;
const DISH_CACHE_TTL = 60 * 1000;

// 真正拉一次并写缓存（沿用原 loadDishes 口径：过滤下架）
function fetchDishesFresh() {
  return callApi('dishes').then((data) => {
    const list = (data || []).filter((d) => d.available !== false);
    _dishCache = list;
    _dishFetchedAt = Date.now();
    return list;
  });
}

// 动画期间预拉：进行中则复用，缓存新鲜则跳过；失败静默（不影响动画播放）
function warmDishes() {
  if (!_dishInFlight) {
    if (_dishCache && Date.now() - _dishFetchedAt < DISH_CACHE_TTL) return Promise.resolve(_dishCache);
    _dishInFlight = fetchDishesFresh()
      .catch(() => null)
      .then((v) => { _dishInFlight = null; return v; });
  }
  return _dishInFlight;
}

/* ===== 身份 / 角色 ===== */
// 静默取当前微信身份与角色（OPENID 由云函数上下文自动附带）
async function whoami() {
  return (await callApi('whoami')) || { openid: '', role: 'guest' };
}
// 隐藏长按入口：输解锁码一次性注册老板（云端把当前 OPENID 写入 staff(manager)）
async function bindBoss(code) {
  return await callApi('bindBoss', { code });
}
// 一次性老板身份采集：把当前微信 OPENID 上报到 owner_boot（由云端管理员读取后写入 staff）
async function ownerBoot() {
  return await callApi('ownerBoot');
}

/* ===== 顾客端 ===== */
// 读取可点菜品（公开接口，过滤下架）
// 命中新鲜缓存 → 秒显并后台静默刷新；缓存失效 → 等动画预拉结果或现拉；失败 → 退回旧缓存。
async function loadDishes() {
  if (_dishCache && Date.now() - _dishFetchedAt < DISH_CACHE_TTL) {
    // 后台静默刷新，供下次进页面拿到新价/新售罄状态；不阻塞本次显示
    fetchDishesFresh().catch(() => {});
    return _dishCache;
  }
  // 动画预拉还在进行 → 等它，避免重复请求
  const warmed = await warmDishes();
  if (warmed) return warmed;
  // 预拉失败 → 现拉兜底；仍失败但有旧缓存 → 用旧缓存，绝不白屏
  try {
    return await fetchDishesFresh();
  } catch (e) {
    if (_dishCache) return _dishCache;
    throw e;
  }
}

// 提交订单（走独立 submitOrder 云函数）
async function submitOrder({ roomNo, roomName, people, items, total, note }) {
  const { result } = await wx.cloud.callFunction({
    name: 'submitOrder',
    data: { roomNo, roomName, people, items, total, note },
  });
  if (!result || result.error) throw new Error((result && result.error) || '提交订单失败');
}

// 本包厢订单（按 room_no）
async function getOrdersByRoom(roomNo) {
  return (await callApi('ordersByRoom', { roomNo })) || [];
}

// 本包厢订单数（角标）
async function getOrderCount(roomNo) {
  const list = await getOrdersByRoom(roomNo);
  return list.length;
}

// 按包厢名取现场下单菜品（room 内页「现场下单」段用）
async function getOrdersByRoomName(roomName) {
  return (await callApi('ordersByRoomName', { roomName })) || [];
}

/* ===== 商家端：订单（店员/老板） ===== */
async function getMerchantOrders() {
  return (await callApi('merchantOrders')) || [];
}

async function settleOrder(id, paymentMethod) {
  await callApi('settleOrder', { id, paymentMethod });
}

// 结账清台：一步完成支付+开收据+closed；paymentMethod 可选（现金cash/扫码scan/记账credit），不传则用订单已有值
async function clearOrder(id, paymentMethod) {
  await callApi('clearOrder', { id, paymentMethod: paymentMethod || '' });
}
// 店员/老板：给订单里的时价菜定单价，或追加一条已定价的时价项
// payload: { id, itemIndex, unitPrice } 或 { id, mode:'add', name, unitPrice, qty }
// 云端校验权限后写库并重算整单 total，前端不自行改金额
async function setOrderItemPrice(payload) {
  return await callApi('setOrderItemPrice', payload);
}
// 老板：电子收据列表（结论 #E）
async function listReceipts() {
  return (await callApi('listReceipts')) || [];
}
// 老板：补发到店提醒（提前1天 + 2小时，结论 #3）
async function pushReminders() {
  return (await callApi('pushReminders')) || { sent: 0 };
}
// 老板：重置今日售罄/限定标记（每日开门定时，结论 #18尾）
async function resetDailyFlags() {
  return (await callApi('resetDailyFlags')) || { reset: 0 };
}

/* ===== 商家端：菜品（老板专属） ===== */
async function getDishesAdmin() {
  return (await callApi('dishesAdmin')) || [];
}

async function saveDish(id, payload) {
  await callApi('saveDish', { id, payload });
}

async function deleteDish(id) {
  await callApi('deleteDish', { id });
}
// 老板：今日时价一屏批量改价（只写 price，云端补 pricing 标；不适用于普通菜改价）
async function batchSetPrices(prices) {
  return (await callApi('batchSetPrices', { prices })) || { updated: 0 };
}

/* ===== 商家端：收款码（老板专属） ===== */
async function getPaymentQrcodes() {
  return (await callApi('paymentQrcodes')) || [];
}

async function saveQr(ch, url) {
  await callApi('saveQr', { ch, url });
}

/* ===== 包厢内容（老板专属）：环境照 + 富文本介绍 ===== */
async function getRoom(roomNo) {
  const list = (await callApi('roomGet', { roomNo })) || [];
  return list[0] || null;
}
async function saveRoom(roomNo, envPhotos, intro) {
  return await callApi('saveRoom', { roomNo, envPhotos, intro });
}

/* ===== 预订系统（场次 + 申请制） ===== */
// 顾客：开放场次列表
async function listSessions() {
  return (await callApi('listSessions')) || [];
}
// 顾客：场次详情（菜单快照）
async function sessionDetail(id) {
  return await callApi('sessionDetail', { id });
}
// 顾客：提交订位申请（时间口径改为 date + expectedArrival，见结论 #G）
async function submitReservation({ date, mealTime, expectedArrival, partySize, contactPhone, note, roomNo, dishes, orderNote, needMahjong }) {
  return await callApi('submitReservation', { date, mealTime, expectedArrival, partySize, contactPhone, note, roomNo, dishes, orderNote, needMahjong });
}
// 顾客：我的预订
async function myReservations() {
  return (await callApi('myReservations')) || [];
}
// 顾客：读取单条预订（含预点菜）
async function getReservation(id) {
  return (await callApi('getReservation', { id })) || null;
}
// 主订人：获取本桌邀请码 + 小程序码（无则生成）
async function genInvite(id) {
  return (await callApi('genInvite', { id })) || { code: '', qrcode: '' };
}
// 主订人：重置邀请码（旧码失效）
async function resetInvite(id) {
  return (await callApi('resetInvite', { id })) || { code: '' };
}
// 主订人：移除某个同桌（不传 target 则移除自己=退桌）
async function removeCompanion(id, target) {
  return (await callApi('removeCompanion', { id, target: target || '' })) || { ok: false };
}
// 同桌：凭邀请码加入本桌（绑定到这一个 reservation）
async function joinByInvite(code) {
  return (await callApi('joinByInvite', { code })) || { ok: false };
}
// 包厢门禁：判断当前 OPENID 是否为该 room 今日任一预订的关联人；解锁返回私密数据
async function roomAccess(roomNo, roomName, date) {
  return (await callApi('roomAccess', { roomNo, roomName, date })) || { unlocked: false };
}
// 顾客：保存/修改预点菜
async function savePreorder(id, dishes, orderNote) {
  return await callApi('savePreorder', { id, dishes, orderNote });
}
// 店员/老板：代客改预点（整体覆盖，不受状态限制）
async function staffSavePreorder(id, dishes, orderNote) {
  return await callApi('staffSavePreorder', { id, dishes, orderNote });
}
// 顾客：取消
async function cancelReservation(id) {
  await callApi('cancelReservation', { id });
}
// 顾客：到店自动标记（进入自己预订的包厢内页时调用，结论 #1）。roomNo 必传，无包厢上下文传空→后端跳过防误标
async function markArrived(roomNo) {
  return (await callApi('markArrived', { roomNo: roomNo || '' })) || { ok: false, count: 0 };
}
// 店员/老板：发布场次
async function publishSession({ date, mealTime, capacity, note, roomRef }) {
  return await callApi('publishSession', { date, mealTime, capacity, note, roomRef });
}
// 店员/老板：全部预订
async function listReservations() {
  return (await callApi('listReservations')) || [];
}
// 店员/老板：确认（可传 roomId 手动改厢，见结论 #H）
async function confirmReservation(id, roomId) {
  await callApi('confirmReservation', { id, roomId });
}
// 店员/老板：婉拒（可传 reason 文字原因；无可用厢时云端自动换厢，见结论 #4）
async function rejectReservation(id, reason) {
  await callApi('rejectReservation', { id, reason });
}
// 店员/老板：关场
async function closeSession(id) {
  await callApi('closeSession', { id });
}
// 店员/老板：代客改预点菜（结论 #5：顾客锁定后商家可改）
async function updateReservationDishes(id, dishes) {
  await callApi('updateReservationDishes', { id, dishes });
}
// 老板：清理过期 pending 申请（创建超 24h 仍未处理的预订标记为 cancelled，结论 #10 配套）
async function sweepPending() {
  return (await callApi('sweepPending')) || { cancelled: 0 };
}
// 店员/老板：全部场次（含已关），店务管理用
async function sessionsAdmin() {
  return (await callApi('sessionsAdmin')) || [];
}

/* ===== 标签库（2026-12-21，商家后台轻量入口） ===== */
async function getTagLibrary() {
  return (await callApi('tagLibraryList')) || [];
}
async function saveTagLib(id, tag) {
  return await callApi('tagLibrarySave', { id, tag });
}
async function toggleTagLib(id) {
  return await callApi('tagLibraryToggle', { id });
}
// AI 预贴：建议来自独立云函数 aiTag（只返回建议，不写库）
async function aiSuggestTags(dishes, tagLib) {
  const { result } = await wx.cloud.callFunction({ name: 'aiTag', data: { dishes, tagLib } });
  if (!result || result.error) throw new Error((result && result.error) || 'AI 建议失败');
  return result.data || {};
}
// 老板确认后应用：云端只局部写 tagAttrs，不碰 tags/价格/订单
async function applyAiTags(items) {
  return await callApi('aiApplyTags', { items });
}

module.exports = {
  loadDishes, warmDishes, submitOrder, getOrdersByRoom, getOrderCount, getOrdersByRoomName,
  whoami, bindBoss, ownerBoot,
  getMerchantOrders, settleOrder, clearOrder, setOrderItemPrice, listReceipts, pushReminders, resetDailyFlags,
  getDishesAdmin, saveDish, batchSetPrices, deleteDish, getPaymentQrcodes, saveQr, callApi,
  getRoom, saveRoom,
  listSessions, sessionDetail, submitReservation, myReservations, getReservation, savePreorder, staffSavePreorder, cancelReservation, markArrived,
  publishSession, listReservations, confirmReservation, rejectReservation, closeSession, sessionsAdmin, updateReservationDishes, sweepPending,
  genInvite, resetInvite, removeCompanion, joinByInvite, roomAccess,
  getTagLibrary, saveTagLib, toggleTagLib, aiSuggestTags, applyAiTags,
};
