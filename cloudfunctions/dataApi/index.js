// 通用数据库代理云函数（cloud1 文档数据库版）
// 由 PostgreSQL 直连改为微信云开发文档数据库（NoSQL 集合），通过 wx-server-sdk 访问。
// 所有读写都走云函数（管理员权限），前端不直接连集合。
// 角色判定：用云函数上下文自动附带的稳定 OPENID 静默查 staff 集合，无需任何登录/弹窗。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();
const _ = db.command;

// 老板一次性注册解锁码（2026-11-29 上架合规整改）。
// 前端代码包已彻底移除该值，仅云端持有；优先读云函数环境变量 BOSS_CODE，
// 未配置时使用随云函数部署的内置值（云函数代码不随小程序包下发，反编译无法获取）。
const BOSS_CODE = process.env.BOSS_CODE || 'Aa837739';

// 订阅消息模板 ID：云端 confirmReservation 发送侧读取。
// 优先用控制台云函数环境变量 RESERVE_TPL_ID（可在不改动代码的情况下覆盖），
// 若未配置则兜底用此常量，确保部署后推送开箱即用（两处 ID 必须与 MP 后台模板一致）。
const RESERVE_TPL_ID = 'kQPofhWMCtqHYs_DobSxURk0wvQF6k9o0_Rc0O-_uDE';
const tplId = process.env.RESERVE_TPL_ID || RESERVE_TPL_ID;

// 包厢编号（与 utils/config.js ROOMS 一致，无 4 号）；确认预订时用于自动分配空闲包厢
const ROOM_IDS = ['1', '2', '3', '5', '6'];
// 各包厢容量（用于自动分配「最小合适包厢」；与 ROOMS 顺序一致，按容量升序）
// 真实值（2026-08-24 用户口述，单值取容量上限）：谷山玥16 / 满仓12 / 枕山12 / 云起8 / 知来4
const ROOM_CAP = { '1': 16, '2': 12, '3': 12, '5': 8, '6': 4 };
// 有麻将机的包厢编号（仅满仓、枕山）。顾客选「棋牌」用途时只能选这些，自动分厢 likewise 仅在这些里挑
const ROOM_MAJIANG = ['2', '3'];

// 把文档库返回的 _id 暴露为 id（前端代码统一用 .id 匹配）
function normalize(rows) {
  if (!Array.isArray(rows)) return rows;
  return rows.map((r) => (r && r._id !== undefined ? { ...r, id: r._id } : r));
}

// 合并菜品列表：相同 dish_id/name 数量累加，保留原有字段
function mergeDishes(base, additions) {
  const map = {};
  (base || []).forEach((d) => {
    const key = d.dish_id || d.name;
    if (!key) return;
    if (!map[key]) map[key] = { ...d, qty: d.qty || 1 };
    else map[key].qty += (d.qty || 1);
  });
  (additions || []).forEach((d) => {
    const key = d.dish_id || d.name;
    if (!key) return;
    if (!map[key]) map[key] = { dish_id: d.dish_id || '', name: d.name, image: d.image || '', qty: d.qty || 1, note: d.note || '', sel: d.sel || '' };
    else map[key].qty += (d.qty || 1);
  });
  return Object.values(map);
}

// 时价菜（2026-11-16）：找出订单里「尚未由店员定价」的项。
// 判定不信任前端标记：按 dishId 反查菜品库的 pricing / price，防止伪造下单时抹掉 pricePending 绕过。
// 2026-11-17：0 元菜一律视为时价（现网 10 道海鲜尚未打 pricing 标），云端兜底也能拦住。
// 老订单 items 不含 dishId，一律视为已定价 —— 旧账一分不动。
async function pendingPriceItems(items) {
  const list = Array.isArray(items) ? items : [];
  const ids = [...new Set(list.map((i) => String((i && i.dishId) || '')).filter(Boolean))];
  let marketIds = new Set();
  if (ids.length) {
    try {
      const found = (await db.collection('dishes').where({ _id: _.in(ids) }).field({ pricing: true, price: true }).limit(1000).get()).data || [];
      marketIds = new Set(found.filter((d) => d.pricing === 'market' || !(Number(d.price) > 0)).map((d) => String(d._id)));
    } catch (e) { console.warn('[pendingPrice]', e.message); }
  }
  return list.filter((i) => {
    if (!i) return false;
    if (i.pricePending === true) return true;
    return !!(i.dishId && marketIds.has(String(i.dishId)) && (!i.priced || !(Number(i.unitPrice) > 0)));
  });
}

// 预订系统辅助：集合自创建 / 手机号脱敏 / 开席时间
async function ensureCol(name) {
  try { await db.createCollection(name); } catch (e) { /* 已存在则忽略 */ }
}
function maskPhone(s) {
  if (!s) return '';
  return String(s).replace(/(\d{3})\d{4}(\d{4})/, '$1****$2');
}
// 开席时间：优先用顾客填写的「预计到达时间」；否则回退午市 11:30 / 晚市 17:30。
// 2026-11-12 统一时间口径：云函数容器为 UTC，库里的 date / arrival 全是北京时间语义，
// 必须显式写 +08:00；原先无时区后缀会被按 UTC 解析，导致取消 4h 门槛 / 定时提醒 / 分厢冲突整体偏 8 小时。
function serveAtOf(date, mealTime, arrival) {
  const hm = (arrival && /^\d{1,2}:\d{2}$/.test(arrival)) ? arrival : (mealTime === 'dinner' ? '17:30' : '11:30');
  return new Date(date + 'T' + hm + ':00+08:00');
}
// 北京时间工具：兼容 Date / {$date} / 字符串。
// 修复 String(Date).slice(0,10) 得到 "Wed Nov 12..." 乱码、以及 UTC 日期在北京 00:00-08:00 错一天。
function bjDate(v) {
  const t = tsOf(v || Date.now());
  return new Date((Number.isFinite(t) ? t : Date.now()) + 8 * 3600 * 1000);
}
function bjYMD(v) { return bjDate(v).toISOString().slice(0, 10); }
function bjHMS(v) { return bjDate(v).toISOString().slice(11, 19); }
// 用餐时段（用于包厢日历分组）：预计到达 < 14:00 算午市，否则晚市
function slotOf(arrival) {
  if (arrival && /^\d{1,2}:\d{2}$/.test(arrival)) {
    const h = parseInt(arrival.split(':')[0], 10);
    return h < 14 ? 'lunch' : 'dinner';
  }
  return '';
}
// 分厢冲突窗口（结论 #8）：占用窗口 = [到达, 到达+4h]；同日内到达时间差 < 4h 即视为冲突。
function overlapWithin(aDate, aArr, bDate, bArr) {
  if (aDate !== bDate) return false;
  const pa = serveAtOf(aDate, '', aArr).getTime();
  const pb = serveAtOf(bDate, '', bArr).getTime();
  return Math.abs(pa - pb) < 4 * 3600 * 1000;
}
// 自动分配最小合适包厢（结论 #H）：容量 ≥ 人数 且 当日该窗口空闲；无合适则返回 ''
// mahjong=true 时只在有麻将机的包厢里挑（满仓/枕山）
async function pickFreeRoom(date, arrival, partySize, mahjong) {
  const slot = slotOf(arrival) || 'lunch';
  const ids = mahjong ? ROOM_MAJIANG : ROOM_IDS;
  const occ = (await db.collection('bookings').where({ date, slot }).limit(1000).get()).data || [];
  const used = new Set();
  occ.forEach((b) => { if (overlapWithin(date, b.arrival || '', date, arrival)) used.add(String(b.room_id)); });
  for (const no of ids) {
    if (used.has(no)) continue;
    if ((ROOM_CAP[no] || 99) >= partySize) return no; // ids 已按容量升序
  }
  return '';
}
function tsOf(v) {
  if (!v) return 0;
  if (v.getTime) return v.getTime();
  if (v.$date) return new Date(v.$date).getTime();
  return new Date(v).getTime();
}

/* 用户文本安全检测（2026-11-29 上架合规）：顾客/店员填写的称呼、备注会展示给他人，写库前过内容安全。
 * 容错：接口未开通 / 调用异常 / 版本不兼容时只记日志并放行，绝不因检测故障阻断预订与下单；
 * 仅当接口明确判定 risky 时才拒绝写入。 */
async function checkTextSafe(text, openid) {
  const s = String(text || '').trim();
  if (!s) return true;
  try {
    const r = await cloud.openapi.security.msgSecCheck({
      content: s.slice(0, 2500), version: 2, scene: 2, openid: openid || '',
    });
    if (!r || r.errCode) return true; // 接口不可用：放行，不阻断业务
    return !(r.result && r.result.suggest === 'risky');
  } catch (e) {
    console.warn('[msgSecCheck] 接口不可用，放行：', e.message);
    return true;
  }
}
function joinText(parts) {
  return (parts || []).map((v) => String(v == null ? '' : v).trim()).filter(Boolean).join('\n');
}

// 生成 6 位同桌邀请码（大写字母+数字，剔除易混字符 0/O/1/I）
function genInviteCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}
// 生成小程序码（扫码直接进 room 页并自动 join）；失败返回空串，不影响主流程
async function genWxacode(code) {
  try {
    const res = await cloud.openapi.wxacode.getUnlimited({ scene: code, page: 'pages/room/room', width: 280, checkPath: false });
    const buf = (res && (res.buffer || (res.result && res.result.buffer))) || null;
    if (!buf) return '';
    const cloudPath = 'invite/' + code + '_' + Date.now() + '.png';
    const up = await cloud.uploadFile({ cloudPath, fileContent: buf });
    return up.fileID || '';
  } catch (e) { console.warn('[genWxacode]', e.message); return ''; }
}

// 定时触发器入口：每日自动执行「清过期申请 / 发到店提醒 / 清零售罄限定」。
// 注意：定时触发时云函数上下文无 OPENID，无法走 staff 权限校验，故直接以云函数管理员身份执行。
async function runDailyCron() {
  let cancelled = 0;
  let sent = 0;
  let reset = 0;

  // 1. 清理超过 24h 的 pending 预订
  try {
    await ensureCol('reservations');
    const cutoff = Date.now() - 24 * 3600 * 1000;
    const list = (await db.collection('reservations').where({ status: 'pending' }).limit(1000).get()).data || [];
    for (const r of list) {
      if (tsOf(r.createdAt) && tsOf(r.createdAt) < cutoff) {
        try {
          await db.collection('reservations').doc(r._id).update({ data: { status: 'cancelled' } });
          cancelled++;
        } catch (e) { console.warn('[cron sweep]', e.message); }
      }
    }
  } catch (e) { console.warn('[cron sweep outer]', e.message); }

  // 2. 到店提醒（2026-11-29 上架合规停用）
  // 一次性订阅消息仅允许下发 1 条，「预订成功」通知已在 confirmReservation / rejectReservation 发送；
  // 原「提前 1 天 + 提前 2 小时」双发会让第二条必然失败且场景不符，故停用。
  // 如需恢复，请改用长期订阅或另配独立模板，并同步调整前端 requestSubscribeMessage 的授权次数。
  // sent 保持 0，定时任务其余两段（清过期申请 / 清零售罄标记）照常执行。

  // 3. 每日开门清零售罄/限定标记
  try {
    const list = (await db.collection('dishes').limit(1000).get()).data || [];
    const flagged = list.filter((d) => d.soldOut || d.limited);
    for (const d of flagged) {
      try {
        await db.collection('dishes').doc(d._id).update({ data: { soldOut: false, limited: false } });
        reset++;
      } catch (e) { console.warn('[cron reset]', e.message); }
    }
  } catch (e) { console.warn('[cron reset outer]', e.message); }

  return { data: { cron: true, cancelled, sent, reset } };
}

exports.main = async (event) => {
  const { action, ...p } = event || {};
  const wxContext = cloud.getWXContext();
  const openid = wxContext.OPENID || '';
  // 定时触发器入口（2026-11-12 安全修复）：腾讯云定时触发的 event 为
  // { Type:'Timer', TriggerName:'...', Time:'...' }，且无微信调用上下文（OPENID 为空）。
  // 小程序端 wx.cloud.callFunction 必带 OPENID，仅伪造 TriggerName 已无法触发管理员 cron。
  if (event && event.Type === 'Timer' && event.TriggerName && !openid) {
    return await runDailyCron();
  }
  // 诊断：若真定时任务被上面的条件挡掉，云函数日志可见，便于部署后核验（不打印身份值）
  if (event && event.Type === 'Timer') {
    console.warn('[cron] 定时触发入口被拒: TriggerName=', event.TriggerName, '| openidEmpty=', !openid);
  }

  // 当前用户角色：基于微信 OPENID 静默判定（OPENID 在云函数上下文自动可用，无需登录）
  const roleOf = async () => {
    if (!openid) return 'guest';
    try {
      const r = await db.collection('staff').where({ openid }).field({ role: true }).limit(1).get();
      return (r.data && r.data[0] && r.data[0].role) || 'guest';
    } catch (e) { return 'guest'; }
  };
  const isStaffOf = async () => {
    const r = await roleOf();
    return r === 'clerk' || r === 'manager';
  };

  // 订单可见性裁剪（2026-11-12 安全修复）：店员/老板看全部；
  // 顾客只返回「自己下的单」或「同桌邀请所属预订关联的单」，且排除已清台单。
  // 必须在云端裁剪，禁止前端过滤，避免任意 roomNo 枚举拉走他人订单/OPENID。
  const filterOrdersForGuest = async (raw) => {
    if (await isStaffOf()) return raw || [];
    let myResIds = [];
    try {
      const own = (await db.collection('reservations').where({ _openid: openid }).limit(100).get()).data || [];
      const joined = (await db.collection('reservations').where({ companions: openid }).limit(100).get()).data || [];
      myResIds = [...own, ...joined].map((r) => String(r._id));
    } catch (e) { console.warn('[orders guest reservations]', e.message); }
    return (raw || []).filter((o) => o.closed !== true && (
      o.openid === openid || (o.reservation_id && myResIds.includes(String(o.reservation_id)))
    ));
  };

  try {
    let rows;
    switch (action) {
      /* ===== 身份（静默，无登录框） ===== */
      case 'whoami': {
        const role = await roleOf();
        return { data: { openid, role } };
      }
      // 预热探针（2026-09-26 优化首屏冷启动卡顿）：app.onLaunch 调一次把云函数从 cold 拉成 warm，
      // 让进入主屏后的业务调用（whoami/myReservations 等）直接命中热实例，省 2~8s 冷启动延迟。
      case 'ping': {
        return { data: { ok: true, ts: Date.now() } };
      }
      case 'bindBoss': {
        if (!openid) return { error: '身份未就绪' };
        if (!BOSS_CODE || p.code !== BOSS_CODE) return { error: '解锁码错误' };
        const role = await roleOf();
        if (role === 'manager') return { data: { openid, role: 'manager', already: true } };
        // 2026-11-12 安全加固：店长只能注册一次。系统里已有 manager 时，任何解锁码都不能再提权，
        // 避免解锁码泄露后被第二个人自助绑定。老板换设备时 whoami 会按 OPENID 自动识别为店长，无需重新解锁。
        const existingMgr = (await db.collection('staff').where({ role: 'manager' }).limit(1).get()).data || [];
        if (existingMgr.length) return { error: '系统已绑定店长，请联系现有店长在店务中添加员工' };
        await db.collection('staff').add({ data: { openid, name: '店长', role: 'manager', created_at: db.serverDate() } });
        return { data: { openid, role: 'manager' } };
      }
      // 一次性老板身份采集通道：当前微信身份（openid）首次上报到 owner_boot 集合，
      // 由管理员（AI/店主）从云端读取后显式写入 staff(manager)，写完即删集合，不自动赋权。
      case 'ownerBoot': {
        if (!openid) return { error: '身份未就绪' };
        try { await db.createCollection('owner_boot'); } catch (e) { /* 已存在则忽略 */ }
        const ex = await db.collection('owner_boot').where({ openid }).limit(1).get();
        if (!ex.data || !ex.data.length) {
          await db.collection('owner_boot').add({ data: { openid, t: db.serverDate() } });
        }
        return { data: { ok: true } };
      }

      /* ===== 公开读（顾客点菜，客户端再按 available 过滤下架） ===== */
      case 'dishes':
        rows = normalize((await db.collection('dishes').orderBy('price', 'asc').limit(1000).get()).data);
        break;

      /* ===== 读（店员/老板） ===== */
      // 订单接口顾客端在用（pages/orders），不能直接拒绝，改为云端按身份裁剪
      case 'ordersByRoom':
        rows = normalize(await filterOrdersForGuest((await db.collection('orders').where({ room_no: p.roomNo }).orderBy('created_at', 'desc').limit(1000).get()).data));
        break;
      case 'ordersByRoomName':
        rows = normalize(await filterOrdersForGuest((await db.collection('orders').where({ room_name: p.roomName }).orderBy('created_at', 'desc').limit(1000).get()).data));
        break;
      case 'rooms':
        rows = normalize((await db.collection('rooms').limit(1000).get()).data);
        break;
      case 'bookings':
        // 仅店务日历 / 后厨配菜 / 商家端调用，文档含 guest_phone 明文，顾客一律拒绝
        if (!(await isStaffOf())) return { error: '无权限' };
        if (p.date) rows = normalize((await db.collection('bookings').where({ date: p.date }).limit(1000).get()).data);
        else if (p.month) {
          // 按月份查询整月 booking（供店务日历聚合每日已订包厢数）
          const ym = String(p.month);
          const first = ym + '-01';
          const lastDay = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
          const last = `${ym}-${lastDay < 10 ? '0' + lastDay : lastDay}`;
          rows = normalize((await db.collection('bookings').where({ date: _.gte(first).and(_.lte(last)) }).limit(1000).get()).data);
        }
        else rows = normalize((await db.collection('bookings').limit(1000).get()).data);
        break;
      case 'bookingCountsByMonth': {
        // 返回当月每一天已排包厢数量（按 bookings 集合 date 字段统计），供店务日历显示小角标
        const ym = String(p.yearMonth || '');
        if (!/^\d{4}-\d{2}$/.test(ym)) return { error: 'yearMonth 格式需为 YYYY-MM' };
        const first = ym + '-01';
        const lastDay = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
        const last = `${ym}-${lastDay < 10 ? '0' + lastDay : lastDay}`;
        const all = (await db.collection('bookings').where({ date: _.gte(first).and(_.lte(last)) }).limit(1000).get()).data || [];
        const counts = {};
        all.forEach((b) => { if (b.date) counts[b.date] = (counts[b.date] || 0) + 1; });
        return { data: counts };
      }

      /* ===== 读（店员/老板：订单列表） ===== */
      case 'merchantOrders': {
        if (!(await isStaffOf())) return { error: '无权限' };
        rows = normalize((await db.collection('orders').orderBy('created_at', 'desc').limit(1000).get()).data);
        break;
      }

      /* ===== 读（老板专属） ===== */
      case 'dishesAdmin': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        rows = normalize((await db.collection('dishes').orderBy('price', 'asc').limit(1000).get()).data);
        break;
      }
      case 'paymentQrcodes': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        rows = normalize((await db.collection('payment_qrcodes').limit(1000).get()).data);
        break;
      }
      case 'staff': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        rows = normalize((await db.collection('staff').where({ openid: p.openid }).limit(1).get()).data);
        break;
      }
      case 'staffRequests': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        rows = normalize((await db.collection('staff_requests').where({ status: p.status || 'pending' }).limit(1000).get()).data);
        break;
      }

      /* ===== 写（店员/老板：标记支付，记录支付方式 结论 #7） ===== */
      case 'settleOrder': {
        if (!(await isStaffOf())) return { error: '无权限' };
        const o = (await db.collection('orders').doc(p.id).get()).data;
        if (!o) return { error: '订单不存在' };
        const pend = await pendingPriceItems(o.items);
        if (pend.length) return { error: '还有 ' + pend.length + ' 道时价菜未定价，请先由店员定价再结账' };
        const pm = (p.paymentMethod === 'scan' || p.paymentMethod === 'credit') ? p.paymentMethod : 'cash';
        await db.collection('orders').doc(p.id).update({ data: { status: 'paid', paymentMethod: pm, paid_at: db.serverDate() } });
        return { data: { ok: true, paymentMethod: pm } };
      }

      /* ===== 写（店员/老板：结账清台，一步完成支付+关单归档+生成电子收据 结论 #E/#6） ===== */
      case 'clearOrder': {
        if (!(await isStaffOf())) return { error: '无权限' };
        await ensureCol('receipts');
        const order = (await db.collection('orders').doc(p.id).get()).data;
        if (!order) return { error: '订单不存在' };
        // 结账时若传入支付方式则覆盖（前端「结账」按钮选现金/扫码/记账后一步到位），解决两步法口径分裂
        const pm = (p.paymentMethod === 'scan' || p.paymentMethod === 'credit') ? p.paymentMethod : (order.paymentMethod || 'cash');
        // 收据明细：以订单实际下单菜品为准（含规格/单价/小计）
        const items = order.items || [];
        // 时价菜：还有未由店员定价的项就不许结账（防漏收）。
        // 已定价但被前端伪造过单价的项无法进入这里，pendingPriceItems 会按菜品库复核。
        const pend = await pendingPriceItems(items);
        if (pend.length) return { error: '还有 ' + pend.length + ' 道时价菜未定价，请先由店员定价再结账' };
        let total = 0;
        const lines = items.map((it) => {
          // 未定价项云端一律按 0 计，忽略前端传值（坑 2 最小加固）
          const unit = (it.pricePending === true) ? 0 : ((it.unitPrice != null) ? Number(it.unitPrice) : 0);
          const qty = Number(it.qty) || 1;
          total += unit * qty;
          return { name: it.name, qty, unitPrice: unit, sel: it.selText || '', subtotal: unit * qty };
        });
        // 客人手机后 4 位（best-effort：按包厢+当日关联 booking 的 guest_phone）
        let phoneLast4 = '';
        try {
          const odate = bjYMD(order.created_at);
          const bks = (await db.collection('bookings').where({ room_id: String(order.room_no), date: odate }).limit(5).get()).data || [];
          const ph = (bks[0] && bks[0].guest_phone) || '';
          if (/^\d{11}$/.test(ph)) phoneLast4 = ph.slice(7);
        } catch (e) { console.warn('[receipt] phone', e.message); }
        const now = new Date();
        const receipt = {
          no: 'R' + now.getTime(),
          order_id: order._id,
          room_no: order.room_no, room_name: order.room_name || '',
          date: bjYMD(order.created_at),
          time: bjHMS(now),
          phoneLast4,
          items: lines, total,
          paymentMethod: pm,
          paid: true,
          invoiced: false,
          note: order.note || '',
          created_at: db.serverDate(),
        };
        await db.collection('receipts').add({ data: receipt });
        await db.collection('orders').doc(p.id).update({
          data: { status: 'paid', paymentMethod: pm, closed: true, closed_at: db.serverDate(), receipt_no: receipt.no },
        });
        // 结账清台：连锁把「该餐段」的排席(booking)标记 closed（留底不删），使清台后该餐段预点菜在顾客端收起（结论：清台即关）
        try {
          const bj = bjDate(order.created_at); // 转北京时间，与 booking 的 date/slot 口径一致
          const odate = bj.toISOString().slice(0, 10);
          const slot = bj.getUTCHours() < 14 ? 'lunch' : 'dinner';
          await db.collection('bookings').where({ room_id: String(order.room_no), date: odate, slot }).update({
            data: { closed: true, closed_at: db.serverDate() },
          });
        } catch (e) { console.warn('[clearOrder booking]', e.message); }
        return { data: { ok: true, receiptNo: receipt.no } };
      }

      /* ===== 写（店员/老板：时价菜定价 / 追加时价项，云端重算整单 total） ===== */
      case 'setOrderItemPrice': {
        if (!(await isStaffOf())) return { error: '无权限' };
        const oid = String(p.id || '');
        if (!oid) return { error: '缺少订单号' };
        const order = (await db.collection('orders').doc(oid).get()).data;
        if (!order) return { error: '订单不存在' };
        if (order.closed === true || order.status === 'paid') return { error: '订单已结清，不能再改价' };
        const unit = Number(p.unitPrice);
        if (!isFinite(unit) || unit <= 0) return { error: '请填写大于 0 的单价' };
        const items = (Array.isArray(order.items) ? order.items : []).slice();
        const isAdd = p.mode === 'add';
        if (isAdd) {
          const name = String(p.name || '').trim().slice(0, 40);
          if (!name) return { error: '请填写菜名' };
          const qty = Math.max(1, Math.round(Number(p.qty) || 1));
          items.push({
            name, unitPrice: unit, qty, sel: {}, selText: '',
            pricing: 'market', pricePending: false, priced: true, pricedAt: Date.now(),
          });
        } else {
          const idx = Number(p.itemIndex);
          if (!Number.isInteger(idx) || idx < 0 || idx >= items.length) return { error: '菜品序号无效' };
          items[idx] = { ...items[idx], unitPrice: unit, pricePending: false, priced: true, pricedAt: Date.now() };
        }
        // 单价 × 份数重算整单，保证顾客端金额 / 报表 / 收据口径一致
        const total = items.reduce((s, i) => s + (Number(i.unitPrice) || 0) * (Number(i.qty) || 1), 0);
        await db.collection('orders').doc(oid).update({ data: { items, total, updated_at: db.serverDate() } });
        return { data: { ok: true, total } };
      }

      /* ===== 写（老板专属：菜品改价/改内容、收款码、员工审批） ===== */
      case 'saveDish': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        const d = p.payload || {};
        const avail = d.available !== false;
        const data = {
          name: d.name, category: d.category, price: Number(d.price),
          image: d.image || '', description: d.description || '',
          specs: d.specs || [], available: avail,
          soldOut: !!d.soldOut, limited: !!d.limited,
          // 时价菜标记：老板在「编辑菜品」里开「按实价结算」。
          // 无条件写入（与 portions 同规则），所以所有调用 saveDish 的前端都必须带上原 pricing
          pricing: d.pricing === 'market' ? 'market' : 'fixed',
          portions: d.portions || {}, // 每份用量字典 {材料: 数值}，供食材采购清单反算（结论 #D）
          // 2026-12-21：标签补写。与 portions/pricing 同规则——无条件写入，
          // 所有调用 saveDish 的前端都必须带上原 tags/tagAttrs，否则会被清空。
          tags: Array.isArray(d.tags) ? d.tags : [],
          tagAttrs: (d.tagAttrs && typeof d.tagAttrs === 'object' && !Array.isArray(d.tagAttrs)) ? d.tagAttrs : {},
        };
        if (p.id === '__new__') {
          const _id = (await db.collection('dishes').add({ data: { ...data, created_at: db.serverDate() } }))._id;
          rows = [{ _id }];
        } else {
          await db.collection('dishes').doc(p.id).update({ data });
          rows = [{ _id: p.id }];
        }
        break;
      }
      /* ===== 标签库（2026-12-21）：轻量管理 + AI 建议应用 =====
       * 标签库只存「定义」（名称/可选值/启停），菜品上用 tagAttrs 存「选中的值」。
       * 老的 tags 字符串数组保留不动，老徽章/搜索/backfillTags 全部继续工作。
       */
      case 'tagLibraryList': {
        await ensureCol('tagLibrary');
        // 首次使用自动预置常用标签（老板可在后台任意改名/改值/停用/删除）：
        // 用固定 _id 哨兵标记「已初始化」，删光标签也不会再次冒出；哨兵不返回给前端。
        const all = (await db.collection('tagLibrary').orderBy('order', 'asc').limit(200).get()).data || [];
        const seeded = all.some((x) => x && x._id === 'tag_seed_done');
        const visible = all.filter((x) => x && x._id !== 'tag_seed_done');
        if (!seeded) {
          try {
            await db.collection('tagLibrary').add({ data: { _id: 'tag_seed_done', name: '__seed__', options: [], order: -1, enabled: false, updated_at: db.serverDate(), created_at: db.serverDate() } });
          } catch (e) { /* 已存在则忽略 */ }
          if (!visible.length) {
            const presets = [
              { _id: 'seed_spicy',  name: '辣度', options: ['1', '2', '3'], order: 1 },
              { _id: 'seed_temp',   name: '冷热', options: ['热', '温', '凉'], order: 2 },
              { _id: 'seed_flavor', name: '风味', options: ['清淡', '鲜香', '酱香', '酸甜'], order: 3 },
              { _id: 'seed_salty',  name: '咸淡', options: ['清淡', '适中', '偏咸'], order: 4 },
            ];
            for (const t of presets) {
              try {
                await db.collection('tagLibrary').add({ data: { ...t, enabled: true, updated_at: db.serverDate(), created_at: db.serverDate() } });
              } catch (e) { /* 已存在则忽略 */ }
            }
            rows = normalize(presets.map((t) => ({ ...t, enabled: true })));
            break;
          }
        }
        rows = normalize(visible);
        break;
      }
      case 'tagLibrarySave': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        await ensureCol('tagLibrary');
        const t = p.tag || {};
        const name = String(t.name || '').trim().slice(0, 12);
        if (!name) return { error: '请填写标签名' };
        const options = (Array.isArray(t.options) ? t.options : [])
          .map((x) => String(x == null ? '' : x).trim().slice(0, 16)).filter(Boolean).slice(0, 12);
        const doc = {
          name, options,
          order: Number(t.order) || 0,
          enabled: t.enabled !== false,
          updated_at: db.serverDate(),
        };
        if (p.id && p.id !== '__new__') {
          await db.collection('tagLibrary').doc(p.id).update({ data: doc });
          rows = [{ _id: p.id }];
        } else {
          const _id = (await db.collection('tagLibrary').add({ data: { ...doc, created_at: db.serverDate() } }))._id;
          rows = [{ _id }];
        }
        break;
      }
      case 'tagLibraryToggle': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        await ensureCol('tagLibrary');
        const one = await db.collection('tagLibrary').doc(p.id).get();
        if (!one.data) return { error: '标签不存在' };
        const enabled = !one.data.enabled;
        await db.collection('tagLibrary').doc(p.id).update({ data: { enabled } });
        return { data: { enabled } };
      }
      // AI 建议应用：只局部写 tagAttrs，绝不碰 tags / price / portions / 订单数据
      case 'aiApplyTags': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        const items = Array.isArray(p.items) ? p.items : [];
        let applied = 0;
        for (const it of items) {
          const id = String(it.id || '').slice(0, 64);
          const attrs = (it.tagAttrs && typeof it.tagAttrs === 'object' && !Array.isArray(it.tagAttrs)) ? it.tagAttrs : {};
          if (!id || !Object.keys(attrs).length) continue;
          await db.collection('dishes').doc(id).update({ data: { tagAttrs: attrs, updated_at: db.serverDate() } });
          applied++;
        }
        return { data: { applied } };
      }

      case 'deleteDish': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        await db.collection('dishes').doc(p.id).remove();
        return { data: { ok: true } };
      }
      /* 今日时价：老板一屏批量改价（2026-11-17）。
         只写 price + pricing + 时间戳，绝不碰 portions / specs / tags / soldOut / limited / image，
         避开历史上「保存一次顺手清空每份用料」的坑。
         顺带把未打标的 0 元海鲜补上 pricing:'market'，让它们稳定留在「今日时价」列表里。 */
      case 'batchSetPrices': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        const list = Array.isArray(p.prices) ? p.prices : [];
        if (!list.length) return { error: '没有需要更新的价格' };
        if (list.length > 100) return { error: '一次最多更新 100 道' };
        let updated = 0;
        for (const it of list) {
          const id = String((it && it.id) || '');
          if (!id) continue;
          const v = Number(it.price);
          if (!isFinite(v) || v < 0) continue;
          await db.collection('dishes').doc(id).update({
            data: { price: v, pricing: 'market', price_updated_at: db.serverDate() },
          });
          updated++;
        }
        return { data: { ok: true, updated } };
      }
      case 'saveQr': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        await db.collection('payment_qrcodes').doc('qr_' + p.ch).set({
          data: { channel: p.ch, image_url: p.url, updated_at: db.serverDate() },
        });
        return { data: { ok: true } };
      }
      /* ===== 包厢内容（老板专属）：环境照 + 富文本介绍 ===== */
      case 'roomGet': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        const list = (await db.collection('rooms').where({ room_no: p.roomNo }).limit(1).get()).data;
        rows = normalize(list);
        break;
      }
      case 'saveRoom': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        // 仅收 cloud:// 文件ID，杜绝把临时 https 链写库（临时链会过期导致图片失效）
        const envPhotos = Array.isArray(p.envPhotos)
          ? p.envPhotos.filter((x) => x && x.indexOf('cloud://') === 0)
          : [];
        const intro = typeof p.intro === 'string' ? p.intro : '';
        const cover = envPhotos[0] || '';
        const existing = (await db.collection('rooms').where({ room_no: p.roomNo }).limit(1).get()).data;
        if (existing && existing.length) {
          await db.collection('rooms').doc(existing[0]._id).update({
            data: { env_photos: envPhotos, intro, cover, updated_at: db.serverDate() },
          });
        } else {
          await db.collection('rooms').add({
            data: { room_no: p.roomNo, env_photos: envPhotos, restaurant_photos: [], intro, cover, created_at: db.serverDate() },
          });
        }
        return { data: { ok: true } };
      }
      case 'saveBooking': {
        if (!(await isStaffOf())) return { error: '无权限' };
        const b = p.booking || {};
        if (!(await checkTextSafe(joinText([b.guest_name, b.note]), openid))) {
          return { error: '填写内容含不适当文字，请修改后再保存' };
        }
        const data = {
          room_id: b.room_id, date: b.date, slot: b.slot, type: b.type,
          dishes: b.dishes, guest_name: b.guest_name, guest_phone: b.guest_phone, note: b.note,
          partySize: Number(b.partySize) || 0,
        };
        if (p.id) {
          await db.collection('bookings').doc(p.id).update({ data });
        } else {
          const _id = (await db.collection('bookings').add({ data }))._id;
          rows = [{ _id }];
        }
        break;
      }
      case 'deleteBooking': {
        if (!(await isStaffOf())) return { error: '无权限' };
        const b = (await db.collection('bookings').doc(p.id).get()).data;
        await db.collection('bookings').doc(p.id).remove();
        // 联动取消关联的预订（与 cancelReservation 行为一致：标记作废 + 清空预点菜），
        // 否则「已确认预订·改预点」区块（来自 reservations）会残留这条记录。
        if (b && b.reservationRef) {
          try {
            const r = (await db.collection('reservations').doc(b.reservationRef).get()).data;
            if (r && r.status !== 'cancelled') {
              await db.collection('reservations').doc(b.reservationRef).update({
                data: { status: 'cancelled', dishes: [] },
              });
            }
          } catch (e) { console.warn('[deleteBooking] sync reservation', e.message); }
        }
        return { data: { ok: true } };
      }
      // 店员/老板：在排席详情弹窗直接追加菜品（同步回写关联 reservation，保证顾客端一致）
      case 'appendBookingDishes': {
        if (!(await isStaffOf())) return { error: '无权限' };
        const b = (await db.collection('bookings').doc(p.id).get()).data;
        if (!b) return { error: '排席不存在' };
        const additions = Array.isArray(p.dishes) ? p.dishes : [];
        if (!additions.length) return { error: '未选择菜品' };
        const merged = mergeDishes(b.dishes, additions);
        // 订单备注（点菜时填写）随追加一并保存
        const upd = { dishes: merged };
        if (typeof p.orderNote === 'string') upd.orderNote = p.orderNote;
        await db.collection('bookings').doc(p.id).update({ data: upd });
        if (b.reservationRef) {
          try {
            const r = (await db.collection('reservations').doc(b.reservationRef).get()).data;
            if (r) {
              const resMerged = mergeDishes(r.dishes, additions);
              const rupd = { dishes: resMerged };
              if (typeof p.orderNote === 'string') rupd.orderNote = p.orderNote;
              await db.collection('reservations').doc(b.reservationRef).update({ data: rupd });
            }
          } catch (e) { console.warn('[appendBookingDishes] sync reservation', e.message); }
        }
        return { data: { ok: true, count: additions.length } };
      }
      case 'approveStaff': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        await db.collection('staff').add({ data: { openid: p.openid, name: p.name, role: p.role, invited_by: openid } });
        await db.collection('staff_requests').where({ openid: p.openid }).update({ data: { status: 'approved' } });
        return { data: { ok: true } };
      }
      case 'removeStaff': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        await db.collection('staff').where({ openid: p.openid }).remove();
        return { data: { ok: true } };
      }
      case 'requestStaff':
        await db.collection('staff_requests').add({ data: { openid, name: p.name, status: 'pending' } });
        return { data: { ok: true } };

      /* ===== 预订系统：场次 sessions + 预订申请 reservations（申请制 / 隐藏库存） ===== */
      // 顾客：开放场次列表（仅 open；用 bookable 暴露可订/已满，绝不返回 capacity/reservedSeats）
      case 'listSessions': {
        await ensureCol('sessions'); await ensureCol('reservations');
        const list = (await db.collection('sessions').where({ status: 'open' }).orderBy('date', 'asc').orderBy('mealTime', 'asc').limit(1000).get()).data;
        rows = list.map((s) => {
          const remain = (s.capacity || 0) - (s.reservedSeats || 0);
          return {
            id: s._id, date: s.date, mealTime: s.mealTime, note: s.note || '',
            bookable: remain > 0, full: remain <= 0, menuCount: (s.menuSnapshot || []).length,
          };
        });
        break;
      }
      // 顾客：场次详情（菜单快照只读；bookable 不暴露余位）
      case 'sessionDetail': {
        await ensureCol('sessions');
        const s = (await db.collection('sessions').doc(p.id).get()).data;
        if (!s) return { error: '场次不存在' };
        const remain = (s.capacity || 0) - (s.reservedSeats || 0);
        rows = {
          id: s._id, date: s.date, mealTime: s.mealTime, note: s.note || '',
          bookable: remain > 0, full: remain <= 0, menu: s.menuSnapshot || [],
        };
        break;
      }
      // 顾客：提交订位申请（不再依赖场次，自带 date/expectedArrival；店务确认时自动排席）
      case 'submitReservation': {
        if (!openid) return { error: '身份未就绪' };
        await ensureCol('reservations');
        const ps = Number(p.partySize);
        if (!ps || ps < 1) return { error: '请填写有效人数' };
        if (!/^1[3-9]\d{9}$/.test(p.contactPhone || '')) return { error: '请填写正确的 11 位手机号' };
        if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date || '')) return { error: '请选择日期' };
        if (!(await checkTextSafe(joinText([p.guestName, p.note, p.orderNote]), openid))) {
          return { error: '填写内容含不适当文字，请修改后再提交' };
        }
        // 时间口径（结论 #G）：顾客填「预计到达时间」，推导 mealTime/slot，不再二选一午晚市
        const arrival = (p.expectedArrival && /^\d{1,2}:\d{2}$/.test(p.expectedArrival)) ? p.expectedArrival : '';
        const mealTime = p.mealTime === 'dinner' ? 'dinner' : (p.mealTime === 'lunch' ? 'lunch' : (slotOf(arrival) || 'lunch'));
        const slot = slotOf(arrival) || mealTime;
        // 自动预匹配建议包厢（结论 #H/#10）：顾客若未指定包厢，则按容量≥人数且当日该窗口空闲挑最小合适厢，
        // 作为「建议包厢」写入 roomNo，供店员审批时直接看到；若顾客已指定则尊重其选择。
        let suggestRoom = p.roomNo || '';
        const needMahjong = !!p.needMahjong;
        if (!suggestRoom) {
          try { suggestRoom = await pickFreeRoom(p.date, arrival, ps, needMahjong) || ''; } catch (e) { console.warn('[submit] suggest', e.message); }
        }
        const _id = (await db.collection('reservations').add({
          data: {
            _openid: openid, date: p.date, mealTime, slot, expectedArrival: arrival, roomNo: suggestRoom,
            partySize: ps, contactPhone: p.contactPhone, note: p.note || '',
            guestName: (p.guestName || '').toString().trim().slice(0, 20),
            needMahjong,
            subscribeOk: !!p.subscribeOk, // 顾客是否点「允许」订阅消息；确认通知只在允许时发送
            orderNote: p.orderNote || '',
            dishes: Array.isArray(p.dishes) ? p.dishes : [],
            companions: [], inviteCode: genInviteCode(),
            status: 'pending', source: 'self', createdAt: db.serverDate(),
          },
        }))._id;
        return { data: { id: _id, status: 'pending', suggestRoom } };
      }
      // 顾客：我的预订（自身）；自带 date/mealTime，roomId 由 reservationRef 关联 booking
      case 'myReservations': {
        if (!openid) return { error: '身份未就绪' };
        await ensureCol('reservations'); await ensureCol('bookings');
        const list = (await db.collection('reservations').where({ _openid: openid }).orderBy('createdAt', 'desc').limit(1000).get()).data;
        const ids = list.map((r) => r._id);
        const bks = ids.length ? (await db.collection('bookings').where({ reservationRef: _.in(ids) }).limit(1000).get()).data : [];
        const bkMap = {};
        bks.forEach((b) => { if (!bkMap[b.reservationRef]) bkMap[b.reservationRef] = b.room_id; });
        rows = list.map((r) => ({
          id: r._id, date: r.date, mealTime: r.mealTime, slot: r.slot || '', expectedArrival: r.expectedArrival || '', roomNo: r.roomNo || '',
          partySize: r.partySize, contactPhone: maskPhone(r.contactPhone), note: r.note || '',
          guestName: r.guestName || '',
          status: r.status, source: r.source, createdAt: r.createdAt,
          rejectReason: r.rejectReason || '', arrivedAt: r.arrivedAt || '',
          roomId: bkMap[r._id] || null,
          needMahjong: !!r.needMahjong,
          dishes: r.dishes || [],
          orderNote: r.orderNote || '',
          inviteCode: r.inviteCode || '',
          companionCount: (r.companions || []).length,
        }));
        break;
      }
      // 顾客：取消（仅 pending/confirmed，且距开席 > 4h；释放包厢排席 + 预点菜一并作废）
      case 'cancelReservation': {
        if (!openid) return { error: '身份未就绪' };
        await ensureCol('reservations'); await ensureCol('bookings');
        const r = (await db.collection('reservations').doc(p.id).get()).data;
        if (!r || r._openid !== openid) return { error: '无权限' };
        if (r.status !== 'pending' && r.status !== 'confirmed' && r.status !== 'pending_manual') return { error: '当前状态不可取消' };
        const serve = serveAtOf(r.date, r.mealTime, r.expectedArrival);
        if (serve && (serve.getTime() - Date.now()) < 4 * 3600 * 1000) return { error: '距开席不足 4 小时，无法自助取消' };
        // 结论 #6：取消时预点菜一并作废（释放包厢占用），避免脏数据
        await db.collection('reservations').doc(p.id).update({ data: { status: 'cancelled', dishes: [] } });
        // 同步释放关联的包厢排席（确认时自动生成的 booking）
        try {
          const linked = (await db.collection('bookings').where({ reservationRef: p.id }).limit(10).get()).data || [];
          for (const b of linked) { try { await db.collection('bookings').doc(b._id).remove(); } catch (e) {} }
        } catch (e) { console.warn('[cancel] booking', e.message); }
        return { data: { ok: true } };
      }

      // 顾客：保存/修改预点菜（仅待确认可改；与订位解耦，不影响包厢排席）
      case 'savePreorder': {
        if (!openid) return { error: '身份未就绪' };
        await ensureCol('reservations');
        const r = (await db.collection('reservations').doc(p.id).get()).data;
        if (!r || r._openid !== openid) return { error: '无权限' };
        if (r.status !== 'pending') return { error: '仅待确认时可预点或修改' };
        const dishes = Array.isArray(p.dishes) ? p.dishes : [];
        const upd = { dishes };
        if (typeof p.orderNote === 'string') upd.orderNote = p.orderNote;
        await db.collection('reservations').doc(p.id).update({ data: upd });
        return { data: { ok: true } };
      }
      // 店员/老板：代客改预点（整体覆盖，不受状态限制，走员工权限）
      case 'staffSavePreorder': {
        if (!(await isStaffOf())) return { error: '无权限' };
        await ensureCol('reservations');
        const r = (await db.collection('reservations').doc(p.id).get()).data;
        if (!r) return { error: '预订不存在' };
        const dishes = Array.isArray(p.dishes) ? p.dishes : [];
        const upd = { dishes };
        if (typeof p.orderNote === 'string') upd.orderNote = p.orderNote;
        await db.collection('reservations').doc(p.id).update({ data: upd });
        // 同步 booking 预点快照（若存在），保证后厨配菜单一致。
        // 后厨读的是 bookings.dishes；此处若不回写，店员代客改菜后后厨仍按旧菜单备菜。
        // 逻辑与 updateReservationDishes 的同步块保持一致。
        try {
          const bk = (await db.collection('bookings').where({ reservationRef: r._id }).limit(1).get()).data || [];
          if (bk.length) {
            const snap = dishes.map((d) => ({ dish_id: d.dish_id, name: d.name, image: d.image || '', qty: d.qty || 1, note: d.note || '', sel: d.sel || '' }));
            await db.collection('bookings').doc(bk[0]._id).update({ data: { dishes: snap } });
          }
        } catch (e) { console.warn('[staffSavePreorder] sync booking', e.message); }
        return { data: { ok: true } };
      }
      // 顾客：读取单条预订（含预点菜），供预点菜页回显
      case 'getReservation': {
        if (!openid) return { error: '身份未就绪' };
        await ensureCol('reservations');
        const r = (await db.collection('reservations').doc(p.id).get()).data;
        if (!r || r._openid !== openid) return { error: '无权限' };
        return { data: { id: r._id, date: r.date, mealTime: r.mealTime, slot: r.slot || '', expectedArrival: r.expectedArrival || '', partySize: r.partySize, contactPhone: maskPhone(r.contactPhone), note: r.note || '', guestName: r.guestName || '', orderNote: r.orderNote || '', status: r.status, rejectReason: r.rejectReason || '', dishes: r.dishes || [], inviteCode: r.inviteCode || '', companionCount: (r.companions || []).length } };
      }

      /* ===== 同桌邀请 / 包厢门禁（结论 #209） ===== */
      // 主订人获取本桌邀请码（无则生成）；附带生成小程序码（失败不影响主流程）
      case 'genInvite': {
        if (!openid) return { error: '身份未就绪' };
        await ensureCol('reservations');
        const r = (await db.collection('reservations').doc(p.id).get()).data;
        if (!r || r._openid !== openid) return { error: '无权限' };
        let code = r.inviteCode;
        if (!code) {
          code = genInviteCode();
          await db.collection('reservations').doc(p.id).update({ data: { inviteCode: code } });
        }
        let qrcode = '';
        try { qrcode = await genWxacode(code); } catch (e) { console.warn('[genInvite wxacode]', e.message); }
        return { data: { code, qrcode } };
      }
      // 主订人重置邀请码（旧码失效；已加入的同桌保留）
      case 'resetInvite': {
        if (!openid) return { error: '身份未就绪' };
        await ensureCol('reservations');
        const r = (await db.collection('reservations').doc(p.id).get()).data;
        if (!r || r._openid !== openid) return { error: '无权限' };
        const code = genInviteCode();
        await db.collection('reservations').doc(p.id).update({ data: { inviteCode: code } });
        return { data: { code } };
      }
      // 主订人移除某个同桌（按 OPENID；不传 target 则移除自己——即退桌）
      case 'removeCompanion': {
        if (!openid) return { error: '身份未就绪' };
        await ensureCol('reservations');
        const r = (await db.collection('reservations').doc(p.id).get()).data;
        if (!r || r._openid !== openid) return { error: '无权限' };
        const target = p.target || openid;
        const companions = (r.companions || []).filter((x) => x !== target);
        await db.collection('reservations').doc(p.id).update({ data: { companions } });
        return { data: { ok: true, companionCount: companions.length } };
      }
      // 同桌凭邀请码加入（绑定到这一个 reservation，加不进别的订单）
      case 'joinByInvite': {
        if (!openid) return { error: '身份未就绪' };
        await ensureCol('reservations');
        const code = String(p.code || '').toUpperCase();
        if (!/^[A-Z0-9]{6}$/.test(code)) return { error: '邀请码格式错误' };
        const list = (await db.collection('reservations').where({ inviteCode: code }).limit(1).get()).data || [];
        if (!list.length) return { error: '邀请码无效' };
        const r = list[0];
        if (r.status === 'cancelled' || r.status === 'rejected') return { error: '该预订已失效' };
        if (r._openid === openid) return { data: { already: true, id: r._id } };
        const companions = r.companions || [];
        if (!companions.includes(openid)) {
          if (companions.length >= 20) return { error: '同桌人数已达上限' };
          companions.push(openid);
          await db.collection('reservations').doc(r._id).update({ data: { companions } });
        }
        return { data: { ok: true, id: r._id, date: r.date, roomNo: r.roomNo } };
      }
      // 包厢门禁：判断当前 OPENID 是否为该 room 今日任一预订的关联人；
      // 解锁则返回该 room 今日所有预点菜(分餐段) 与现场单；否则返回 unlocked:false（前端不渲染私密数据）
      case 'roomAccess': {
        if (!openid) return { error: '身份未就绪' };
        await ensureCol('bookings'); await ensureCol('reservations'); await ensureCol('orders');
        const roomNo = String(p.roomNo || '');
        const roomName = p.roomName || '';
        const date = p.date || bjYMD(Date.now());
        if (!roomNo) return { data: { unlocked: false } };
        // 店员/老板：直接放行（店家需看全部包厢菜单/现场单）
        if (await isStaffOf()) {
          const bksAll = (await db.collection('bookings').where({ room_id: roomNo, date }).limit(1000).get()).data || [];
          let liveAll = [];
          try {
            const orders = (await db.collection('orders').where({ room_name: roomName, closed: _.neq(true) }).limit(1000).get()).data || [];
            liveAll = orders.filter((o) => bjYMD(o.created_at) === date);
          } catch (e) { console.warn('[roomAccess staff live]', e.message); }
          return { data: { unlocked: true, staff: true, bookDishes: bksAll.map((b) => ({ slot: b.slot || '', type: b.type || 'meal', date: b.date, dishes: b.dishes || [] })), liveOrders: liveAll } };
        }
        const bks = (await db.collection('bookings').where({ room_id: roomNo, date }).limit(1000).get()).data || [];
        const refs = [...new Set(bks.map((b) => b.reservationRef).filter(Boolean))];
        // 收集当前 OPENID 所属（owner/companion）的 reservation id 集合 → 只返回「本桌」私密数据
        const myResIds = [];
        if (refs.length) {
          const rs = (await db.collection('reservations').where({ _id: _.in(refs) }).limit(1000).get()).data || [];
          for (const r of rs) {
            if (r._openid === openid || (r.companions || []).includes(openid)) myResIds.push(r._id);
          }
        }
        if (!myResIds.length) return { data: { unlocked: false } };
        // 只返本桌且未清台的预点菜（清台后该餐段收起，数据留底不删）
        const bookDishes = bks
          .filter((b) => myResIds.includes(b.reservationRef) && b.closed !== true)
          .map((b) => ({ slot: b.slot || '', type: b.type || 'meal', date: b.date, dishes: b.dishes || [] }));
        let liveOrders = [];
        try {
          // 现场单：只返「本桌预订」或「自己下的单」且未清台的（精确到本桌，避免同厢其他餐段互串）
          const orders = (await db.collection('orders').where({ room_name: roomName }).limit(1000).get()).data || [];
          liveOrders = orders.filter((o) => o.closed !== true && (myResIds.includes(o.reservation_id) || o.openid === openid));
        } catch (e) { console.warn('[roomAccess liveOrders]', e.message); }
        return { data: { unlocked: true, bookDishes, liveOrders } };
      }

      /* ===== 以下为店员/老板 ===== */
      // 老板/店员：发布场次（快照当前在售菜品为当天菜单）
      case 'publishSession': {
        if (!(await isStaffOf())) return { error: '无权限' };
        await ensureCol('sessions');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date || '')) return { error: '日期格式错误' };
        const cap = Number(p.capacity);
        if (!cap || cap < 1) return { error: '请填写有效座位上限' };
        const mt = p.mealTime === 'dinner' ? 'dinner' : 'lunch';
        const dishes = (await db.collection('dishes').where({ available: _.neq(false) }).limit(1000).get()).data || [];
        const menuSnapshot = dishes.map((d) => ({ name: d.name, image: d.image || '', desc: d.description || '', category: d.category || '', price: d.price }));
        const _id = (await db.collection('sessions').add({
          data: {
            date: p.date, mealTime: mt, roomRef: p.roomRef || '', capacity: cap, reservedSeats: 0,
            status: 'open', note: p.note || '', menuSnapshot, serveAt: serveAtOf(p.date, mt), createdAt: db.serverDate(),
          },
        }))._id;
        return { data: { id: _id } };
      }
      // 老板/店员：全部预订（自带 date/mealTime，列表脱敏；明文仅老板可见）
      case 'listReservations': {
        if (!(await isStaffOf())) return { error: '无权限' };
        await ensureCol('reservations');
        const isMgr = (await roleOf()) === 'manager';
        const list = (await db.collection('reservations').orderBy('createdAt', 'desc').limit(1000).get()).data;
        rows = list.map((r) => ({
          id: r._id, date: r.date, mealTime: r.mealTime, slot: r.slot || '', expectedArrival: r.expectedArrival || '', roomNo: r.roomNo || '',
          partySize: r.partySize, contactPhone: maskPhone(r.contactPhone), phonePlain: isMgr ? (r.contactPhone || '') : '',
          guestName: r.guestName || '',
          note: r.note || '', status: r.status, source: r.source, createdAt: r.createdAt,
          needMahjong: !!r.needMahjong,
          rejectReason: r.rejectReason || '', dishes: r.dishes || [],
        }));
        break;
      }
      // 老板/店员：确认（翻转状态 + 自动在 bookings 生成一桌，打通订位与包厢排席）
      case 'confirmReservation': {
        if (!(await isStaffOf())) return { error: '无权限' };
        await ensureCol('reservations'); await ensureCol('bookings');
        const r = (await db.collection('reservations').doc(p.id).get()).data;
        if (!r) return { error: '预订不存在' };
        if (r.status !== 'pending') return { error: '仅待确认可确认' };
        const slot = r.slot || slotOf(r.expectedArrival) || (r.mealTime === 'dinner' ? 'dinner' : 'lunch');

        // 分配包厢（结论 #H/#8/#10）：
        // 1) 商家审核时可手动指定 roomId（覆盖），需校验该窗口空闲；
        // 2) 否则自动分配「最小合适包厢」（容量≥人数 且 当日窗口空闲）；
        // 3) 无合适厢 → 标记 pending_manual（待人工分配），不自动婉拒。
        let roomId = (p.roomId && String(p.roomId)) || r.roomNo || '';
        if (roomId) {
          const clash = (await db.collection('bookings').where({ date: r.date, slot, room_id: roomId }).limit(1).get()).data || [];
          if (clash.some((b) => overlapWithin(r.date, b.arrival || '', r.date, r.expectedArrival || ''))) roomId = '';
        }
        if (!roomId) {
          try { roomId = await pickFreeRoom(r.date, r.expectedArrival || '', r.partySize, !!r.needMahjong); } catch (e) { console.warn('[confirm] alloc', e.message); }
        }

        // 满厢：转人工分配（结论 #10），不翻转 confirmed
        if (!roomId) {
          await db.collection('reservations').doc(p.id).update({ data: { status: 'pending_manual', manualAt: db.serverDate() } });
          return { data: { ok: true, bookingId: '', roomId: '', needManualAssign: true } };
        }

        await db.collection('reservations').doc(p.id).update({ data: { status: 'confirmed', confirmedAt: db.serverDate(), roomNo: roomId } });

        let bookingId = '';
        {
          // 优先用顾客预点的 dishes；否则用当前在售菜品快照兜底（保持「订餐菜品」有内容）
          let dishSnapshot;
          if (Array.isArray(r.dishes) && r.dishes.length) {
            dishSnapshot = r.dishes.map((d) => ({ dish_id: d.dish_id, name: d.name, image: d.image || '', qty: d.qty || 1, note: d.note || '', sel: d.sel || '' }));
          } else {
            const dishes = (await db.collection('dishes').where({ available: _.neq(false) }).limit(1000).get()).data || [];
            dishSnapshot = dishes.map((d) => ({ dish_id: d._id, name: d.name, image: d.image || '', qty: 1, note: '', sel: '' }));
          }
          bookingId = (await db.collection('bookings').add({
            data: {
              room_id: roomId, date: r.date, slot, type: r.needMahjong ? 'game' : 'meal', arrival: r.expectedArrival || '',
              dishes: dishSnapshot, guest_name: (r.guestName || '').trim(), guest_phone: r.contactPhone || '', note: r.note || '',
              partySize: Number(r.partySize) || 0,
              reservationRef: r._id, source: 'reservation', created_at: db.serverDate(),
            },
          }))._id;
        }

        // 订阅消息通知顾客（2026-11-29 合规：一次性订阅只下发这 1 条「预订成功」推送）
        // 只在顾客点了「允许」时发送；老数据无此字段仍按原行为发送，避免存量预订漏通知。
        try {
          if (tplId && r.subscribeOk !== false) {
            await cloud.openapi.subscribeMessage.send({
              touser: r._openid,
              templateId: tplId,
              data: {
                date1: { value: String(r.date || '') },
                number2: { value: Number(r.partySize) || 0 },
                thing3: { value: '半山一席私宴' },
                thing4: { value: roomId ? roomId + '号包厢' : '待安排' },
              },
            });
          }
        } catch (e) { console.warn('[subscribe]', e.message); }

        return { data: { ok: true, bookingId, roomId, needManualAssign: false } };
      }
      // 老板/店员：婉拒（结论 #4：优先自动换厢重排；无可用厢才仅附文字原因婉拒）
      case 'rejectReservation': {
        if (!(await isStaffOf())) return { error: '无权限' };
        await ensureCol('reservations'); await ensureCol('bookings');
        const r = (await db.collection('reservations').doc(p.id).get()).data;
        if (!r) return { error: '预订不存在' };
        if (r.status !== 'pending' && r.status !== 'pending_manual') return { error: '仅待确认可婉拒' };
        const slot = r.slot || slotOf(r.expectedArrival) || (r.mealTime === 'dinner' ? 'dinner' : 'lunch');

        // 尝试自动挑一个当日该窗口空闲包厢直接重排
        let swapped = '';
        try { swapped = await pickFreeRoom(r.date, r.expectedArrival || '', r.partySize, !!r.needMahjong); } catch (e) { console.warn('[reject] swap', e.message); }
        if (swapped) {
          let dishSnapshot;
          if (Array.isArray(r.dishes) && r.dishes.length) {
            dishSnapshot = r.dishes.map((d) => ({ dish_id: d.dish_id, name: d.name, image: d.image || '', qty: d.qty || 1, note: d.note || '', sel: d.sel || '' }));
          } else {
            const dishes = (await db.collection('dishes').where({ available: _.neq(false) }).limit(1000).get()).data || [];
            dishSnapshot = dishes.map((d) => ({ dish_id: d._id, name: d.name, image: d.image || '', qty: 1, note: '', sel: '' }));
          }
          await db.collection('bookings').add({
            data: {
              room_id: swapped, date: r.date, slot, type: 'meal', arrival: r.expectedArrival || '',
              dishes: dishSnapshot, guest_name: (r.guestName || '').trim(), guest_phone: r.contactPhone || '', note: r.note || '',
              reservationRef: r._id, source: 'reservation', created_at: db.serverDate(),
            },
          });
          await db.collection('reservations').doc(p.id).update({ data: { status: 'confirmed', confirmedAt: db.serverDate(), roomNo: swapped, rejectReason: '' } });
          try {
            if (tplId && r.subscribeOk !== false) {
              await cloud.openapi.subscribeMessage.send({
                touser: r._openid,
                templateId: tplId,
                data: {
                  date1: { value: String(r.date || '') },
                  number2: { value: Number(r.partySize) || 0 },
                  thing3: { value: '半山一席私宴' },
                  thing4: { value: '已为您安排 ' + swapped + ' 号包厢' },
                },
              });
            }
          } catch (e) { console.warn('[subscribe]', e.message); }
          return { data: { ok: true, swapped: true, roomId: swapped } };
        }

        // 无可用厢：仅婉拒 + 记录原因（可选）
        await db.collection('reservations').doc(p.id).update({ data: { status: 'rejected', rejectReason: p.reason || '' } });
        return { data: { ok: true, swapped: false } };
      }
      // 店员/老板：代客改预点菜（结论 #5：顾客锁定后商家可改）
      case 'updateReservationDishes': {
        if (!(await isStaffOf())) return { error: '无权限' };
        await ensureCol('reservations');
        const r = (await db.collection('reservations').doc(p.id).get()).data;
        if (!r) return { error: '预订不存在' };
        if (r.status !== 'confirmed' && r.status !== 'arrived' && r.status !== 'pending_manual') {
          return { error: '仅已确认/到店/待分配的预订可改预点' };
        }
        const dishes = Array.isArray(p.dishes) ? p.dishes : [];
        await db.collection('reservations').doc(p.id).update({ data: { dishes } });
        // 同步 booking 预点快照（若存在），保证后厨配菜单一致
        try {
          const bk = (await db.collection('bookings').where({ reservationRef: r._id }).limit(1).get()).data || [];
          if (bk.length) {
            const snap = dishes.map((d) => ({ dish_id: d.dish_id, name: d.name, image: d.image || '', qty: d.qty || 1, note: d.note || '', sel: d.sel || '' }));
            await db.collection('bookings').doc(bk[0]._id).update({ data: { dishes: snap } });
          }
        } catch (e) { console.warn('[updateResDishes] sync booking', e.message); }
        return { data: { ok: true } };
      }
      // 店员/老板：全部场次（含已关），用于店务管理（发席/关场）
      case 'sessionsAdmin': {
        if (!(await isStaffOf())) return { error: '无权限' };
        await ensureCol('sessions');
        const list = (await db.collection('sessions').orderBy('date', 'asc').orderBy('mealTime', 'asc').limit(1000).get()).data;
        rows = normalize(list.map((s) => ({
          id: s._id, date: s.date, mealTime: s.mealTime,
          capacity: s.capacity || 0, reservedSeats: s.reservedSeats || 0,
          status: s.status, note: s.note || '',
        })));
        break;
      }
      // 老板：关场
      case 'closeSession': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        await ensureCol('sessions');
        await db.collection('sessions').doc(p.id).update({ data: { status: 'closed' } });
        return { data: { ok: true } };
      }
      // 老板：超时自动释放（pending > 24h 自动取消；供定时任务调用）
      case 'sweepPending': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        await ensureCol('reservations');
        const cutoff = Date.now() - 24 * 3600 * 1000;
        const list = (await db.collection('reservations').where({ status: 'pending' }).limit(1000).get()).data;
        let n = 0;
        for (const r of list) {
          if (tsOf(r.createdAt) && tsOf(r.createdAt) < cutoff) {
            try {
              await db.collection('reservations').doc(r._id).update({ data: { status: 'cancelled' } });
              n++;
            } catch (e) { console.warn('[sweep]', e.message); }
          }
        }
        return { data: { cancelled: n } };
      }

      /* ===== 到店自动标记（结论 #1） ===== */
      // 顾客进入「自己预订的包厢内页」时调用：只把 today + 该包厢 + 已到预计时间附近的 confirmed 预订标 arrived。
      // 关键修复：必须传 roomNo 且校验包厢与时间，避免「看任意厢/凌晨看厢」误标真实预订为到店。
      case 'markArrived': {
        if (!openid) return { error: '身份未就绪' };
        const roomNo = String(p.roomNo || '');
        if (!roomNo) return { data: { ok: false, count: 0, skipped: true } }; // 无包厢上下文（如我的/今日页）不误标
        await ensureCol('reservations');
        // 云函数容器为 UTC，统一用北京时间日期（bjYMD），00:00-08:00 不再错一天
        const today = bjYMD(Date.now());
        // 修复 2026-11-12：reservations 存的字段是 roomNo，旧查 room_id 恒为空 → 功能从未生效。
        // 改为只按 身份+日期+状态 查库，再在内存里兼容新旧两种房号字段过滤。
        const list = (await db.collection('reservations').where({ _openid: openid, date: today, status: 'confirmed' }).limit(50).get()).data || [];
        const now = Date.now();
        let n = 0;
        for (const r of list) {
          if (String(r.roomNo || r.room_id || '') !== roomNo) continue;
          // 2026-11-12 时间口径已全局统一（serveAtOf 显式 +08:00），此处直接复用，不再局部另算。
          const serve = serveAtOf(r.date, r.mealTime, r.expectedArrival).getTime();
          if (!Number.isFinite(serve)) continue;
          // 时间门槛：预计开席前 30 分钟 ~ 后 4 小时之间才算到店，避免凌晨/提前太久误标
          if (now < serve - 30 * 60 * 1000 || now > serve + 4 * 3600 * 1000) continue;
          await db.collection('reservations').doc(r._id).update({ data: { status: 'arrived', arrivedAt: db.serverDate() } });
          n++;
        }
        return { data: { ok: n > 0, count: n } };
      }

      /* ===== 到店提醒（2026-11-29 上架合规停用，保留 action 以免旧定时任务调用报错） ===== */
      case 'pushReminders': {
        // 一次性订阅只允许下发 1 条，成功通知已由 confirmReservation / rejectReservation 发送。
        // 保留此 case 返回 0：历史定时任务若仍指向本 action 不会报错、也不会重复推送。
        return { data: { sent: 0, disabled: true } };
      }

      /* ===== 每日开门清零售罄标记（结论 #18尾）：定时任务调用，重置 dishes.soldOut/limited ===== */
      case 'resetDailyFlags': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        const list = (await db.collection('dishes').limit(1000).get()).data || [];
        const flagged = list.filter((d) => d.soldOut || d.limited);
        let n = 0;
        for (const d of flagged) {
          try { await db.collection('dishes').doc(d._id).update({ data: { soldOut: false, limited: false } }); n++; } catch (e) {}
        }
        return { data: { reset: n } };
      }

      /* ===== 电子收据列表（结论 #E） ===== */
      case 'listReceipts': {
        if ((await roleOf()) !== 'manager') return { error: '无权限' };
        await ensureCol('receipts');
        const list = (await db.collection('receipts').orderBy('created_at', 'desc').limit(1000).get()).data || [];
        rows = list.map((rc) => ({
          id: rc._id, no: rc.no, room_no: rc.room_no, room_name: rc.room_name,
          date: rc.date, time: rc.time, phoneLast4: rc.phoneLast4 || '',
          total: rc.total, paymentMethod: rc.paymentMethod, paid: !!rc.paid,
          invoiced: !!rc.invoiced, itemCount: (rc.items || []).length,
          lines: (rc.items || []).map((it) => ({ name: it.name, qty: it.qty, unitPrice: it.unitPrice, sel: it.sel || '', subtotal: it.subtotal })),
          createdText: String(rc.created_at || '').slice(0, 16),
        }));
        break;
      }

      /* ===== 后厨配菜单：手工添加项 + 数量覆盖（按「日期 + 餐段」存一条） ===== */
      case 'getKitchenManual': {
        if (!(await isStaffOf())) return { error: '无权限' };
        await ensureCol('kitchenManual');
        const kmDate = p.date || '';
        const kmSlot = p.slot || 'all';
        const list = (await db.collection('kitchenManual').where({ date: kmDate, slot: kmSlot }).limit(1).get()).data || [];
        const doc = list[0] || {};
        return {
          data: {
            id: doc._id || '',
            date: kmDate,
            slot: kmSlot,
            extras: Array.isArray(doc.extras) ? doc.extras : [],
            qtyOverride: (doc.qtyOverride && typeof doc.qtyOverride === 'object' && !Array.isArray(doc.qtyOverride)) ? doc.qtyOverride : {},
          },
        };
      }
      case 'saveKitchenManual': {
        if (!(await isStaffOf())) return { error: '无权限' };
        await ensureCol('kitchenManual');
        const kmDate = p.date || '';
        const kmSlot = p.slot || 'all';
        if (!kmDate) return { error: '缺少日期' };
        // 手工项：清洗成 {name, qty, unit, note}，过滤空名；unit 可选（旧数据无 unit 视为'份'，前端渲染时回退）
        const extras = (Array.isArray(p.extras) ? p.extras : [])
          .map((x) => ({
            name: String((x && x.name) || '').trim(),
            qty: Math.round(Number(x && x.qty) * 100) / 100, // 支持小数（0.5 把葱花），保留 2 位
            unit: String((x && x.unit) || '').trim().slice(0, 8),
            note: String((x && x.note) || '').trim(),
          }))
          .filter((x) => x.name);
        // 数量覆盖：只保留合法非负数（覆盖的是「配菜单显示份数」，不动客人订单，避免影响账单）
        const ov = (p.qtyOverride && typeof p.qtyOverride === 'object' && !Array.isArray(p.qtyOverride)) ? p.qtyOverride : {};
        const qtyOverride = {};
        Object.keys(ov).forEach((k) => {
          const n = Number(ov[k]);
          if (k && !isNaN(n) && n >= 0) qtyOverride[k] = n;
        });
        const data = { date: kmDate, slot: kmSlot, extras, qtyOverride, updated_at: db.serverDate(), updated_by: openid };
        const list = (await db.collection('kitchenManual').where({ date: kmDate, slot: kmSlot }).limit(1).get()).data || [];
        if (list.length) {
          await db.collection('kitchenManual').doc(list[0]._id).update({ data });
          return { data: { ok: true, id: list[0]._id } };
        }
        const _id = (await db.collection('kitchenManual').add({ data: { ...data, created_at: db.serverDate() } }))._id;
        return { data: { ok: true, id: _id } };
      }

      default:
        return { error: '未知的 action: ' + action };
    }
    return { data: rows || [] };
  } catch (e) {
    console.error('[dataApi]', action, e.message);
    return { error: e.message || '未知错误' };
  }
};
