import { inlineHash } from './pair-page.js';

const DESK_STYLE = `
  :root {
    --bg: #08090a;
    --panel: #0f1011;
    --surface: #191a1b;
    --surface-hover: #28282c;
    --tint-1: rgba(255, 255, 255, 0.02);
    --tint-2: rgba(255, 255, 255, 0.04);
    --tint-3: rgba(255, 255, 255, 0.06);
    --fg: #f7f8f8;
    --fg-2: #d0d6e0;
    --muted: #8a8f98;
    --meta: #62666d;
    --border: rgba(255, 255, 255, 0.08);
    --border-soft: rgba(255, 255, 255, 0.05);
    --border-solid: #23252a;
    --border-hi: rgba(255, 255, 255, 0.14);
    --accent: #5e6ad2;
    --accent-link: #7170ff;
    --accent-on: #ffffff;
    --accent-hover: #828fff;
    --accent-border: rgba(113, 112, 255, 0.42);
    --success: #27a644;
    --emerald: #10b981;
    --danger: #dc2626;
    --font-body: "Inter", "Inter Variable", "SF Pro Display", -apple-system, system-ui, sans-serif;
    --font-mono: "Berkeley Mono", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace;
    --radius-2xs: 2px;
    --radius-xs: 4px;
    --radius-sm: 6px;
    --radius-md: 8px;
    --radius-pill: 9999px;
    --elev-ring: 0 0 0 1px var(--border);
  }
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font-body);
    font-feature-settings: "cv01" 1, "ss03" 1;
    font-size: 13px;
    line-height: 1.42;
    -webkit-font-smoothing: antialiased;
    min-height: 100vh;
    max-width: 100%;
  }
  button, input, select, textarea { font: inherit; color: inherit; }
  button { cursor: pointer; }
  [hidden] { display: none !important; }
  .shell {
    display: grid;
    grid-template-rows: 46px 36px minmax(0, 1fr) 32px;
    height: 100vh;
    width: 100%;
    overflow: hidden;
  }
  .topbar {
    background: var(--panel);
    border-bottom: 1px solid var(--border-soft);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 0 16px;
    min-width: 0;
  }
  .topbar-left, .topbar-right { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .brand { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
  .brand-mark {
    width: 22px; height: 22px; border-radius: var(--radius-sm);
    background: var(--surface); border: 1px solid var(--border-hi);
    display: grid; place-items: center; color: var(--fg);
  }
  .brand-name { font-size: 14px; font-weight: 590; letter-spacing: -0.015em; }
  .brand-sub {
    font-family: var(--font-mono); font-size: 10px; color: var(--muted);
    padding: 1px 6px; border-radius: var(--radius-2xs);
    border: 1px solid var(--border-soft); background: var(--tint-1);
  }
  .client-tabs {
    display: flex; align-items: center; gap: 2px; padding: 2px;
    border-radius: var(--radius-sm); background: var(--tint-1);
    border: 1px solid var(--border-soft); overflow-x: auto; min-width: 0;
  }
  .client-tab {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 3px 10px; border-radius: var(--radius-xs);
    font-size: 12px; font-weight: 510; color: var(--muted);
    background: transparent; border: none; white-space: nowrap;
  }
  .client-tab.active { background: var(--surface); color: var(--fg); box-shadow: var(--elev-ring); }
  .tab-count { font-family: var(--font-mono); font-size: 10px; color: var(--muted); }
  .client-tab.active .tab-count { color: var(--fg-2); }
  .search-input {
    height: 28px; width: 220px; padding: 0 9px;
    border-radius: var(--radius-sm); background: var(--tint-1);
    border: 1px solid var(--border); color: var(--fg); font-size: 12px;
    outline: none;
  }
  .search-input::placeholder { color: var(--muted); }
  .search-input:focus { border-color: var(--accent-border); background: var(--bg); }
  .btn-ghost, .btn-subtle, .btn-primary, .btn-danger {
    display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    height: 26px; padding: 0 9px; border-radius: var(--radius-sm);
    font-size: 12px; font-weight: 510; text-decoration: none; white-space: nowrap;
  }
  .btn-ghost { background: var(--tint-1); border: 1px solid var(--border); color: var(--fg-2); height: 28px; }
  .btn-ghost.active { background: var(--surface); border-color: var(--border-hi); color: var(--fg); }
  .btn-subtle { background: var(--tint-2); border: 1px solid var(--border); color: var(--fg-2); }
  .btn-primary { background: var(--accent); border: 1px solid var(--accent-border); color: var(--accent-on); }
  .btn-danger { background: transparent; border: 1px solid var(--border); color: var(--danger); }
  .btn-ghost:hover, .btn-subtle:hover { background: var(--surface-hover); color: var(--fg); }
  .btn-primary:hover { background: var(--accent-link); }
  .pulse-bar {
    background: var(--bg); border-bottom: 1px solid var(--border-soft);
    display: flex; align-items: center; justify-content: space-between;
    gap: 12px; padding: 0 16px; font-size: 12px; min-width: 0;
  }
  .pulse-metrics { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; min-width: 0; }
  .pulse-item { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); white-space: nowrap; }
  .pulse-item strong { color: var(--fg); font-weight: 590; }
  .dot { width: 6px; height: 6px; border-radius: var(--radius-pill); display: inline-block; flex-shrink: 0; }
  .dot-action { background: var(--accent-link); }
  .dot-emerald { background: var(--emerald); }
  .dot-muted { background: var(--muted); }
  .dot-success { background: var(--success); }
  .pulse-filters { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .filter-select {
    height: 24px; padding: 0 8px; border-radius: var(--radius-sm);
    border: 1px solid var(--border-solid); background: var(--panel);
    color: var(--fg-2); font-size: 12px; font-weight: 510; outline: none;
  }
  .filter-toggle {
    display: inline-flex; align-items: center; gap: 6px; height: 24px;
    padding: 0 8px; border-radius: var(--radius-pill);
    border: 1px solid var(--border); background: var(--tint-2);
    color: var(--fg-2); font-size: 12px; font-weight: 510;
  }
  .toggle-track {
    width: 18px; height: 10px; border-radius: var(--radius-pill);
    background: var(--border-solid); display: inline-flex; align-items: center;
    padding: 1.5px; transition: background 120ms ease;
  }
  .filter-toggle[aria-checked="true"] .toggle-track { background: var(--accent); justify-content: flex-end; }
  .toggle-knob { width: 7px; height: 7px; border-radius: var(--radius-pill); background: var(--accent-on); }
  .workspace {
    display: grid; grid-template-columns: minmax(0, 1fr) 424px;
    min-height: 0; height: 100%; overflow: hidden;
  }
  .board {
    display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px; padding: 12px 12px 12px 16px;
    overflow-y: auto; align-content: start; min-width: 0;
  }
  .board.triage-list { grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); }
  .lane { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  .lane-head {
    display: flex; align-items: center; justify-content: space-between;
    padding: 3px 2px 6px; border-bottom: 1px solid var(--border-soft); gap: 6px;
  }
  .lane-title-wrap { display: flex; align-items: center; gap: 7px; min-width: 0; }
  .lane-title { font-size: 12px; font-weight: 590; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .lane-count {
    font-family: var(--font-mono); font-size: 10px; font-weight: 500;
    color: var(--fg-2); padding: 1px 6px; border-radius: var(--radius-pill);
    background: var(--tint-2); border: 1px solid var(--border); flex-shrink: 0;
  }
  .lane-hint { font-size: 11px; line-height: 16px; height: 16px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .lane-empty {
    border: 1px dashed var(--border-soft); border-radius: var(--radius-md);
    padding: 14px 10px; color: var(--muted); font-size: 12px; text-align: center;
  }
  .card {
    position: relative; overflow: hidden; text-align: left; width: 100%;
    background: var(--tint-1); border: 1px solid var(--border);
    border-radius: var(--radius-md); padding: 10px 11px;
    display: flex; flex-direction: column; gap: 7px; min-width: 0;
  }
  .card:hover { background: var(--tint-2); border-color: var(--border-hi); }
  .card.selected { background: var(--surface); border-color: var(--border-hi); }
  .card.selected::before {
    content: ""; position: absolute; left: 0; top: 0; bottom: 0;
    width: 2px; background: var(--accent-link);
  }
  .card-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; }
  .scope-row { display: flex; align-items: center; gap: 5px; min-width: 0; overflow: hidden; }
  .client-tag {
    font-family: var(--font-mono); font-size: 10px; font-weight: 500;
    padding: 1px 5px; border-radius: var(--radius-2xs);
    background: var(--tint-3); border: 1px solid var(--border);
    color: var(--fg-2); flex-shrink: 0; max-width: 110px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .chan-label { font-family: var(--font-mono); font-size: 10px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .age { font-family: var(--font-mono); font-size: 10px; color: var(--muted); display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; }
  .age-live { color: var(--emerald); }
  .card-title { font-size: 13px; font-weight: 510; line-height: 1.35; color: var(--fg); }
  .card-reason { font-size: 12px; line-height: 1.38; color: var(--muted); }
  .card-reason.priority { color: var(--fg-2); }
  .step-progress { display: flex; align-items: center; gap: 7px; }
  .progress-bar { height: 2px; flex: 1; border-radius: var(--radius-pill); background: var(--tint-3); overflow: hidden; }
  .progress-fill { height: 100%; background: var(--fg-2); border-radius: var(--radius-pill); }
  .step-frac { font-family: var(--font-mono); font-size: 10px; color: var(--muted); }
  .card-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 3px; }
  .agent-chip {
    font-size: 10px; font-weight: 510; color: var(--fg-2);
    background: var(--tint-2); border: 1px solid var(--border);
    border-radius: var(--radius-pill); padding: 1px 5px; white-space: nowrap;
  }
  .attach-chip {
    font-family: var(--font-mono); font-size: 10px; color: var(--fg-2);
    background: var(--tint-2); border: 1px solid var(--border);
    border-radius: var(--radius-xs); padding: 1px 5px; white-space: nowrap;
  }
  .card-foot {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding-top: 5px; border-top: 1px solid var(--border-soft);
  }
  .card-state-note { font-family: var(--font-mono); font-size: 10px; color: var(--fg-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .plat-link { font-family: var(--font-mono); font-size: 10px; font-weight: 500; color: var(--fg-2); text-decoration: none; flex-shrink: 0; }
  .plat-link:hover { color: var(--accent-hover); }
  .drawer {
    background: var(--panel); border-left: 1px solid var(--border);
    display: grid; grid-template-rows: auto minmax(0, 1fr) auto;
    height: 100%; min-height: 0; overflow: hidden;
  }
  .drawer-empty {
    grid-row: 1 / -1; display: grid; place-items: center;
    padding: 24px; text-align: center; color: var(--muted);
  }
  .drawer-head { padding: 10px 16px; border-bottom: 1px solid var(--border-soft); display: flex; flex-direction: column; gap: 7px; }
  .drawer-crumb-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .drawer-title { font-size: 15px; font-weight: 590; line-height: 1.28; letter-spacing: -0.015em; color: var(--fg); }
  .drawer-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .drawer-body { overflow-y: auto; padding: 10px 16px 14px; display: flex; flex-direction: column; gap: 11px; min-height: 0; }
  .gate-banner {
    background: var(--surface); border: 1px solid var(--border-hi);
    border-radius: var(--radius-md); padding: 8px 10px;
    display: flex; flex-direction: column; gap: 3px;
  }
  .gate-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; font-weight: 590; }
  .gate-sub { font-size: 11px; color: var(--muted); }
  .section-label {
    font-family: var(--font-mono); font-size: 10px; font-weight: 500;
    text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted);
    margin-bottom: 5px; display: flex; align-items: center; justify-content: space-between;
  }
  .section-val { color: var(--fg-2); }
  .checklist {
    display: flex; flex-direction: column; gap: 4px;
    background: var(--tint-1); border: 1px solid var(--border-soft);
    border-radius: var(--radius-md); padding: 8px 10px;
  }
  .check-row { display: flex; align-items: flex-start; gap: 7px; font-size: 11px; color: var(--fg); }
  .check-row.done-item { color: var(--muted); }
  .check-icon { font-family: var(--font-mono); width: 12px; flex-shrink: 0; color: var(--emerald); text-align: center; }
  .check-icon.action { color: var(--accent-link); }
  .check-icon.pending { color: var(--muted); }
  .pr-list { display: flex; flex-direction: column; gap: 6px; }
  .pr-card {
    background: var(--tint-1); border: 1px solid var(--border);
    border-radius: var(--radius-md); padding: 8px 10px;
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .pr-left { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .pr-title { font-size: 12px; font-weight: 510; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pr-sub { font-family: var(--font-mono); font-size: 10px; color: var(--muted); }
  .artifact-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .artifact-tile {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: var(--radius-md); overflow: hidden; text-align: left;
    display: flex; flex-direction: column; min-width: 0; padding: 0;
  }
  .artifact-tile:hover { border-color: var(--border-hi); }
  .artifact-preview {
    height: 64px; background: var(--bg); border-bottom: 1px solid var(--border-soft);
    padding: 6px 8px; overflow: hidden; font-family: var(--font-mono); font-size: 9.5px;
    color: var(--fg-2); white-space: pre-wrap; line-height: 1.3;
  }
  .artifact-meta { padding: 5px 8px; display: flex; flex-direction: column; gap: 1px; }
  .artifact-name { font-family: var(--font-mono); font-size: 10px; font-weight: 500; color: var(--fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .artifact-size { font-family: var(--font-mono); font-size: 10px; color: var(--muted); }
  .context-list { display: flex; flex-direction: column; gap: 5px; }
  .msg-row {
    display: flex; flex-direction: column; gap: 2px; padding: 6px 9px;
    border-radius: var(--radius-sm); background: var(--tint-1); border: 1px solid var(--border-soft);
  }
  .msg-head { display: flex; align-items: center; justify-content: space-between; font-size: 10px; }
  .msg-author { font-weight: 590; color: var(--fg); }
  .msg-time { font-family: var(--font-mono); color: var(--muted); }
  .msg-text { font-size: 11px; line-height: 1.38; color: var(--fg-2); white-space: pre-wrap; word-break: break-word; }
  .steer-box {
    padding: 9px 16px 10px; border-top: 1px solid var(--border);
    background: var(--panel); display: flex; flex-direction: column; gap: 6px;
  }
  .steer-input {
    width: 100%; background: var(--bg); border: 1px solid var(--border-hi);
    border-radius: var(--radius-sm); padding: 7px 10px; min-height: 44px; max-height: 120px;
    font-size: 12px; color: var(--fg); resize: vertical; outline: none;
  }
  .steer-input:focus { border-color: var(--accent-border); }
  .steer-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .steer-left, .steer-right { display: flex; align-items: center; gap: 7px; }
  .steer-hint { font-size: 11px; color: var(--muted); }
  .steer-kbd {
    font-family: var(--font-mono); font-size: 11px; color: var(--fg-2);
    background: var(--tint-2); border: 1px solid var(--border-hi);
    border-radius: var(--radius-xs); padding: 1px 6px;
  }
  .statusbar {
    background: var(--panel); border-top: 1px solid var(--border-soft);
    display: flex; align-items: center; justify-content: space-between;
    padding: 0 16px; font-family: var(--font-mono); font-size: 10px; color: var(--fg-2); gap: 12px;
  }
  .status-group { display: flex; align-items: center; gap: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .status-ok { color: var(--emerald); }
  .modal-backdrop {
    position: fixed; inset: 0; background: rgba(0, 0, 0, 0.72);
    display: grid; place-items: center; padding: 16px; z-index: 40;
  }
  .modal {
    width: 100%; max-width: 520px; background: var(--panel);
    border: 1px solid var(--border-hi); border-radius: var(--radius-md);
    padding: 16px; display: flex; flex-direction: column; gap: 12px;
    max-height: 85vh; overflow-y: auto;
  }
  .modal-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .modal-title { font-size: 15px; font-weight: 590; }
  .field-row { display: flex; flex-direction: column; gap: 4px; }
  .field-label { font-size: 11px; color: var(--fg-2); font-weight: 510; }
  .field-input {
    width: 100%; height: 32px; padding: 0 10px;
    border-radius: var(--radius-sm); background: var(--bg);
    border: 1px solid var(--border-hi); color: var(--fg); font-size: 12px;
  }
  .pair-list { display: flex; flex-direction: column; gap: 6px; }
  .pair-row {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 8px 10px; background: var(--tint-1); border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }
  .pair-meta { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
  .pair-name { font-size: 12px; font-weight: 510; color: var(--fg); }
  .pair-sub { font-family: var(--font-mono); font-size: 10px; color: var(--muted); }
  .pair-error { font-size: 12px; color: var(--danger); }
  .artifact-modal-body {
    background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius-sm);
    padding: 12px; max-height: 60vh; overflow: auto; font-family: var(--font-mono);
    font-size: 12px; color: var(--fg-2); white-space: pre-wrap; word-break: break-word;
  }
  .artifact-modal-img { max-width: 100%; max-height: 60vh; display: block; margin: 0 auto; border-radius: var(--radius-xs); }
  .onboard-card {
    max-width: 460px; margin: 48px auto; background: var(--panel);
    border: 1px solid var(--border-hi); border-radius: var(--radius-md);
    padding: 20px; display: flex; flex-direction: column; gap: 12px;
  }
  @media (max-width: 1180px) {
    .shell { height: auto; min-height: 100vh; overflow: visible; grid-template-rows: auto auto auto auto; }
    .workspace { grid-template-columns: 1fr; height: auto; overflow: visible; }
    .board { grid-template-columns: repeat(2, minmax(0, 1fr)); overflow: visible; }
    .drawer { height: auto; overflow: visible; border-left: none; border-top: 1px solid var(--border-hi); }
  }
  @media (max-width: 680px) {
    .topbar { flex-wrap: wrap; padding: 8px 12px; gap: 8px; }
    .topbar-left, .topbar-right { width: 100%; flex-wrap: wrap; }
    .search-input { width: 100%; }
    .pulse-bar { flex-wrap: wrap; padding: 8px 12px; }
    .board { grid-template-columns: 1fr; padding: 10px 12px; }
    .artifact-grid { grid-template-columns: 1fr; }
    .statusbar { flex-wrap: wrap; padding: 8px 12px; }
    .status-group { white-space: normal; flex-wrap: wrap; }
  }
`;

const DESK_SCRIPT = `
(function () {
  var POLL_MS = 20000;
  var state = {
    pairings: [],
    threads: [],
    workgroups: [],
    channels: [],
    agents: [],
    counts: { waiting_on_you: 0, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
    hiddenCronCount: 0,
    workgroup: '',
    channel: '',
    agent: '',
    q: '',
    include: 'active',
    hideCron: true,
    selectedUid: null,
    drawerMessages: null,
    drawerArtifacts: [],
    drawerReply: null,
    drafts: {},
    pendingFiles: {},
    lastSyncedAt: null,
    statusNote: '',
    loading: false
  };

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'className') node.className = v;
        else if (k === 'id') node.id = String(v);
        else if (k === 'value') node.value = String(v);
        else if (k === 'textContent') node.textContent = v;
        else if (k === 'onclick') node.addEventListener('click', v);
        else if (k === 'onchange') node.addEventListener('change', v);
        else if (k === 'oninput') node.addEventListener('input', v);
        else if (k === 'onkeydown') node.addEventListener('keydown', v);
        else if (k === 'style' && typeof v === 'string') node.setAttribute('style', v);
        else node.setAttribute(k, v === true ? '' : String(v));
      });
    }
    if (children) {
      (Array.isArray(children) ? children : [children]).forEach(function (child) {
        if (child === null || child === undefined || child === false) return;
        node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
      });
    }
    return node;
  }

  async function loadSession() {
    var res = await api('/v1/desk/session', {});
    state.pairings = res.ok && res.data && Array.isArray(res.data.pairings) ? res.data.pairings : [];
  }

  function uidOf(pairingId, threadKey) {
    return pairingId + '::' + threadKey;
  }

  function findPairing(id) {
    return state.pairings.find(function (p) { return p.id === id; }) || null;
  }

  function selectedThread() {
    return state.threads.find(function (t) { return t._uid === state.selectedUid; }) || null;
  }

  function relAge(iso) {
    if (!iso) return '';
    var ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms) || ms < 0) return 'now';
    var mins = Math.floor(ms / 60000);
    if (mins < 60) return Math.max(1, mins) + 'm';
    var hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + 'h';
    return Math.floor(hrs / 24) + 'd';
  }

  function randomSendId() {
    var bytes = new Uint8Array(18);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }

  function extractCode(raw) {
    var trimmed = (raw || '').trim();
    var mHash = trimmed.match(/#([A-Za-z0-9_-]{32,64})$/);
    if (mHash) return mHash[1];
    var mParam = trimmed.match(/[?&](?:code|claim)=([A-Za-z0-9_-]{32,64})/);
    if (mParam) return mParam[1];
    if (/^[A-Za-z0-9_-]{32,64}$/.test(trimmed)) return trimmed;
    return null;
  }

  async function api(path, opts) {
    var headers = Object.assign({ 'X-Desk-Request': '1' }, (opts && opts.headers) || {});
    var res = await fetch(path, Object.assign({ credentials: 'same-origin' }, opts || {}, { headers: headers }));
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { status: res.status, ok: res.ok, data: data };
  }

  async function fetchDesk() {
    if (state.pairings.length === 0) {
      state.threads = [];
      state.workgroups = [];
      state.channels = [];
      state.agents = [];
      render();
      return;
    }
    state.loading = true;
    var qs = new URLSearchParams();
    if (state.workgroup) qs.set('workgroup', state.workgroup);
    if (state.channel) qs.set('channel', state.channel);
    if (state.agent) qs.set('agent', state.agent);
    if (state.q.trim()) qs.set('q', state.q.trim());
    qs.set('include', state.include);
    qs.set('hideCron', state.hideCron ? 'true' : 'false');

    var results = await Promise.all(state.pairings.map(async function (p) {
      var res = await api('/v1/desk?' + qs.toString(), {
        headers: { 'X-Desk-Device': p.id }
      });
      return { pairing: p, res: res };
    }));

    var threads = [];
    var wgMap = new Map();
    var chMap = new Map();
    var agentSet = new Set();
    var counts = { waiting_on_you: 0, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 };
    var hiddenCronCount = 0;
    var warnings = [];

    results.forEach(function (entry) {
      var p = entry.pairing;
      var res = entry.res;
      if (res.status === 401) {
        warnings.push((p.label || p.userName) + ' key expired/revoked');
        return;
      }
      if (!res.ok || !res.data) {
        warnings.push((p.label || p.userName) + ' unavailable');
        return;
      }
      var d = res.data;
      hiddenCronCount += d.hiddenCronCount || 0;
      if (d.counts) {
        Object.keys(counts).forEach(function (k) { counts[k] += d.counts[k] || 0; });
      }
      (d.workgroups || []).forEach(function (w) {
        if (!wgMap.has(w.id)) wgMap.set(w.id, w);
      });
      (d.channels || []).forEach(function (c) {
        if (!chMap.has(c.id)) chMap.set(c.id, c);
      });
      (d.agents || []).forEach(function (a) { agentSet.add(a); });
      (d.threads || []).forEach(function (t) {
        t._pairingId = p.id;
        t._uid = uidOf(p.id, t.threadKey);
        threads.push(t);
      });
    });

    state.threads = threads;
    state.workgroups = Array.from(wgMap.values()).sort(function (a, b) { return a.name.localeCompare(b.name); });
    state.channels = Array.from(chMap.values()).sort(function (a, b) { return (a.name || '').localeCompare(b.name || ''); });
    state.agents = Array.from(agentSet).sort(function (a, b) { return a.localeCompare(b); });
    state.counts = counts;
    state.hiddenCronCount = hiddenCronCount;
    state.lastSyncedAt = new Date();
    state.statusNote = warnings.join(' · ');
    state.loading = false;

    if (!selectedThread() && state.threads.length > 0) {
      selectThread(state.threads[0]._uid);
    } else {
      render();
    }
  }

  async function loadDrawerMessages(thread) {
    if (!thread) return;
    var p = findPairing(thread._pairingId);
    if (!p) return;
    var uid = thread._uid;
    var res = await api('/v1/desk/threads/' + encodeURIComponent(thread.threadKey) + '/messages', {
      headers: { 'X-Desk-Device': p.id }
    });
    if (state.selectedUid !== uid) return;
    if (res.ok && res.data) {
      state.drawerMessages = res.data.messages || [];
      state.drawerArtifacts = res.data.artifacts || [];
      state.drawerReply = res.data.reply || null;
    } else {
      state.drawerMessages = [];
      state.drawerArtifacts = [];
      state.drawerReply = null;
    }
    render();
  }

  function captureLiveDraft() {
    var box = document.getElementById('desk-steer-input');
    if (box && typeof box.value === 'string') {
      var ownerUid = typeof box.getAttribute === 'function' ? box.getAttribute('data-thread-uid') : null;
      if (ownerUid) state.drafts[ownerUid] = box.value;
    }
  }

  function selectThread(uid) {
    captureLiveDraft();
    state.selectedUid = uid;
    state.drawerMessages = null;
    state.drawerArtifacts = [];
    state.drawerReply = null;
    render();
    var t = selectedThread();
    if (t) void loadDrawerMessages(t);
  }

  async function triageThread(thread, newState, hours) {
    var p = findPairing(thread._pairingId);
    if (!p) return;
    var body = { state: newState };
    if (newState === 'snoozed' && hours) {
      body.hours = hours;
    }
    var res = await api('/v1/desk/threads/' + encodeURIComponent(thread.threadKey) + '/triage', {
      method: 'POST',
      headers: { 'X-Desk-Device': p.id, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (res.ok) {
      if (state.selectedUid === thread._uid && newState !== state.include) {
        state.selectedUid = null;
      }
      await fetchDesk();
    }
  }

  async function sendSteerReply(thread, text) {
    var p = findPairing(thread._pairingId);
    if (!p || !p.canSend) return { ok: false, error: 'Enable replying for this workspace first.' };
    var fileIds = [];
    var pendingFile = state.pendingFiles[thread._uid] || null;
    if (pendingFile) {
      var upRes = await fetch('/v1/desk/uploads', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'X-Desk-Request': '1',
          'X-Desk-Device': p.id,
          'Content-Type': pendingFile.type || 'application/octet-stream',
          'X-Filename': encodeURIComponent(pendingFile.name)
        },
        body: pendingFile
      });
      var upData = null;
      try { upData = await upRes.json(); } catch (e) {}
      if (!upRes.ok || !upData || !upData.uploadId) {
        return { ok: false, error: (upData && upData.error) || 'Upload failed.' };
      }
      fileIds.push(upData.uploadId);
    }
    var res = await api('/v1/desk/threads/' + encodeURIComponent(thread.threadKey) + '/messages', {
      method: 'POST',
      headers: { 'X-Desk-Device': p.id, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text, sendId: randomSendId(), files: fileIds })
    });
    if (!res.ok) {
      return { ok: false, error: (res.data && res.data.error) || 'Could not send reply.' };
    }
    if (res.data && res.data.outcome && res.data.outcome !== 'sent') {
      return { ok: false, error: res.data.error || ('Reply ' + res.data.outcome + '. Check the thread before retrying.') };
    }
    delete state.pendingFiles[thread._uid];
    delete state.drafts[thread._uid];
    await loadDrawerMessages(thread);
    await fetchDesk();
    return { ok: true };
  }

  async function openArtifactModal(thread, artifact) {
    var p = findPairing(thread._pairingId);
    if (!p) return;
    var res = await fetch(
      '/v1/desk/threads/' + encodeURIComponent(thread.threadKey) + '/artifacts/' + encodeURIComponent(artifact.id),
      { credentials: 'same-origin', headers: { 'X-Desk-Request': '1', 'X-Desk-Device': p.id } }
    );
    if (!res.ok) return;
    var backdrop = el('div', { className: 'modal-backdrop' });
    var close = function () { backdrop.remove(); };
    backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });
    var bodyNode;
    if (artifact.kind === 'image') {
      var blob = await res.blob();
      var objUrl = URL.createObjectURL(blob);
      bodyNode = el('img', { className: 'artifact-modal-img', src: objUrl, alt: artifact.name });
      var origClose = close;
      close = function () { URL.revokeObjectURL(objUrl); origClose(); };
    } else {
      var txt = await res.text();
      bodyNode = el('pre', { className: 'artifact-modal-body', textContent: txt });
    }
    var modal = el('div', { className: 'modal' }, [
      el('div', { className: 'modal-head' }, [
        el('div', { className: 'modal-title', textContent: artifact.name }),
        el('button', { className: 'btn-subtle', type: 'button', textContent: 'Close', onclick: close })
      ]),
      bodyNode
    ]);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);
  }

  function openPairModal(prefillCode) {
    var backdrop = el('div', { className: 'modal-backdrop' });
    var close = function () { backdrop.remove(); };
    backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });

    var codeInput = el('input', {
      className: 'field-input',
      placeholder: 'Paste https://app.../pair#... link or 43-char code',
      value: prefillCode || ''
    });
    var labelInput = el('input', {
      className: 'field-input',
      placeholder: 'Optional label (e.g. Acme Slack, Personal Discord)'
    });
    var errNode = el('div', { className: 'pair-error', hidden: true });

    var claimInput = el('input', {
      className: 'field-input',
      placeholder: 'Paste /replies#... or slack-connected?claim=... link'
    });
    var claimTarget = el('select', { className: 'field-input' },
      state.pairings.map(function (p) {
        return el('option', { value: p.id, textContent: (p.label || p.userName) + ' (' + p.platform + ')' });
      })
    );

    var pairList = el('div', { className: 'pair-list' },
      state.pairings.length === 0
        ? [el('div', { className: 'pair-sub', textContent: 'No workspaces paired yet. Ask any agent in Slack or Discord to run ncl mobile pair.' })]
        : state.pairings.map(function (p) {
            return el('div', { className: 'pair-row' }, [
              el('div', { className: 'pair-meta' }, [
                el('div', { className: 'pair-name', textContent: (p.label || p.userName) + ' · ' + p.platform }),
                el('div', { className: 'pair-sub', textContent: p.canSend ? 'Read + Reply enabled' : 'Read-only (reply not enabled yet)' })
              ]),
              el('div', { className: 'drawer-actions' }, [
                !p.canSend && el('button', {
                  className: 'btn-subtle',
                  type: 'button',
                  textContent: 'Enable replies',
                  onclick: async function () {
                    errNode.hidden = true;
                    var r = await api('/v1/desk/replies/enable', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ deviceId: p.id })
                    });
                    errNode.hidden = false;
                    if (r.ok && r.data && r.data.mode === 'oauth' && r.data.url) {
                      window.open(r.data.url, '_blank', 'noopener');
                      errNode.textContent = 'Finish Slack sign-in, then paste the claim link below.';
                    } else if (r.ok) {
                      errNode.textContent = 'Check your ' + (p.platform === 'discord' ? 'Discord' : 'Slack') + ' DMs for the /replies link and paste it below.';
                    } else {
                      errNode.textContent = (r.data && r.data.error) || 'Could not enable replies.';
                    }
                  }
                }),
                el('button', {
                  className: 'btn-danger',
                  type: 'button',
                  textContent: 'Remove',
                  onclick: async function () {
                    await api('/v1/desk/pairings/' + encodeURIComponent(p.id), { method: 'DELETE' });
                    state.pairings = state.pairings.filter(function (x) { return x.id !== p.id; });
                    close();
                    await fetchDesk();
                  }
                })
              ])
            ]);
          })
    );

    var modal = el('div', { className: 'modal' }, [
      el('div', { className: 'modal-head' }, [
        el('div', { className: 'modal-title', textContent: 'Paired Workspaces' }),
        el('button', { className: 'btn-subtle', type: 'button', textContent: 'Close', onclick: close })
      ]),
      pairList,
      el('div', { className: 'field-row' }, [
        el('label', { className: 'field-label', textContent: 'Add workspace via pairing link (ncl mobile pair)' }),
        codeInput,
        labelInput,
        el('button', {
          className: 'btn-primary',
          type: 'button',
          textContent: 'Pair workspace',
          onclick: async function () {
            errNode.hidden = true;
            var code = extractCode(codeInput.value);
            if (!code) {
              errNode.hidden = false;
              errNode.textContent = 'Could not find a pairing code in that link.';
              return;
            }
            codeInput.value = '';
            var res = await api('/v1/desk/pair', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ code: code, label: labelInput.value.trim() || 'Finish-Line Desk' })
            });
            if (!res.ok || !res.data || !res.data.id) {
              errNode.hidden = false;
              errNode.textContent = (res.data && res.data.error) || 'Pairing failed.';
              return;
            }
            state.pairings.push({
              id: res.data.id,
              canSend: false,
              userName: res.data.userName,
              platform: res.data.platform,
              label: res.data.label || res.data.userName
            });
            close();
            await fetchDesk();
          }
        })
      ]),
      state.pairings.length > 0 && el('div', { className: 'field-row' }, [
        el('label', { className: 'field-label', textContent: 'Complete reply setup (paste claim link)' }),
        claimTarget,
        claimInput,
        el('button', {
          className: 'btn-subtle',
          type: 'button',
          textContent: 'Claim send key',
          onclick: async function () {
            errNode.hidden = true;
            var claim = extractCode(claimInput.value);
            var target = findPairing(claimTarget.value);
            if (!claim || !target) {
              errNode.hidden = false;
              errNode.textContent = 'Select a workspace and paste a valid claim link.';
              return;
            }
            claimInput.value = '';
            var res = await api('/v1/desk/claim', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ deviceId: target.id, claim: claim })
            });
            if (!res.ok || !res.data || !res.data.canSend) {
              errNode.hidden = false;
              errNode.textContent = (res.data && res.data.error) || 'Could not claim send key.';
              return;
            }
            target.canSend = true;
            close();
            render();
          }
        })
      ]),
      errNode
    ]);

    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);
  }

  function renderCard(t) {
    var isSelected = t._uid === state.selectedUid;
    var wgShort = t.workgroupName.length <= 4 ? t.workgroupName.toUpperCase() : t.workgroupName.slice(0, 10);
    var chanText = t.dmWith ? ('DM · ' + t.platform) : (t.channelName || t.platform);
    var ageNode = el('span', { className: 'age' + (t.lane === 'in_flight' ? ' age-live' : '') }, [
      t.lane === 'waiting_on_you' && el('span', { className: 'dot dot-action' }),
      t.lane === 'in_flight' ? 'live' : relAge(t.waitingSince || t.lastActiveAt)
    ]);

    var chips = [];
    (t.agents || []).slice(0, 3).forEach(function (a) {
      chips.push(el('span', { className: 'agent-chip', textContent: a.name }));
    });
    (t.prs || []).slice(0, 1).forEach(function (pr) {
      chips.push(el('span', { className: 'attach-chip', textContent: 'PR #' + pr.number }));
    });

    var progressNode = null;
    if (t.checklist && t.checklist.total > 0) {
      var pct = Math.round((t.checklist.done / t.checklist.total) * 100);
      progressNode = el('div', { className: 'step-progress' }, [
        el('div', { className: 'progress-bar' }, [
          el('div', { className: 'progress-fill', style: 'width:' + pct + '%' })
        ]),
        el('span', { className: 'step-frac', textContent: t.checklist.done + '/' + t.checklist.total })
      ]);
    }

    var stateNote = t.triage.state !== 'active'
      ? (t.triage.state === 'done' ? 'Marked done' : 'Snoozed')
      : isSelected
        ? 'Inspecting'
        : t.lane === 'waiting_on_you'
          ? (t.approvals.length > 0 ? 'Approval gate' : 'Needs answer')
          : t.lane === 'ready_to_review'
            ? 'Ready to ship'
            : t.lane === 'in_flight'
              ? 'Container running'
              : 'Needs finish';

    return el('button', {
      type: 'button',
      className: 'card' + (isSelected ? ' selected' : ''),
      onclick: function () { selectThread(t._uid); }
    }, [
      el('div', { className: 'card-top' }, [
        el('div', { className: 'scope-row' }, [
          el('span', { className: 'client-tag', textContent: wgShort }),
          el('span', { className: 'chan-label', textContent: chanText })
        ]),
        ageNode
      ]),
      el('div', { className: 'card-title', textContent: t.title }),
      el('div', { className: 'card-reason' + (t.lane === 'waiting_on_you' ? ' priority' : ''), textContent: t.laneReason }),
      progressNode,
      chips.length > 0 && el('div', { className: 'card-meta' }, chips),
      el('div', { className: 'card-foot' }, [
        el('span', { className: 'card-state-note', textContent: stateNote }),
        t.permalink
          ? el('a', {
              className: 'plat-link',
              href: t.permalink,
              target: '_blank',
              rel: 'noopener noreferrer',
              textContent: (t.platform === 'discord' ? 'Discord' : 'Slack') + ' ↗',
              onclick: function (ev) { ev.stopPropagation(); }
            })
          : el('span', { className: 'plat-link', textContent: t.platform })
      ])
    ]);
  }

  function renderDrawer() {
    var t = selectedThread();
    if (!t) {
      return el('aside', { className: 'drawer', id: 'selected-drawer' }, [
        el('div', { className: 'drawer-empty', textContent: state.pairings.length === 0 ? 'Pair a workspace to inspect threads.' : 'Select any card to inspect checklist, artifacts, PRs, and steer.' })
      ]);
    }
    var p = findPairing(t._pairingId);
    var headActions = [];
    if (t.triage.state === 'active') {
      headActions.push(el('button', {
        type: 'button', className: 'btn-primary', textContent: '✓ Mark Done / Shipped',
        onclick: function () { void triageThread(t, 'done'); }
      }));
      headActions.push(el('button', {
        type: 'button', className: 'btn-subtle', textContent: 'Snooze 24h',
        onclick: function () { void triageThread(t, 'snoozed', 24); }
      }));
    } else {
      headActions.push(el('button', {
        type: 'button', className: 'btn-primary', textContent: 'Restore to Desk',
        onclick: function () { void triageThread(t, 'active'); }
      }));
    }
    if (t.permalink) {
      headActions.push(el('a', {
        className: 'btn-subtle', href: t.permalink, target: '_blank', rel: 'noopener noreferrer',
        textContent: 'Open in ' + (t.platform === 'discord' ? 'Discord' : 'Slack') + ' ↗'
      }));
    }

    var bodyItems = [];
    if (t.approvals.length > 0 || t.asks.length > 0) {
      var firstApproval = t.approvals[0];
      var firstAsk = t.asks[0];
      bodyItems.push(el('div', { className: 'gate-banner' }, [
        el('div', { className: 'gate-top' }, [
          el('span', {}, [
            el('span', { className: 'dot dot-action', style: 'margin-right:6px' }),
            firstApproval ? ('Approval pending · ' + relAge(firstApproval.createdAt)) : ('Needs input · ' + relAge(firstAsk.askedAt))
          ]),
          t.permalink && el('a', {
            className: 'plat-link', href: t.permalink, target: '_blank', rel: 'noopener noreferrer',
            textContent: 'Answer in ' + (t.platform === 'discord' ? 'Discord' : 'Slack') + ' ↗'
          })
        ]),
        el('div', { className: 'gate-sub', textContent: firstApproval ? firstApproval.title : firstAsk.text })
      ]));
    }

    if (t.checklist && t.checklist.items.length > 0) {
      bodyItems.push(el('div', {}, [
        el('div', { className: 'section-label' }, [
          el('span', { textContent: 'Checklist' }),
          el('span', { className: 'section-val', textContent: t.checklist.done + ' / ' + t.checklist.total + ' done' })
        ]),
        el('div', { className: 'checklist' }, t.checklist.items.map(function (item) {
          var icon = item.status === 'done' ? '✓' : item.status === 'waiting' ? '●' : '○';
          var cls = item.status === 'done' ? 'check-icon' : item.status === 'waiting' ? 'check-icon action' : 'check-icon pending';
          return el('div', { className: 'check-row' + (item.status === 'done' ? ' done-item' : '') }, [
            el('span', { className: cls, textContent: icon }),
            el('span', { textContent: item.waitingOn ? (item.text + ' (waiting on ' + item.waitingOn + ')') : item.text })
          ]);
        }))
      ]));
    }

    if (t.prs.length > 0) {
      bodyItems.push(el('div', {}, [
        el('div', { className: 'section-label' }, [
          el('span', { textContent: 'Pull Requests' }),
          el('span', { className: 'section-val', textContent: 'GitHub' })
        ]),
        el('div', { className: 'pr-list' }, t.prs.map(function (pr) {
          return el('div', { className: 'pr-card' }, [
            el('div', { className: 'pr-left' }, [
              el('div', { className: 'pr-title', textContent: 'PR #' + pr.number + ' · ' + pr.title }),
              el('div', { className: 'pr-sub', textContent: pr.repo + ' · ' + pr.status })
            ]),
            el('a', {
              className: 'btn-subtle', href: pr.url, target: '_blank', rel: 'noopener noreferrer',
              textContent: 'Review PR ↗'
            })
          ]);
        }))
      ]));
    }

    if (state.drawerArtifacts.length > 0) {
      bodyItems.push(el('div', {}, [
        el('div', { className: 'section-label' }, [
          el('span', { textContent: 'Saved Artifacts' }),
          el('span', { className: 'section-val', textContent: state.drawerArtifacts.length + ' files' })
        ]),
        el('div', { className: 'artifact-grid' }, state.drawerArtifacts.map(function (art) {
          return el('button', {
            type: 'button', className: 'artifact-tile',
            onclick: function () { void openArtifactModal(t, art); }
          }, [
            el('div', {
              className: 'artifact-preview',
              textContent: art.kind.toUpperCase() + ' · click to view'
            }),
            el('div', { className: 'artifact-meta' }, [
              el('span', { className: 'artifact-name', textContent: art.name }),
              el('span', { className: 'artifact-size', textContent: Math.max(1, Math.round(art.sizeBytes / 1024)) + ' KB · ' + relAge(art.modifiedAt) + ' ago' })
            ])
          ]);
        }))
      ]));
    }

    var msgs = state.drawerMessages;
    bodyItems.push(el('div', {}, [
      el('div', { className: 'section-label' }, [
        el('span', { textContent: 'Latest in Thread' }),
        el('span', { className: 'section-val', textContent: msgs === null ? 'Loading…' : (Math.min(msgs.length, 8) + ' of ' + msgs.length + ' msgs') })
      ]),
      el('div', { className: 'context-list' },
        msgs === null
          ? [el('div', { className: 'msg-row', textContent: 'Loading thread history…' })]
          : msgs.length === 0
            ? [el('div', { className: 'msg-row', textContent: 'No archived messages yet.' })]
            : msgs.slice(-8).map(function (m) {
                return el('div', { className: 'msg-row' }, [
                  el('div', { className: 'msg-head' }, [
                    el('span', { className: 'msg-author', textContent: m.speaker }),
                    el('span', { className: 'msg-time', textContent: relAge(m.sentAt) + ' ago' })
                  ]),
                  el('div', { className: 'msg-text', textContent: m.text })
                ]);
              })
      )
    ]));

    var steerNodes = [];
    if (p && p.canSend) {
      var curFile = state.pendingFiles[t._uid] || null;
      var textarea = el('textarea', {
        id: 'desk-steer-input',
        className: 'steer-input',
        'data-thread-uid': t._uid,
        value: state.drafts[t._uid] || '',
        placeholder: 'Steer or reply as ' + p.userName + ' into ' + (t.channelName || 'thread') + '…',
        oninput: function () {
          state.drafts[t._uid] = textarea.value;
        }
      });
      var fileInput = el('input', { type: 'file', hidden: true });
      var attachLabel = el('span', { className: 'steer-hint', textContent: curFile ? curFile.name : ('Posts to ' + (t.platform === 'discord' ? 'Discord' : 'Slack') + ' as ' + p.userName) });
      fileInput.addEventListener('change', function () {
        var picked = fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;
        if (picked) state.pendingFiles[t._uid] = picked;
        else delete state.pendingFiles[t._uid];
        attachLabel.textContent = picked ? picked.name : ('Posts to ' + (t.platform === 'discord' ? 'Discord' : 'Slack'));
      });
      var sendErr = el('div', { className: 'pair-error', hidden: true });
      var doSend = async function () {
        var txt = textarea.value.trim();
        if (!txt && !state.pendingFiles[t._uid]) return;
        sendErr.hidden = true;
        var res = await sendSteerReply(t, txt);
        if (!res.ok) {
          sendErr.hidden = false;
          sendErr.textContent = res.error;
        } else {
          delete state.drafts[t._uid];
          textarea.value = '';
        }
      };
      textarea.addEventListener('keydown', function (ev) {
        if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
          ev.preventDefault();
          void doSend();
        }
      });
      steerNodes.push(
        textarea,
        fileInput,
        sendErr,
        el('div', { className: 'steer-foot' }, [
          el('div', { className: 'steer-left' }, [
            el('button', { type: 'button', className: 'btn-subtle', textContent: 'Attach', onclick: function () { fileInput.click(); } }),
            attachLabel
          ]),
          el('div', { className: 'steer-right' }, [
            el('span', { className: 'steer-kbd', textContent: '⌘↵' }),
            el('button', {
              type: 'button', className: 'btn-primary',
              textContent: 'Send to ' + (t.platform === 'discord' ? 'Discord' : 'Slack'),
              onclick: doSend
            })
          ])
        ])
      );
    } else {
      steerNodes.push(el('div', { className: 'steer-foot' }, [
        el('span', { className: 'steer-hint', textContent: 'Enable replying to steer this thread directly from Desk.' }),
        el('button', { type: 'button', className: 'btn-primary', textContent: 'Enable replies', onclick: function () { openPairModal(''); } })
      ]));
    }

    return el('aside', { className: 'drawer', id: 'selected-drawer' }, [
      el('div', { className: 'drawer-head' }, [
        el('div', { className: 'drawer-crumb-row' }, [
          el('div', { className: 'scope-row' }, [
            el('span', { className: 'client-tag', textContent: t.workgroupName }),
            el('span', { className: 'chan-label', textContent: (t.channelName || 'DM') + ' · ' + t.platform })
          ]),
          el('span', { className: 'age', textContent: relAge(t.waitingSince || t.lastActiveAt) })
        ]),
        el('div', { className: 'drawer-title', textContent: t.title }),
        el('div', { className: 'drawer-actions' }, headActions)
      ]),
      el('div', { className: 'drawer-body' }, bodyItems),
      el('div', { className: 'steer-box' }, steerNodes)
    ]);
  }

  function render() {
    var active = document.activeElement;
    var activeId = active && active.id ? active.id : null;
    var selStart = active && typeof active.selectionStart === 'number' ? active.selectionStart : null;
    var selEnd = active && typeof active.selectionEnd === 'number' ? active.selectionEnd : null;
    captureLiveDraft();

    var root = document.getElementById('app');
    root.textContent = '';

    var totalActive = state.counts.waiting_on_you + state.counts.ready_to_review + state.counts.half_baked + state.counts.in_flight;
    var wgTabs = [
      el('button', {
        type: 'button',
        className: 'client-tab' + (state.workgroup === '' ? ' active' : ''),
        onclick: function () { state.workgroup = ''; state.channel = ''; void fetchDesk(); }
      }, ['All ', el('span', { className: 'tab-count', textContent: String(totalActive) })])
    ];
    state.workgroups.forEach(function (w) {
      wgTabs.push(el('button', {
        type: 'button',
        className: 'client-tab' + (state.workgroup === w.id ? ' active' : ''),
        onclick: function () { state.workgroup = w.id; state.channel = ''; void fetchDesk(); }
      }, [w.name]));
    });

    var searchEl = el('input', {
      className: 'search-input',
      id: 'desk-search',
      placeholder: 'Filter threads, PRs, agents… (/)',
      value: state.q,
      onkeydown: function (ev) {
        if (ev.key === 'Enter') { state.q = searchEl.value; void fetchDesk(); }
      }
    });
    var searchTimer = null;
    searchEl.addEventListener('input', function () {
      state.q = searchEl.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () { void fetchDesk(); }, 300);
    });

    var topbar = el('header', { className: 'topbar' }, [
      el('div', { className: 'topbar-left' }, [
        el('div', { className: 'brand' }, [
          el('div', { className: 'brand-mark', textContent: '▤' }),
          el('span', { className: 'brand-name', textContent: 'Finish-Line Desk' }),
          el('span', { className: 'brand-sub', textContent: '/desk' })
        ]),
        el('nav', { className: 'client-tabs', 'aria-label': 'Workgroup scope' }, wgTabs)
      ]),
      el('div', { className: 'topbar-right' }, [
        searchEl,
        el('button', {
          type: 'button',
          className: 'btn-ghost' + (state.include === 'snoozed' ? ' active' : ''),
          onclick: function () { state.include = state.include === 'snoozed' ? 'active' : 'snoozed'; void fetchDesk(); }
        }, ['Snoozed ', el('span', { className: 'tab-count', textContent: String(state.counts.snoozed) })]),
        el('button', {
          type: 'button',
          className: 'btn-ghost' + (state.include === 'done' ? ' active' : ''),
          onclick: function () { state.include = state.include === 'done' ? 'active' : 'done'; void fetchDesk(); }
        }, ['Done ', el('span', { className: 'tab-count', textContent: String(state.counts.done) })]),
        el('button', {
          type: 'button', className: 'btn-ghost', textContent: '+ Pair',
          onclick: function () { openPairModal(''); }
        })
      ])
    ]);

    var chanSelect = el('select', {
      className: 'filter-select',
      onchange: function () { state.channel = chanSelect.value; void fetchDesk(); }
    }, [el('option', { value: '', textContent: 'Channel: All' })].concat(
      state.channels.map(function (c) {
        return el('option', { value: c.id, selected: state.channel === c.id, textContent: (c.name || c.id) + ' (' + c.platform + ')' });
      })
    ));

    var agentSelect = el('select', {
      className: 'filter-select',
      onchange: function () { state.agent = agentSelect.value; void fetchDesk(); }
    }, [el('option', { value: '', textContent: 'Agent: All' })].concat(
      state.agents.map(function (a) {
        return el('option', { value: a, selected: state.agent === a, textContent: a });
      })
    ));

    var pulseBar = el('section', { className: 'pulse-bar' }, [
      el('div', { className: 'pulse-metrics' }, [
        el('span', { className: 'pulse-item' }, [el('span', { className: 'dot dot-action' }), el('strong', { textContent: String(state.counts.waiting_on_you) }), ' waiting on you']),
        el('span', { className: 'pulse-item' }, [el('span', { className: 'dot dot-emerald' }), el('strong', { textContent: String(state.counts.ready_to_review) }), ' ready to review / ship']),
        el('span', { className: 'pulse-item' }, [el('span', { className: 'dot dot-muted' }), el('strong', { textContent: String(state.counts.half_baked) }), ' half-baked']),
        el('span', { className: 'pulse-item' }, [el('span', { className: 'dot dot-success' }), el('strong', { textContent: String(state.counts.in_flight) }), ' in flight'])
      ]),
      el('div', { className: 'pulse-filters' }, [
        chanSelect,
        agentSelect,
        el('button', {
          type: 'button', className: 'filter-toggle', role: 'switch',
          'aria-checked': state.hideCron ? 'true' : 'false',
          onclick: function () { state.hideCron = !state.hideCron; void fetchDesk(); }
        }, [
          el('span', { className: 'toggle-track' }, [el('span', { className: 'toggle-knob' })]),
          el('span', { textContent: 'Hide cron (' + state.hiddenCronCount + ')' })
        ])
      ])
    ]);

    var mainContent;
    if (state.pairings.length === 0) {
      mainContent = el('main', { className: 'workspace' }, [
        el('div', { className: 'onboard-card' }, [
          el('div', { className: 'modal-title', textContent: 'Connect your first workspace' }),
          el('div', { className: 'card-reason', textContent: 'Ask any agent in Slack or Discord to run ncl mobile pair, then paste the one-time /pair#... link below. You can pair multiple workspaces (e.g. work Slack + personal Discord) into one unified view.' }),
          el('button', { type: 'button', className: 'btn-primary', textContent: '+ Pair workspace', onclick: function () { openPairModal(''); } })
        ]),
        renderDrawer()
      ]);
    } else if (state.include !== 'active') {
      mainContent = el('main', { className: 'workspace' }, [
        el('div', { className: 'board triage-list' },
          state.threads.length === 0
            ? [el('div', { className: 'lane-empty', textContent: 'No ' + state.include + ' threads.' })]
            : state.threads.map(renderCard)
        ),
        renderDrawer()
      ]);
    } else {
      var laneDefs = [
        { id: 'waiting_on_you', title: 'Waiting on You', hint: 'Approvals & asks · oldest first', dot: 'dot-action' },
        { id: 'ready_to_review', title: 'Ready to Review / Ship', hint: 'Built by agents, not yet shipped', dot: 'dot-emerald' },
        { id: 'half_baked', title: 'Half-Baked', hint: 'Started & stalled, open PRs, unclosed', dot: 'dot-muted' },
        { id: 'in_flight', title: 'In Flight', hint: 'Containers actively executing now', dot: 'dot-success' }
      ];
      mainContent = el('main', { className: 'workspace' }, [
        el('div', { className: 'board' }, laneDefs.map(function (lane) {
          var items = state.threads.filter(function (t) { return t.lane === lane.id; });
          return el('section', { className: 'lane' }, [
            el('div', { className: 'lane-head' }, [
              el('div', { className: 'lane-title-wrap' }, [
                el('span', { className: 'dot ' + lane.dot }),
                el('h2', { className: 'lane-title', textContent: lane.title })
              ]),
              el('span', { className: 'lane-count', textContent: String(items.length) })
            ]),
            el('div', { className: 'lane-hint', textContent: lane.hint })
          ].concat(items.length === 0 ? [el('div', { className: 'lane-empty', textContent: 'All clear' })] : items.map(renderCard)));
        })),
        renderDrawer()
      ]);
    }

    var pairedNames = state.pairings.map(function (p) { return (p.label || p.userName) + ' (' + p.platform + ')'; }).join(' · ');
    var footer = el('footer', { className: 'statusbar' }, [
      el('div', { className: 'status-group' }, [
        el('span', { className: 'status-ok', textContent: state.lastSyncedAt ? ('● Live · synced ' + relAge(state.lastSyncedAt.toISOString()) + ' ago') : '● Ready' }),
        pairedNames && el('span', { textContent: 'Paired: ' + pairedNames })
      ]),
      el('div', { className: 'status-group' }, [
        el('span', { textContent: state.statusNote || 'Per-user scope · Auto-reopens on new activity' })
      ])
    ]);

    root.appendChild(el('div', { className: 'shell' }, [topbar, pulseBar, mainContent, footer]));

    if (activeId === 'desk-steer-input' || activeId === 'desk-search') {
      var nextActive = document.getElementById(activeId);
      if (nextActive && typeof nextActive.focus === 'function') {
        nextActive.focus();
        if (selStart !== null && selEnd !== null && typeof nextActive.setSelectionRange === 'function') {
          try { nextActive.setSelectionRange(selStart, selEnd); } catch (e) {}
        }
      }
    }
  }

  document.addEventListener('keydown', function (ev) {
    if (ev.key === '/' && document.activeElement && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
      ev.preventDefault();
      var box = document.getElementById('desk-search');
      if (box) box.focus();
    }
  });

  render();
  void (async function () {
    await loadSession();
    await fetchDesk();
  })();
  setInterval(function () {
    if (!document.hidden && state.pairings.length > 0) void fetchDesk();
  }, POLL_MS);
})();
`;

export const DESK_PAGE = {
  csp: `default-src 'none'; script-src ${inlineHash(DESK_SCRIPT)}; style-src ${inlineHash(DESK_STYLE)}; img-src 'self' blob: data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Finish-Line Desk — Anderton</title>
<style>${DESK_STYLE}</style>
</head>
<body>
<div id="app"></div>
<script>${DESK_SCRIPT}</script>
</body>
</html>
`,
};
