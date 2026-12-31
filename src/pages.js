// HTML 页面 —— 状态页（概念 VIP / 豪华 VIP / 网易云云贝）+ 扫码登录页
//
// 三类账号完全独立：
//   concept → KV userinfo / state         → 酷狗概念版 APP 扫码
//   std     → KV userinfo_std / state_std → 酷狗音乐 APP 扫码
//   netease → KV netease_users / netease_state → 网易云音乐 APP 扫码
//
// 页面零依赖：所有样式与交互都内联，浅色「纸感编辑」风格。

const STATUS_CLASS = {
  成功: 'ok',
  已领取: 'ok',
  已领取过: 'info',
  部分失败: 'warn',
  未达标: 'warn',
  跳过: 'warn',
  无资格: 'warn',
};

function statusPill(status) {
  const text = String(status ?? '').trim();
  if (!text) return '<span class="dash">—</span>';
  const cls = STATUS_CLASS[text] || 'bad';
  return `<span class="pill ${cls}">${escapeHtml(text)}</span>`;
}

function progressBar(value, max) {
  const v = Number(value) || 0;
  const m = Number(max) || 0;
  const pct = m > 0 ? Math.min(100, Math.round((v / m) * 100)) : 0;
  return `<span class="prog"><span class="track"><i style="width:${pct}%"></i></span><span class="prog-text">${v}/${m}</span></span>`;
}

function fmtNum(n) {
  const v = Number(n) || 0;
  return v.toLocaleString('en-US');
}

/* ─────────────── 状态页 ─────────────── */

export function statusPage({
  conceptState,
  stdState,
  conceptAccounts,
  stdAccounts,
  stdFallback = false,
  neteaseAccounts = [],
  neteaseState = null,
}) {
  const conceptRows = (conceptState?.results || [])
    .map(
      (r) => `<tr>
        <td class="mono">${escapeHtml(r.nickname)}</td>
        <td>${statusPill(r.status)}</td>
        <td class="mono">${escapeHtml(r.listen)}</td>
        <td class="mono">${escapeHtml(r.vipClaim)}</td>
        <td class="mono dim">${escapeHtml(r.vipExpiry)}</td>
      </tr>`
    )
    .join('');

  const stdRows = (stdState?.results || [])
    .map(
      (r) => `<tr>
        <td class="mono">${escapeHtml(r.nickname)}</td>
        <td>${statusPill(r.status)}</td>
        <td>${progressBar(r.done ?? 0, r.max ?? 5)}</td>
        <td class="mono-sm">${escapeHtml(r.orderNo || '—')}</td>
        <td class="mono-sm dim">${escapeHtml(r.error || '—')}</td>
      </tr>`
    )
    .join('');

  const conceptEmpty = conceptAccounts.length === 0;
  const stdEmpty = stdAccounts.length === 0;
  // 回退时这两个表格是同一批概念版账号，删除要落到 concept 池
  const stdKind = stdFallback ? 'concept' : 'std';

  const conceptAccountRows = conceptAccounts
    .map(
      (a) => `<tr data-id="${escapeHtml(a.id)}">
        <td class="mono">${escapeHtml(a.nickname)}</td>
        <td class="mono dim">${escapeHtml(a.vipExpiry || '—')}</td>
        <td>${statusPill(a.lastStatus)}</td>
        <td class="mono-sm dim">${a.addedAt ? escapeHtml(formatTime(a.addedAt)) : '—'}</td>
        <td class="ta-r">
          <button class="btn danger sm" data-del="${escapeHtml(a.id)}" data-kind="concept" data-name="${escapeHtml(a.nickname)}">删除</button>
        </td>
      </tr>`
    )
    .join('');

  const stdAccountRows = stdAccounts
    .map(
      (a) => `<tr data-id="${escapeHtml(a.id)}">
        <td class="mono">${escapeHtml(a.nickname)}</td>
        <td class="mono">${escapeHtml(a.svipProgress || '—')}</td>
        <td>${statusPill(a.lastStatus)}</td>
        <td class="mono-sm">${escapeHtml(a.svipOrder || '—')}</td>
        <td class="mono-sm dim">${a.addedAt ? escapeHtml(formatTime(a.addedAt)) : '—'}</td>
        <td class="ta-r">
          <button class="btn danger sm" data-del="${escapeHtml(a.id)}" data-kind="${stdKind}" data-name="${escapeHtml(a.nickname)}">删除</button>
        </td>
      </tr>`
    )
    .join('');

  const stdClaimed = stdState?.summary?.claimed ?? 0;
  const stdSuccess = stdState?.summary?.success ?? 0;
  const stdFail = stdState?.summary?.fail ?? 0;
  const stdTotal = stdState?.summary?.total ?? 0;

  const neteaseRows = (neteaseState?.results || [])
    .map((r) => {
      const warnings = Array.isArray(r.warnings) ? r.warnings.filter(Boolean).join('；') : '';
      const note = r.error || warnings;
      const adGainText = r.adGainText || '—';
      const adGainHtml =
        Number(r.adGainAmount) > 0
          ? `<span class="gain">+${fmtNum(r.adGainAmount)}</span> <span class="mono-sm dim">${escapeHtml(adGainText)}</span>`
          : `<span class="mono-sm dim">${escapeHtml(adGainText)}</span>`;
      const balanceText =
        r.balanceKnown && r.balance != null
          ? `${fmtNum(r.balance)}${Number(r.blockBalance) > 0 ? `<span class="unit">冻结 ${fmtNum(r.blockBalance)}</span>` : ''}`
          : '<span class="dash">—</span>';
      const exchangeText = [r.dayVipText, r.exchangeText].filter(Boolean).join('；') || '—';
      const exchangeHtml = r.exchanged
        ? `<span class="gain">${escapeHtml(exchangeText)}</span>`
        : `<span class="mono-sm dim">${escapeHtml(exchangeText)}</span>`;
      const vipSignText = r.vipSignText || '—';
      const vipSignHtml = r.vipSignedNow
        ? `<span class="gain">${escapeHtml(vipSignText)}</span>`
        : `<span class="mono-sm dim">${escapeHtml(vipSignText)}</span>`;
      const yunbeiTaskText = r.yunbeiTaskText || '—';
      const yunbeiTaskHtml =
        Number(r.yunbeiTaskClaimed) > 0
          ? `<span class="gain">${escapeHtml(yunbeiTaskText)}</span>`
          : `<span class="mono-sm dim">${escapeHtml(yunbeiTaskText)}</span>`;
      return `<tr>
        <td class="mono">${escapeHtml(r.nickname || '—')}</td>
        <td>${statusPill(r.status)}</td>
        <td class="mono-sm">${vipSignHtml}</td>
        <td class="mono-sm">${yunbeiTaskHtml}</td>
        <td class="mono-sm">${adGainHtml}</td>
        <td class="mono-sm">${exchangeHtml}</td>
        <td class="mono">${balanceText}</td>
        <td class="mono-sm dim">${note ? escapeHtml(note) : '<span class="dash">—</span>'}</td>
      </tr>`;
    })
    .join('');

  const neteaseEmpty = neteaseAccounts.length === 0;
  const neteaseAccountRows = neteaseAccounts
    .map(
      (a) => `<tr data-id="${escapeHtml(a.id)}">
        <td class="mono">${escapeHtml(a.nickname || '—')}</td>
        <td class="mono-sm dim">${a.addedAt ? escapeHtml(formatTime(a.addedAt)) : '—'}</td>
        <td class="ta-r">
          <button class="btn danger sm" data-del="${escapeHtml(a.id)}" data-kind="netease" data-name="${escapeHtml(a.nickname)}">删除</button>
        </td>
      </tr>`
    )
    .join('');
  const neteaseSuccess = neteaseState?.summary?.success ?? 0;
  const neteaseFail = neteaseState?.summary?.fail ?? 0;
  const neteaseTotal = neteaseState?.summary?.total ?? 0;
  const neteaseAdGainCount = neteaseState?.summary?.adGainCount ?? 0;
  const neteaseAdGainAmount = neteaseState?.summary?.adGainAmount ?? 0;
  const neteaseBalance = neteaseState?.summary?.balance ?? 0;
  const neteaseBalanceKnown = neteaseState?.summary?.balanceKnown ?? false;
  const neteaseExchanged = neteaseState?.summary?.exchangeDays ?? neteaseState?.summary?.exchanged ?? 0;
const neteaseVipSignedNow = neteaseState?.summary?.vipSignedNow ?? 0;
const neteaseVipGrowthDelta = neteaseState?.summary?.vipGrowthDelta ?? 0;
const neteaseYunbeiTaskClaimed = neteaseState?.summary?.yunbeiTaskClaimed ?? 0;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="theme-color" content="#f6f4ef" />
<title>KG AUTO · 自动领取控制台</title>
<style>
:root{
  --bg:#f6f3ed;
  --paper:#fffefb;
  --paper-2:#faf8f3;
  --line:#e7e1d6;
  --line-soft:#f0ebe2;
  --txt:#2a2723;
  --muted:#6c675f;
  --dim:#9a9388;
  --ink:#23201c;
  --accent:#c46743;
  --accent-soft:#fbeee8;
  --blue:#466a8c;
  --blue-soft:#eaf1f7;
  --purple:#7a659c;
  --purple-soft:#f1edf8;
  --green:#3c8565;
  --green-soft:#e9f4ee;
  --amber:#ad802c;
  --amber-soft:#faf3e3;
  --red:#be4e5b;
  --red-soft:#fbecef;
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
}
*{margin:0;padding:0;box-sizing:border-box}
html{scroll-behavior:smooth}
body{
  min-height:100vh;padding:32px 20px 48px;color:var(--txt);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;
  background:
    radial-gradient(760px 420px at 8% -10%,rgba(196,103,67,.09),transparent 62%),
    radial-gradient(720px 420px at 94% 0%,rgba(70,106,140,.09),transparent 62%),
    var(--bg);
}
.container{max-width:1080px;margin:0 auto}

/* ── 顶栏 ── */
.topbar{
  display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap;
  padding:20px 24px;margin-bottom:22px;
  background:var(--paper);border:1px solid var(--line);border-radius:20px;
  box-shadow:0 14px 40px -28px rgba(70,54,36,.28);
}
.brand{display:flex;align-items:center;gap:15px;min-width:0}
.logo{
  width:46px;height:46px;flex:none;display:grid;place-items:center;border-radius:14px;
  background:linear-gradient(145deg,#d17a56,#b55c3a);color:#fffaf5;
  box-shadow:0 8px 18px -10px rgba(181,92,58,.7);
}
.logo svg{width:24px;height:24px}
.brand h1{font-size:22px;line-height:1.05;letter-spacing:.08em;font-weight:800;color:var(--ink)}
.brand h1 span{color:var(--accent)}
.brand .sub{margin-top:6px;font-size:11.5px;letter-spacing:.02em;color:var(--muted);display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.brand .sub .dot{width:3px;height:3px;border-radius:50%;background:var(--dim)}
.top-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.live{
  display:inline-flex;align-items:center;gap:7px;font-size:11px;font-weight:600;
  color:var(--green);background:var(--green-soft);border:1px solid #d5e8dd;
  padding:7px 12px;border-radius:999px;
}
.live i{width:7px;height:7px;border-radius:50%;background:var(--green)}
.clock{font-family:var(--mono);font-size:11px;color:var(--dim)}

/* ── 数据总览 ── */
.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-bottom:22px}
@media (max-width:899px){.stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:520px){.stats{grid-template-columns:1fr}}
.stat{
  position:relative;overflow:hidden;padding:18px 20px 16px;
  background:var(--paper);border:1px solid var(--line);border-radius:18px;
  box-shadow:0 10px 30px -26px rgba(70,54,36,.3);
}
.stat::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--blue)}
.stat.cyan::before{background:var(--accent)}
.stat.purple::before{background:var(--blue)}
.stat.green::before{background:var(--green)}
.stat.amber::before{background:var(--purple)}
.stat .k{display:flex;align-items:center;gap:7px;font-size:11px;font-weight:600;letter-spacing:.03em;color:var(--muted)}
.stat .k svg{width:14px;height:14px;color:var(--dim)}
.stat .v{margin-top:12px;font-family:var(--mono);font-size:28px;font-weight:700;line-height:1;color:var(--ink);font-variant-numeric:tabular-nums}
.stat .v small{margin-left:6px;font-size:12px;font-weight:500;color:var(--muted);letter-spacing:0}
.stat .bar{height:3px;margin-top:14px;border-radius:99px;background:var(--line-soft);overflow:hidden}
.stat .bar i{display:block;height:100%;border-radius:99px;background:var(--blue)}
.stat.cyan .bar i{background:var(--accent)}
.stat.green .bar i{background:var(--green)}
.stat.amber .bar i{background:var(--purple)}

/* ── 面板 ── */
.panel{
  padding:22px 24px;margin-bottom:18px;
  background:var(--paper);border:1px solid var(--line);border-radius:20px;
  box-shadow:0 12px 36px -28px rgba(70,54,36,.28);
}
.panel-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:18px}
.panel-title{display:flex;align-items:center;gap:12px;min-width:0}
.icon{
  width:38px;height:38px;flex:none;display:grid;place-items:center;border-radius:12px;
  background:var(--accent-soft);color:var(--accent);
}
.icon.purple{background:var(--blue-soft);color:var(--blue)}
.icon.orange{background:var(--amber-soft);color:var(--amber)}
.icon.green{background:var(--purple-soft);color:var(--purple)}
.icon svg{width:19px;height:19px}
.panel h2{font-size:16px;font-weight:700;letter-spacing:.01em;color:var(--ink)}
.panel-meta{margin-top:4px;font-size:11.5px;color:var(--dim)}
.badge{
  flex:none;font-family:var(--mono);font-size:10px;font-weight:700;letter-spacing:.1em;
  padding:5px 10px;border-radius:999px;
}
.badge.cyan{background:var(--accent-soft);color:var(--accent)}
.badge.purple{background:var(--blue-soft);color:var(--blue)}
.badge.orange{background:var(--amber-soft);color:var(--amber)}
.badge.green{background:var(--purple-soft);color:var(--purple)}

.meta{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:15px}
.meta span{
  display:inline-flex;align-items:center;gap:6px;
  font-size:11.5px;color:var(--muted);
  background:var(--paper-2);border:1px solid var(--line-soft);
  padding:6px 11px;border-radius:9px;
}
.meta b{color:var(--ink);font-weight:600;font-variant-numeric:tabular-nums}
.meta b.gain{color:var(--green)}
.meta b.bad{color:var(--red)}
.meta b.info{color:var(--blue)}

/* ── 表格 ── */
.table-wrap{overflow-x:auto;border:1px solid var(--line-soft);border-radius:13px;-webkit-overflow-scrolling:touch}
table{width:100%;border-collapse:collapse;font-size:13px;min-width:600px}
thead th{
  font-size:11px;font-weight:600;letter-spacing:.03em;text-align:left;white-space:nowrap;
  color:var(--dim);padding:11px 14px;background:var(--paper-2);border-bottom:1px solid var(--line);
}
tbody td{padding:12px 14px;border-bottom:1px solid var(--line-soft);color:var(--muted);white-space:nowrap;vertical-align:middle}
tbody tr:last-child td{border-bottom:none}
tbody tr{transition:background .16s ease}
tbody tr:hover{background:var(--paper-2)}
td.ta-r{text-align:right}
td.mono{font-family:var(--mono);font-variant-numeric:tabular-nums;color:var(--ink);font-size:12.5px}
td.mono-sm{font-family:var(--mono);font-size:11.5px;color:var(--muted)}
td.dim{color:var(--dim)}
td.gain{color:var(--green)}
.gain{color:var(--green);font-weight:600}
.unit{margin-left:6px;font-family:var(--mono);font-size:10px;color:var(--dim)}
.dash{color:var(--dim)}

/* ── 状态 / 进度 ── */
.pill{
  display:inline-flex;align-items:center;gap:6px;
  font-size:11px;font-weight:600;padding:4px 10px;border-radius:999px;
}
.pill::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}
.pill.ok{color:var(--green);background:var(--green-soft)}
.pill.info{color:var(--blue);background:var(--blue-soft)}
.pill.warn{color:var(--amber);background:var(--amber-soft)}
.pill.bad{color:var(--red);background:var(--red-soft)}
.prog{display:inline-flex;align-items:center;gap:9px;font-family:var(--mono);font-size:11px;color:var(--muted)}
.prog .track{width:56px;height:5px;border-radius:99px;background:var(--line);overflow:hidden;flex:none}
.prog .track i{display:block;height:100%;border-radius:99px;background:var(--green)}
.prog-text{font-variant-numeric:tabular-nums;color:var(--ink)}

/* ── 子标题 ── */
.subhead{
  display:flex;align-items:center;gap:10px;margin:22px 0 12px;
  font-size:11px;font-weight:700;letter-spacing:.08em;color:var(--dim);
}
.subhead::after{content:"";flex:1;height:1px;background:var(--line)}

/* ── 按钮 ── */
.btn{
  appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:7px;
  padding:10px 17px;border:1px solid transparent;border-radius:11px;
  font-family:inherit;font-size:13px;font-weight:600;line-height:1;cursor:pointer;
  transition:transform .16s ease,background .16s ease,border-color .16s ease,box-shadow .16s ease;
  text-decoration:none;white-space:nowrap;
}
.btn:active{transform:translateY(1px)}
.btn.primary{background:var(--accent);color:#fffaf7;box-shadow:0 8px 18px -12px rgba(196,103,67,.8)}
.btn.primary:hover{background:#b55937;transform:translateY(-1px)}
.btn.orange{background:var(--ink);color:#fffaf3}
.btn.orange:hover{background:#3b3731;transform:translateY(-1px)}
.btn.ghost{background:var(--paper-2);border-color:var(--line);color:var(--muted)}
.btn.ghost:hover{background:#f2eee6;color:var(--ink);border-color:#d9d1c4}
.btn.danger{background:var(--red-soft);color:var(--red);border-color:#f2d7dc}
.btn.danger:hover{background:#f7dfe4}
.btn.purple{background:var(--purple);color:#fff}
.btn.purple:hover{background:#69558b;transform:translateY(-1px)}
.btn.sm{padding:6px 12px;font-size:12px;border-radius:8px}
.btn:disabled{opacity:.42;cursor:not-allowed;transform:none;box-shadow:none}

/* ── 空状态 / 提示 ── */
.empty{
  padding:22px;text-align:center;font-size:13px;color:var(--dim);
  border:1px dashed #ddd6c9;border-radius:12px;background:var(--paper-2);
}
.empty a{color:var(--accent);font-weight:600}
.hint{margin-top:13px;font-size:12px;line-height:1.7;color:var(--dim)}
.hint b{color:var(--muted);font-weight:600}
.notice{
  display:flex;align-items:flex-start;gap:10px;margin-bottom:18px;padding:14px 16px;
  background:var(--amber-soft);border:1px solid #efe0bf;border-radius:13px;
  color:#8b6620;font-size:13px;line-height:1.65;
}
.notice a{color:var(--accent);font-weight:600}
.notice .n-icon{flex:none;width:18px;height:18px;margin-top:1px}

/* ── 表单 / 操作 ── */
.form-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:10px}
.form-msg{font-size:11.5px;color:var(--muted)}
.actions{display:flex;gap:10px;flex-wrap:wrap}

/* ── 运行日志 ── */
.terminal{display:none;margin-top:16px;border-radius:13px;background:#24221e;overflow:hidden;box-shadow:inset 0 1px 0 rgba(255,255,255,.06)}
.terminal.show{display:block}
.term-bar{display:flex;align-items:center;gap:6px;padding:10px 14px;background:#2d2a25;border-bottom:1px solid #3b3731}
.term-bar i{width:9px;height:9px;border-radius:50%;background:#5b564e}
.term-bar i:nth-child(1){background:#d97067}
.term-bar i:nth-child(2){background:#d9ad63}
.term-bar i:nth-child(3){background:#6aa883}
.term-bar span{margin-left:auto;font-family:var(--mono);font-size:10px;letter-spacing:.12em;color:#8c857a}
#log{
  height:260px;overflow-y:auto;padding:13px 15px;
  font-family:var(--mono);font-size:12px;line-height:1.75;white-space:pre-wrap;color:#e6dfd2;
}
#log::-webkit-scrollbar{width:8px}
#log::-webkit-scrollbar-thumb{background:#534d44;border-radius:99px}

.footer{
  display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  margin-top:26px;padding-top:16px;border-top:1px solid var(--line);
  font-size:11px;letter-spacing:.04em;color:var(--dim);
}

@media (max-width:640px){
  body{padding:16px 12px 34px}
  .topbar{padding:16px;border-radius:17px}
  .brand h1{font-size:18px}
  .panel{padding:17px;border-radius:17px}
  .clock{display:none}
  table{min-width:540px;font-size:12px}
  thead th,tbody td{padding:9px 10px}
}
</style>
</head>
<body>
<div class="container">

  <header class="topbar">
    <div class="brand">
      <div class="logo" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 13v-2M8 16V8M12 19V5M16 16V8M20 13v-2"/>
        </svg>
      </div>
      <div>
        <h1>KG <span>AUTO</span></h1>
        <div class="sub">
          <span>自动领取控制台</span><span class="dot"></span>
          <span>概念 VIP / 豪华 VIP / 网易云云贝</span>
        </div>
      </div>
    </div>
    <div class="top-actions">
      <span class="live">运行中</span>
      <span class="clock" id="clock">--:--:-- CST</span>
      <a class="btn ghost" href="/login">扫码登录</a>
      <button class="btn ghost" id="refreshBtn">刷新状态</button>
    </div>
  </header>

  ${
    conceptEmpty && stdEmpty && neteaseEmpty
      ? `<div class="notice">
           <svg class="n-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>
           <span>尚未配置任何账号：酷狗请先 <a href="/login">扫码登录</a>（概念版 APP / 酷狗音乐 APP 各扫各的）；网易云可在下方「网易云音乐 · 云贝」面板点击「扫码登录」添加。</div>`
      : ''
  }

  <!-- ── 总览 ── -->
  <section class="stats">
    <div class="stat cyan">
      <div class="k">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6"/></svg>
        概念版账号
      </div>
      <div class="v">${conceptAccounts.length}<small>个</small></div>
      <div class="bar"><i style="width:${conceptEmpty ? 0 : 100}%"></i></div>
    </div>

    <div class="stat purple">
      <div class="k">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1L3.2 9.4l6.1-.9z"/></svg>
        酷狗音乐账号
      </div>
      <div class="v">${stdAccounts.length}<small>个${stdFallback ? ' · 回退' : ''}</small></div>
      <div class="bar"><i style="width:${stdEmpty ? 0 : 100}%"></i></div>
    </div>

    <div class="stat green">
      <div class="k">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18"/><path d="M9 15l2 2 4-4"/></svg>
        今日豪华 VIP
      </div>
      <div class="v">${stdClaimed}<small>已领取</small></div>
      <div class="bar"><i style="width:${stdClaimed > 0 ? 100 : 0}%"></i></div>
    </div>

    <div class="stat amber">
      <div class="k">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/></svg>
        网易云账号
      </div>
      <div class="v">${neteaseAccounts.length}<small>个 · 已兑 ${neteaseExchanged} 天</small></div>
      <div class="bar"><i style="width:${neteaseExchanged > 0 ? 100 : 0}%"></i></div>
    </div>
  </section>

  <!-- ── 豪华 VIP ── -->
  <section class="panel">
    <div class="panel-head">
      <div class="panel-title">
        <span class="icon purple">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8l4.2 3.2L12 5l4.8 6.2L21 8l-1.8 11H4.8z"/><path d="M7 19h10"/></svg>
        </span>
        <div>
          <h2>豪华 VIP</h2>
          <div class="panel-meta">每天 01:20 · 5 档任务自动兑换 1 天豪华 VIP</div>
        </div>
      </div>
      <span class="badge purple">SVIP</span>
    </div>

    ${
      stdState
        ? `<div class="meta">
             <span>日期 <b>${escapeHtml(stdState.date)}</b></span>
             <span>已领取 <b class="gain">${stdClaimed}</b></span>
             <span>已领过 <b class="info">${Math.max(0, stdSuccess - stdClaimed)}</b></span>
             <span>失败 <b class="bad">${stdFail}</b></span>
             <span>账号数 <b>${stdTotal}</b></span>
           </div>
           <div class="table-wrap">
             <table>
               <thead>
                 <tr><th>账号</th><th>状态</th><th>今日进度</th><th>订单号</th><th>说明</th></tr>
               </thead>
               <tbody>${stdRows}</tbody>
             </table>
           </div>
           ${stdState.source === 'concept' ? `<p class="hint">本次使用概念版账号池执行（未添加酷狗音乐专用账号时的自动回退）。</p>` : ''}`
        : `<div class="empty">暂无记录，等待首次定时执行或手动领取。</div>`
    }

    <div class="subhead">账号 · ${stdAccounts.length} 个${stdFallback ? '（回退概念版账号池）' : ''}</div>
    ${
      stdEmpty
        ? `<div class="empty">暂无专用账号，<a href="/login">用酷狗音乐 APP 扫码</a>添加；不添加时会自动复用概念版账号池。</div>`
        : `<div class="table-wrap">
             <table>
               <thead>
                 <tr><th>昵称</th><th>今日进度</th><th>上次状态</th><th>订单号</th><th>添加时间</th><th class="ta-r">操作</th></tr>
               </thead>
               <tbody>${stdAccountRows}</tbody>
             </table>
           </div>
           <p class="hint">${
             stdFallback
               ? '当前未添加酷狗音乐专用账号，上面这批即概念版账号（同一酷狗账号也能领豪华 VIP）。用酷狗音乐 APP 扫码后会自动切到独立账号池。'
               : '仅用于酷狗音乐豪华 VIP 自动领取；登录凭据仅保存在服务端 KV。'
           }</p>`
    }
  </section>

  <!-- ── 概念版 ── -->
  <section class="panel">
    <div class="panel-head">
      <div class="panel-title">
        <span class="icon orange">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M10 8.5l6 3.5-6 3.5z"/></svg>
        </span>
        <div>
          <h2>概念 VIP</h2>
          <div class="panel-meta">每天 01:10 · 听歌 1 天 + 广告 8 次</div>
        </div>
      </div>
      <span class="badge orange">CONCEPT</span>
    </div>

    ${
      conceptState
        ? `<div class="meta">
             <span>日期 <b>${escapeHtml(conceptState.date)}</b></span>
             <span>成功 <b class="gain">${conceptState.summary?.success ?? 0}</b></span>
             <span>失败 <b class="bad">${conceptState.summary?.fail ?? 0}</b></span>
             <span>账号数 <b>${conceptState.summary?.total ?? 0}</b></span>
           </div>
           <div class="table-wrap">
             <table>
               <thead>
                 <tr><th>账号</th><th>状态</th><th>听歌领取</th><th>广告领取</th><th>VIP 到期</th></tr>
               </thead>
               <tbody>${conceptRows}</tbody>
             </table>
           </div>`
        : `<div class="empty">暂无记录，等待首次定时执行或手动触发。</div>`
    }

    <div class="subhead">账号 · ${conceptAccounts.length} 个</div>
    ${
      conceptEmpty
        ? `<div class="empty">暂无账号，<a href="/login">用概念版 APP 扫码</a>添加。</div>`
        : `<div class="table-wrap">
             <table>
               <thead>
                 <tr><th>昵称</th><th>VIP 到期</th><th>上次状态</th><th>添加时间</th><th class="ta-r">操作</th></tr>
               </thead>
               <tbody>${conceptAccountRows}</tbody>
             </table>
           </div>
           <p class="hint">仅用于概念版签到（听歌 1 天 + 广告 8 次）。</p>`
    }
  </section>

  <!-- ── 网易云音乐 · 云贝 ── -->
  <section class="panel">
    <div class="panel-head">
      <div class="panel-title">
        <span class="icon green">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/></svg>
        </span>
        <div>
          <h2>网易云音乐 · 云贝</h2>
          <div class="panel-meta">每天 00:10 起 · 会员中心签到领成长值 + 免费续会员广告领奖 + 天卡进度 + 自动兑换 1 天 VIP</div>
        </div>
      </div>
      <span class="badge green">NETEASE</span>
    </div>

    ${
      neteaseState
        ? `<div class="meta">
             <span>日期 <b>${escapeHtml(neteaseState.date || '—')}</b></span>
             <span>成功 <b class="gain">${neteaseSuccess}</b></span>
             <span>失败 <b class="bad">${neteaseFail}</b></span>
             <span>账号数 <b>${neteaseTotal}</b></span>
             <span>会员签到 <b class="gain">${neteaseVipSignedNow}</b> 人 / +${fmtNum(neteaseVipGrowthDelta)} 成长值</span>
             <span>云贝任务奖励 <b class="gain">${neteaseYunbeiTaskClaimed}</b> 项</span>
             <span>广告领奖 <b>${neteaseAdGainCount}</b> 次 / +${fmtNum(neteaseAdGainAmount)}</span>
             <span>已兑 VIP <b>${neteaseExchanged}</b> 天</span>
             ${neteaseBalanceKnown ? `<span>云贝余额合计 <b>${fmtNum(neteaseBalance)}</b></span>` : ''}
           </div>
           <div class="table-wrap">
             <table>
               <thead>
                 <tr><th>账号</th><th>状态</th><th>会员签到</th><th>云贝任务</th><th>广告领奖</th><th>天卡 / 兑换</th><th>云贝余额</th><th>说明</th></tr>
               </thead>
               <tbody>${neteaseRows}</tbody>
             </table>
           </div>`
        : `<div class="empty">暂无记录，等待 00:10 后的首次定时执行，或在下方手动执行。</div>`
    }

    <div class="subhead">账号 · ${neteaseAccounts.length} 个</div>
    ${
      neteaseEmpty
        ? `<div class="empty">暂无网易云账号，点击下方「扫码登录」添加。</div>`
        : `<div class="table-wrap">
             <table>
               <thead>
                 <tr><th>昵称</th><th>添加时间</th><th class="ta-r">操作</th></tr>
               </thead>
               <tbody>${neteaseAccountRows}</tbody>
             </table>
           </div>
           <p class="hint">每日先做会员中心「黑胶乐签」并一键领取成长值（非会员自动跳过）；随后只兑换「免费续会员」（黑胶VIP天卡）：广告领奖攒云贝、天卡进度查询、余额达到天卡价时自动兑换 1 天 VIP，兑换完成后若还有后续阶段会继续查询并重复；「免费听歌」仅攒云贝不兑换，「黑胶SVIP升级天卡」（已下架）直接跳过，不再使用兑换中心一日卡。</p>`
    }

    <div class="subhead">添加账号 · 扫码登录</div>
    <div class="form-actions">
      <a class="btn primary" href="/login?type=netease">扫码登录（网易云音乐 APP）</a>
      <span class="form-msg">使用「网易云音乐 APP」扫描二维码登录；Cookie 仅保存在服务端 KV，不会回传到页面或写入日志。</span>
    </div>
  </section>

  <!-- ── 手动执行 ── -->
  <section class="panel">
    <div class="panel-head">
      <div class="panel-title">
        <span class="icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 10l3 2-3 2"/><path d="M12 14h5"/></svg>
        </span>
        <div>
          <h2>手动执行</h2>
          <div class="panel-meta">手动触发立即推进 3 个子请求 · 其余由每 10 分钟定时任务续跑</div>
        </div>
      </div>
      <span class="badge cyan">CONSOLE</span>
    </div>

    <div class="actions">
      <button class="btn primary" data-run="concept" ${conceptEmpty ? 'disabled' : ''}>立即签到（概念版）</button>
      <button class="btn orange" data-run="std" ${stdEmpty && conceptEmpty ? 'disabled' : ''}>立即领取（豪华 VIP）</button>
      <button class="btn purple" data-run="netease" ${neteaseEmpty ? 'disabled' : ''}>立即执行（网易云云贝）</button>
      <a class="btn ghost" href="/login">扫码登录 / 添加账号</a>
    </div>

    <div class="terminal" id="terminal">
      <div class="term-bar"><i></i><i></i><i></i><span>RUN LOG</span></div>
      <div id="log"></div>
    </div>
  </section>

  <p class="footer">
    <span>KG AUTO · CLOUDFLARE WORKERS</span>
    <span>仅供个人学习使用</span>
  </p>
</div>

<script>
var termEl = document.getElementById('terminal');
var logEl = document.getElementById('log');

function appendLog(text) {
  termEl.classList.add('show');
  logEl.textContent += text + '\\n';
  logEl.scrollTop = logEl.scrollHeight;
}

document.getElementById('refreshBtn').onclick = function () { location.reload(); };

function tickClock() {
  var el = document.getElementById('clock');
  if (!el) return;
  var d = new Date(Date.now() + 8 * 3600 * 1000);
  var p = function (n) { return String(n).padStart(2, '0'); };
  el.textContent = p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds()) + ' CST';
}
tickClock();
setInterval(tickClock, 1000);

document.querySelectorAll('[data-del]').forEach(function (btn) {
  btn.onclick = async function () {
    var id = this.dataset.del;
    var kind = this.dataset.kind || 'concept';
    var name = this.dataset.name || '该账号';
    var tip = kind === 'netease'
      ? '\\n删除后登录态立即从存储移除，需重新扫码登录。'
      : '\\n删除后 token 立即从存储移除，需重新扫码登录。';
    if (!confirm('确认删除账号「' + name + '」？' + tip)) return;
    this.disabled = true;
    this.textContent = '删除中...';
    try {
      var resp = await fetch(kind === 'netease' ? '/api/netease/account' : '/api/accounts?type=' + kind, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: id })
      });
      var data = await resp.json();
      if (!data.ok) throw new Error(data.error || '删除失败');
      location.reload();
    } catch (e) {
      this.disabled = false;
      this.textContent = '删除';
      alert('删除失败: ' + e.message);
    }
  };
});

document.querySelectorAll('[data-run]').forEach(function (btn) {
  btn.onclick = async function () {
    var type = this.dataset.run;
    var others = document.querySelectorAll('[data-run]');
    others.forEach(function (b) { b.disabled = true; });
    termEl.classList.add('show');
    logEl.textContent = '';
    appendLog(type === 'netease'
      ? '提交网易云云贝任务到队列（本次尽量把当前一步跑完，其余由每 5 分钟定时任务续跑）...'
      : type === 'std'
        ? '提交豪华 VIP 任务到队列（本次尽量把当前一步跑完，其余由每 5 分钟定时任务续跑）...'
        : '提交概念版签到到队列（本次尽量把当前一步跑完，其余由每 5 分钟定时任务续跑）...');
    try {
      var endpoint = type === 'netease' ? '/api/netease/checkin' : '/api/checkin?type=' + type;
      var resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      });
      if (!resp.ok) {
        var errData = await resp.json().catch(function () { return {}; });
        throw new Error(errData.error || ('HTTP ' + resp.status));
      }
      var reader = resp.body.getReader();
      var decoder = new TextDecoder();
      while (true) {
        var chunk = await reader.read();
        if (chunk.done) break;
        appendLog(decoder.decode(chunk.value, { stream: true }));
      }
      appendLog('--- 本次推进完成，3 秒后刷新状态（剩余步骤由每 5 分钟定时任务续跑）---');
      setTimeout(function () { location.reload(); }, 3000);
    } catch (e) {
      appendLog('请求失败: ' + e.message);
      others.forEach(function (b) { b.disabled = false; });
    }
  };
});

</script>
</body>
</html>`;
}

/* ─────────────── 扫码登录页 ─────────────── */

export function loginPage() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="theme-color" content="#f6f3ed" />
<title>扫码登录 · KG AUTO</title>
<style>
:root{
  --bg:#f6f3ed;--paper:#fffefb;--paper-2:#faf8f3;--line:#e7e1d6;--line-soft:#f0ebe2;
  --txt:#2a2723;--muted:#6c675f;--dim:#9a9388;--ink:#23201c;
  --accent:#c46743;--accent-soft:#fbeee8;--blue:#466a8c;--blue-soft:#eaf1f7;
  --purple:#7a659c;--purple-soft:#f1edf8;--green:#3c8565;--green-soft:#e9f4ee;--red:#be4e5b;
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
}
*{margin:0;padding:0;box-sizing:border-box}
body{
  min-height:100vh;padding:32px 20px 44px;color:var(--txt);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;
  background:
    radial-gradient(760px 420px at 10% -10%,rgba(196,103,67,.09),transparent 62%),
    radial-gradient(720px 420px at 92% 0%,rgba(70,106,140,.09),transparent 62%),
    var(--bg);
  display:flex;justify-content:center;
}
.wrap{position:relative;max-width:960px;width:100%;margin-top:6px}
.head{
  display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;
  margin-bottom:22px;padding:18px 22px;background:var(--paper);
  border:1px solid var(--line);border-radius:20px;
  box-shadow:0 14px 40px -28px rgba(70,54,36,.28);
}
.head-left{display:flex;align-items:center;gap:14px}
.logo{width:42px;height:42px;flex:none;display:grid;place-items:center;border-radius:13px;background:linear-gradient(145deg,#d17a56,#b55c3a);color:#fffaf5}
.logo svg{width:22px;height:22px}
.head h1{font-size:19px;letter-spacing:.08em;font-weight:800;color:var(--ink)}
.head p{margin-top:5px;font-size:11.5px;color:var(--muted)}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(290px,1fr));gap:16px}
.card{
  position:relative;overflow:hidden;padding:24px 22px;background:var(--paper);
  border:1px solid var(--line);border-radius:20px;text-align:center;
  box-shadow:0 12px 36px -28px rgba(70,54,36,.3);
}
.card::before{content:"";position:absolute;left:0;right:0;top:0;height:3px;background:var(--accent)}
.card.std::before{background:var(--blue)}
.card.netease::before{background:var(--purple)}
.card h2{font-size:15px;font-weight:700;color:var(--ink);margin-bottom:8px;display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap}
.card .desc{color:var(--muted);font-size:12px;line-height:1.75;margin-bottom:18px}
.tag{font-family:var(--mono);font-size:10px;font-weight:700;letter-spacing:.08em;padding:4px 9px;border-radius:999px;background:var(--accent-soft);color:var(--accent)}
.tag.std{background:var(--blue-soft);color:var(--blue)}
.tag.netease{background:var(--purple-soft);color:var(--purple)}
.qr-frame{display:inline-flex;padding:10px;border-radius:16px;border:1px solid var(--line);background:var(--paper-2)}
.qrbox{background:#fff;border-radius:11px;padding:14px;display:inline-flex;align-items:center;justify-content:center;min-height:212px;min-width:212px;box-shadow:0 2px 10px -6px rgba(70,54,36,.2)}
.qrbox svg{width:184px;height:184px;display:block}
.qrbox .placeholder{color:#9a9388;font-size:12px;font-family:var(--mono)}
.status{margin-top:14px;font-size:12px;font-weight:600;min-height:20px}
.ok{color:var(--green)}.err{color:var(--red)}.muted{color:var(--muted)}
.btn{
  appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:7px;
  margin-top:14px;padding:10px 18px;border:1px solid transparent;border-radius:11px;
  font-family:inherit;font-size:13px;font-weight:600;line-height:1;cursor:pointer;
  transition:transform .16s ease,background .16s ease,border-color .16s ease;text-decoration:none;
}
.btn.primary{background:var(--accent);color:#fffaf7}
.btn.primary:hover{background:#b55937;transform:translateY(-1px)}
.btn.orange{background:var(--blue);color:#fff}
.btn.orange:hover{background:#385976;transform:translateY(-1px)}
.btn.purple{background:var(--purple);color:#fff}
.btn.purple:hover{background:#69558b;transform:translateY(-1px)}
.btn.ghost{background:var(--paper-2);border-color:var(--line);color:var(--muted)}
.btn.ghost:hover{background:#f2eee6;color:var(--ink)}
.btn:disabled{opacity:.42;cursor:not-allowed;transform:none}
.foot{display:flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap;margin-top:24px;padding-top:16px;border-top:1px solid var(--line);font-size:11px;color:var(--dim)}
.foot a{color:var(--accent);text-decoration:none}
.foot a:hover{text-decoration:underline}
@media (max-width:640px){
  body{padding:16px 12px 32px}
  .head{padding:15px;border-radius:17px}
  .head h1{font-size:16px}
  .card{padding:20px 18px;border-radius:17px}
  .qrbox{min-height:190px;min-width:190px}
  .qrbox svg{width:166px;height:166px}
}
</style>
</head>
<body>
<div class="wrap">
  <header class="head">
    <div class="head-left">
      <div class="logo" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 13v-2M8 16V8M12 19V5M16 16V8M20 13v-2"/>
        </svg>
      </div>
      <div>
        <h1>SCAN TO LINK</h1>
        <p>三个客户端分别扫码 · 落到三套独立账号池 · 二维码有效期约 2 分钟</p>
      </div>
    </div>
    <a class="btn ghost" href="/">返回控制台</a>
  </header>

  <div class="cards">
    <div class="card" id="card-concept">
      <h2><span class="tag">CONCEPT</span>概念 VIP 签到</h2>
      <p class="desc">请用「酷狗概念版 APP」扫描<br/>每天领 1 天概念 VIP（听歌 + 广告任务）</p>
      <div class="qr-frame">
        <div class="qrbox" id="qrbox-concept"><span class="placeholder">正在生成二维码...</span></div>
      </div>
      <div class="status muted" id="status-concept"></div>
      <div><button class="btn primary" id="gen-concept">重新生成</button></div>
    </div>

    <div class="card std" id="card-std">
      <h2><span class="tag std">SVIP</span>酷狗音乐豪华 VIP</h2>
      <p class="desc">请用「酷狗音乐 APP」扫描<br/>每天自动完成 5 档任务兑换 1 天豪华 VIP</p>
      <div class="qr-frame">
        <div class="qrbox" id="qrbox-std"><span class="placeholder">正在生成二维码...</span></div>
      </div>
      <div class="status muted" id="status-std"></div>
      <div><button class="btn orange" id="gen-std">重新生成</button></div>
    </div>

    <div class="card netease" id="card-netease">
      <h2><span class="tag netease">NETEASE</span>网易云音乐 · 云贝</h2>
      <p class="desc">请用「网易云音乐 APP」扫描<br/>只做免费续会员广告领奖 · 自动兑换 1 天 VIP</p>
      <div class="qr-frame">
        <div class="qrbox" id="qrbox-netease"><span class="placeholder">正在生成二维码...</span></div>
      </div>
      <div class="status muted" id="status-netease"></div>
      <div><button class="btn purple" id="gen-netease">重新生成</button></div>
    </div>
  </div>

  <p class="foot"><span>KG AUTO · CLOUDFLARE WORKERS</span><span>·</span><a href="/">返回状态页</a></p>
</div>
<script>
function initCard(type, appName, opts) {
  opts = opts || {};
  var box = document.getElementById('qrbox-' + type);
  var statusEl = document.getElementById('status-' + type);
  var genBtn = document.getElementById('gen-' + type);
  var currentKey = '';
  var polling = null;
  var elapsed = 0;

  function setStatus(text, cls) {
    statusEl.textContent = text;
    statusEl.className = 'status ' + (cls || 'muted');
  }

  function stopPolling() {
    if (polling) { clearInterval(polling); polling = null; }
  }

  async function gen() {
    stopPolling();
    currentKey = '';
    elapsed = 0;
    genBtn.disabled = true;
    box.innerHTML = '<span class="placeholder">生成中...</span>';
    setStatus(opts.requestText || '正在申请二维码...', 'muted');
    try {
      var resp = await fetch('/api/qr?type=' + type, { method: 'POST' });
      var data = await resp.json();
      if (!data.ok) throw new Error(data.error || '生成失败');
      currentKey = data.key;
      box.innerHTML = data.svg;
      setStatus('请用「' + appName + '」扫码', 'muted');
      genBtn.disabled = false;
      poll();
    } catch (e) {
      box.innerHTML = '<span class="placeholder">生成失败</span>';
      setStatus('二维码生成失败: ' + e.message, 'err');
      genBtn.disabled = false;
    }
  }

  function poll() {
    stopPolling();
    polling = setInterval(async function () {
      if (!currentKey) return;
      elapsed += 2;
      if (elapsed > 115) {
        stopPolling();
        setStatus('二维码已过期，请点击重新生成', 'err');
        return;
      }
      try {
        var resp = await fetch('/api/qr/status?type=' + type + '&key=' + encodeURIComponent(currentKey));
        var data = await resp.json();
        if (data.status === 4) {
          stopPolling();
          setStatus('登录成功！账号已保存，3 秒后返回...', 'ok');
          setTimeout(function () { location.href = '/'; }, 3000);
        } else if (data.status === 0) {
          stopPolling();
          setStatus('二维码已过期，请点击重新生成', 'err');
        } else if (data.status === 2) {
          setStatus('已扫码，请在手机上点击确认...', 'muted');
        } else if (data.status === -1) {
          stopPolling();
          setStatus('查询失败: ' + (data.error || '请重新生成'), 'err');
        } else {
          setStatus('等待扫码... (' + elapsed + 's)', 'muted');
        }
      } catch (e) {
        setStatus('轮询失败，重试中...', 'err');
      }
    }, 2000);
  }

  genBtn.onclick = gen;
  gen();
}

initCard('concept', '酷狗概念版 APP');
initCard('std', '酷狗音乐 APP');
initCard('netease', '网易云音乐 APP', { requestText: '正在向网易云申请二维码...' });
(function () {
  var wanted = new URLSearchParams(location.search).get('type');
  if (!wanted) return;
  var el = document.getElementById('card-' + wanted);
  if (el && el.scrollIntoView) setTimeout(function () { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 60);
})();
</script>
</body>
</html>`;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTime(ts) {
  try {
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '—';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  } catch {
    return '—';
  }
}
