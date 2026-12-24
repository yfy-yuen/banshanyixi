// ⏱️ 临时：开门动画刷新间隔 = 1 分钟，方便调试/调整动画手感。
// TODO(上线前): 改回 30 * 60 * 1000（30 分钟），并提醒用户恢复。
const GATE_REFRESH_MS = 1 * 60 * 1000;

Page({
  data: {
    show: false,
    open: false,
  },
  onLoad() {
    // 距上次开过门不足刷新间隔 → 直达包厢列表（不播动画）；否则展示开门页
    const last = wx.getStorageSync('gateShownAt') || 0;
    const now = Date.now();
    if (last && now - last < GATE_REFRESH_MS) {
      wx.switchTab({ url: '/pages/rooms/rooms' });
    } else {
      this.setData({ show: true });
    }
  },
  // 推门入席：触发开门动画（慢开 + 金光涌出）→ 门开完切到包厢页（包厢页播进门强光）
  enter() {
    if (this.data.open) return;
    wx.setStorageSync('gateShownAt', Date.now());
    wx.setStorageSync('enterFlash', '1'); // 通知包厢页播放进门强光转场
    this.setData({ open: true });
    setTimeout(() => {
      wx.switchTab({ url: '/pages/rooms/rooms' });
    }, 3000); // 与门开动画时长(2.8s)匹配，门开后稍顿再切页
  },
});
