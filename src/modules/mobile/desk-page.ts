import { inlineHash } from './pair-page.js';

const PHONE_MAX_WIDTH_PX = 720;

const DESK_STYLE = `
  :root, [data-theme="obsidian"] {
    --bg: #0b0d12;
    --panel: #11141c;
    --surface: #171b26;
    --surface-hover: #1d2230;
    --surface-active: #212738;
    --border: rgba(255, 255, 255, 0.08);
    --border-soft: rgba(255, 255, 255, 0.05);
    --border-hi: rgba(255, 255, 255, 0.16);
    --fg: #eef1f7;
    --fg-2: #b4bdd0;
    --muted: #78829a;
    --accent: #6e7bf2;
    --accent-soft: rgba(110, 123, 242, 0.16);
    --accent-ring: rgba(110, 123, 242, 0.42);
    --accent-on: #ffffff;
    --action: #f59e0b;
    --action-soft: rgba(245, 158, 11, 0.14);
    --action-border: rgba(245, 158, 11, 0.34);
    --emerald: #22c55e;
    --emerald-soft: rgba(34, 197, 94, 0.13);
    --emerald-border: rgba(34, 197, 94, 0.3);
    --flight: #38bdf8;
    --flight-soft: rgba(56, 189, 248, 0.13);
    --flight-border: rgba(56, 189, 248, 0.3);
    --half: #94a3b8;
    --half-soft: rgba(148, 163, 184, 0.12);
    --danger: #f87171;
    --danger-soft: rgba(248, 113, 113, 0.14);
    --shadow-elev: 0 18px 44px rgba(0, 0, 0, 0.48);
    --shadow-card: 0 4px 14px rgba(0, 0, 0, 0.24);
    color-scheme: dark;
  }
  [data-theme="tokyo"] {
    --bg: #16161e;
    --panel: #1a1b26;
    --surface: #222536;
    --surface-hover: #282c42;
    --surface-active: #2e334d;
    --border: rgba(169, 177, 214, 0.12);
    --border-soft: rgba(169, 177, 214, 0.06);
    --border-hi: rgba(122, 162, 247, 0.34);
    --fg: #c0caf5;
    --fg-2: #9aa5ce;
    --muted: #6c759e;
    --accent: #7aa2f7;
    --accent-soft: rgba(122, 162, 247, 0.16);
    --accent-ring: rgba(122, 162, 247, 0.45);
    --accent-on: #15161e;
    --action: #e0af68;
    --action-soft: rgba(224, 175, 104, 0.14);
    --action-border: rgba(224, 175, 104, 0.34);
    --emerald: #9ece6a;
    --emerald-soft: rgba(158, 206, 106, 0.14);
    --emerald-border: rgba(158, 206, 106, 0.32);
    --flight: #7dcfff;
    --flight-soft: rgba(125, 207, 255, 0.14);
    --flight-border: rgba(125, 207, 255, 0.32);
    --half: #bb9af7;
    --half-soft: rgba(187, 154, 247, 0.12);
    --danger: #f7768e;
    --danger-soft: rgba(247, 118, 142, 0.15);
    --shadow-elev: 0 18px 46px rgba(10, 11, 18, 0.56);
    --shadow-card: 0 4px 14px rgba(10, 11, 18, 0.28);
    color-scheme: dark;
  }
  [data-theme="vesper"] {
    --bg: #101010;
    --panel: #151515;
    --surface: #1c1c1c;
    --surface-hover: #242424;
    --surface-active: #2a2621;
    --border: rgba(255, 255, 255, 0.08);
    --border-soft: rgba(255, 255, 255, 0.045);
    --border-hi: rgba(255, 199, 153, 0.34);
    --fg: #f3f1ed;
    --fg-2: #b8b3ab;
    --muted: #827c74;
    --accent: #ffc799;
    --accent-soft: rgba(255, 199, 153, 0.14);
    --accent-ring: rgba(255, 199, 153, 0.42);
    --accent-on: #14110e;
    --action: #ffb86c;
    --action-soft: rgba(255, 184, 108, 0.14);
    --action-border: rgba(255, 184, 108, 0.34);
    --emerald: #99ffe4;
    --emerald-soft: rgba(153, 255, 228, 0.12);
    --emerald-border: rgba(153, 255, 228, 0.28);
    --flight: #b8a9ff;
    --flight-soft: rgba(184, 169, 255, 0.13);
    --flight-border: rgba(184, 169, 255, 0.3);
    --half: #9e978e;
    --half-soft: rgba(158, 151, 142, 0.12);
    --danger: #ff8080;
    --danger-soft: rgba(255, 128, 128, 0.14);
    --shadow-elev: 0 20px 48px rgba(0, 0, 0, 0.62);
    --shadow-card: 0 4px 14px rgba(0, 0, 0, 0.34);
    color-scheme: dark;
  }
  [data-theme="daylight"] {
    --bg: #f5f4f0;
    --panel: #ffffff;
    --surface: #f8f7f4;
    --surface-hover: #efede7;
    --surface-active: #e8e7f8;
    --border: rgba(15, 23, 42, 0.09);
    --border-soft: rgba(15, 23, 42, 0.055);
    --border-hi: rgba(67, 56, 202, 0.3);
    --fg: #14171f;
    --fg-2: #434b5c;
    --muted: #6c7486;
    --accent: #4f46e5;
    --accent-soft: rgba(79, 70, 229, 0.1);
    --accent-ring: rgba(79, 70, 229, 0.32);
    --accent-on: #ffffff;
    --action: #b45309;
    --action-soft: rgba(217, 119, 6, 0.11);
    --action-border: rgba(217, 119, 6, 0.32);
    --emerald: #047857;
    --emerald-soft: rgba(5, 150, 105, 0.11);
    --emerald-border: rgba(5, 150, 105, 0.28);
    --flight: #0369a1;
    --flight-soft: rgba(2, 132, 199, 0.1);
    --flight-border: rgba(2, 132, 199, 0.28);
    --half: #64748b;
    --half-soft: rgba(100, 116, 139, 0.1);
    --danger: #dc2626;
    --danger-soft: rgba(220, 38, 38, 0.1);
    --shadow-elev: 0 18px 40px rgba(15, 23, 42, 0.14);
    --shadow-card: 0 2px 8px rgba(15, 23, 42, 0.06);
    color-scheme: light;
  }

  :root {
    --font-sans: 'Inter', -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Roboto, sans-serif;
    --font-mono: 'JetBrains Mono', ui-monospace, 'SF Mono', Menlo, Monaco, Consolas, monospace;
    --ease-out: cubic-bezier(0.16, 1, 0.3, 1);
    --radius-sm: 7px;
    --radius-md: 11px;
    --radius-lg: 14px;
    --radius-pill: 999px;
  }

  * { box-sizing: border-box; margin: 0; padding: 0; }
  ::selection { background: var(--accent-soft); color: var(--fg); }
  html, body { height: 100%; }
  body {
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font-sans);
    font-size: 13px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
    font-variant-numeric: tabular-nums;
    caret-color: var(--accent);
    overflow: hidden;
  }
  button, input, textarea, select { font: inherit; color: inherit; }
  button { cursor: pointer; background: none; border: none; }
  button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible, a:focus-visible {
    outline: 2px solid var(--accent-ring);
    outline-offset: 2px;
  }
  a { color: inherit; text-decoration: none; }
  [hidden] { display: none !important; }

  * { scrollbar-width: thin; scrollbar-color: var(--border-hi) transparent; }
  ::-webkit-scrollbar { width: 6px; height: 6px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: var(--border-hi); border-radius: 999px; }

  .ico { width: 14px; height: 14px; flex-shrink: 0; display: inline-block; vertical-align: -2px; }
  .ico-sm { width: 12px; height: 12px; }
  .ico-lg { width: 16px; height: 16px; }

  @keyframes livePulse {
    0% { transform: scale(1); opacity: 0.72; }
    70% { transform: scale(2.1); opacity: 0; }
    100% { transform: scale(2.1); opacity: 0; }
  }
  @keyframes fadeSlideIn {
    from { opacity: 0; transform: translateY(4px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes cardOut {
    to { opacity: 0; transform: translateX(12px) scale(0.98); }
  }

  .shell {
    display: grid;
    grid-template-rows: 52px auto minmax(0, 1fr) 30px;
    height: 100vh;
    width: 100%;
    overflow: hidden;
  }

  .topbar {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 0 16px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
  }
  .topbar-left { display: flex; align-items: center; gap: 12px; min-width: 0; overflow-x: auto; }
  .brand { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
  .brand-mark {
    width: 26px; height: 26px; border-radius: 8px;
    background: var(--accent-soft);
    border: 1px solid var(--border-hi);
    color: var(--accent);
    display: grid; place-items: center;
  }
  .brand-name { font-size: 13.5px; font-weight: 650; letter-spacing: -0.02em; }
  .client-tabs { display: flex; align-items: center; gap: 3px; }
  .client-tab {
    display: inline-flex; align-items: center; gap: 6px;
    height: 28px; padding: 0 10px;
    border-radius: var(--radius-sm);
    font-size: 12.5px; font-weight: 520;
    color: var(--fg-2);
    border: 1px solid transparent;
    white-space: nowrap;
    transition: background 140ms var(--ease-out), color 140ms ease, border-color 140ms ease, transform 120ms var(--ease-out);
  }
  .client-tab:hover { background: var(--surface-hover); color: var(--fg); }
  .client-tab:active { transform: scale(0.98); }
  .client-tab.active {
    background: var(--surface);
    color: var(--fg);
    border-color: var(--border-hi);
    box-shadow: var(--shadow-card);
  }
  .tab-count {
    font-family: var(--font-mono); font-size: 10.5px;
    padding: 1px 5px; border-radius: var(--radius-pill);
    background: var(--surface-hover); color: var(--muted);
  }
  .client-tab.active .tab-count { background: var(--accent-soft); color: var(--accent); }

  .topbar-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  .search-wrap {
    position: relative; display: flex; align-items: center;
  }
  .search-wrap .ico {
    position: absolute; left: 9px; color: var(--muted); pointer-events: none;
  }
  .search-input {
    width: 224px; height: 30px; padding: 0 10px 0 29px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--fg); font-size: 12.5px; outline: none;
    transition: border-color 150ms ease, width 180ms var(--ease-out), box-shadow 150ms ease;
  }
  .search-input::placeholder { color: var(--muted); }
  .search-input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); width: 256px; }

  .seg-group {
    display: inline-flex; align-items: center;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 2px; gap: 2px;
  }
  .seg-btn {
    display: inline-flex; align-items: center; gap: 5px;
    height: 24px; padding: 0 8px;
    border-radius: 5px;
    font-size: 11.5px; font-weight: 540; color: var(--muted);
    transition: background 140ms ease, color 140ms ease;
  }
  .seg-btn:hover { color: var(--fg); }
  .seg-btn.active { background: var(--surface-active); color: var(--fg); }

  .btn-ghost {
    display: inline-flex; align-items: center; gap: 5px;
    height: 30px; padding: 0 10px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--fg-2); font-size: 12px; font-weight: 540;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, transform 120ms var(--ease-out);
  }
  .btn-ghost:hover { background: var(--surface-hover); color: var(--fg); border-color: var(--border-hi); }
  .btn-ghost:active { transform: scale(0.98); }
  .btn-ghost.active { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }

  .theme-select {
    height: 30px; padding: 0 8px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--fg-2); font-size: 12px; font-weight: 520;
    cursor: pointer; outline: none;
  }
  .theme-select:hover { border-color: var(--border-hi); color: var(--fg); }

  .pulse-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 7px 16px;
    background: var(--bg);
    border-bottom: 1px solid var(--border-soft);
    flex-wrap: wrap;
  }
  .pulse-metrics { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .pulse-pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 3px 9px; border-radius: var(--radius-pill);
    background: var(--panel); border: 1px solid var(--border);
    font-size: 11.5px; color: var(--fg-2);
    transition: border-color 140ms ease, background 140ms ease, transform 120ms var(--ease-out);
  }
  .pulse-pill:hover { border-color: var(--border-hi); color: var(--fg); }
  .pulse-pill.active { border-color: var(--accent); background: var(--accent-soft); color: var(--fg); }
  .pulse-pill strong { font-family: var(--font-mono); font-size: 11.5px; font-weight: 650; color: var(--fg); }

  .dot-wrap { position: relative; width: 8px; height: 8px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
  .dot { width: 7px; height: 7px; border-radius: 999px; display: inline-block; flex-shrink: 0; }
  .dot-action { background: var(--action); }
  .dot-emerald { background: var(--emerald); }
  .dot-muted { background: var(--half); }
  .dot-flight { background: var(--flight); }
  .dot-pulse::after {
    content: ''; position: absolute; inset: 0; border-radius: 999px;
    background: var(--flight);
    animation: livePulse 1.6s cubic-bezier(0.16, 1, 0.3, 1) 2;
    will-change: transform, opacity;
  }

  .pulse-filters { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .filter-select {
    height: 26px; padding: 0 8px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--panel);
    color: var(--fg-2); font-size: 12px; outline: none;
  }
  .filter-select:hover { border-color: var(--border-hi); color: var(--fg); }
  .filter-toggle {
    display: inline-flex; align-items: center; gap: 6px;
    height: 26px; padding: 0 9px;
    border-radius: var(--radius-pill);
    border: 1px solid var(--border);
    background: var(--panel);
    color: var(--fg-2); font-size: 11.5px; font-weight: 520;
    transition: border-color 140ms ease, color 140ms ease;
  }
  .filter-toggle:hover { border-color: var(--border-hi); color: var(--fg); }
  .toggle-track {
    width: 22px; height: 12px; border-radius: var(--radius-pill);
    background: var(--border-hi);
    display: inline-flex; align-items: center; padding: 2px;
    transition: background 150ms var(--ease-out);
  }
  .filter-toggle[aria-checked="true"] .toggle-track { background: var(--accent); }
  .toggle-knob {
    width: 8px; height: 8px; border-radius: 999px;
    background: var(--accent-on);
    transform: translateX(0);
    transition: transform 150ms var(--ease-out);
  }
  .filter-toggle[aria-checked="true"] .toggle-knob { transform: translateX(10px); }

  .workspace {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 460px;
    min-height: 0; height: 100%; overflow: hidden;
  }

  /* Queue (Inbox) layout */
  .queue-pane {
    overflow-y: auto; padding: 14px 18px 28px;
    display: flex; flex-direction: column; gap: 16px;
    min-height: 0;
  }
  .shelf {
    display: flex; flex-direction: column; gap: 6px;
  }
  .shelf-head {
    display: flex; align-items: center; justify-content: space-between;
    padding: 4px 6px; border-radius: var(--radius-sm);
    user-select: none;
    transition: background 120ms ease;
  }
  .shelf-head:hover { background: var(--panel); }
  .shelf-head-left { display: flex; align-items: center; gap: 8px; }
  .shelf-title { font-size: 12.5px; font-weight: 630; letter-spacing: -0.01em; color: var(--fg); }
  .shelf-hint { font-size: 11.5px; color: var(--muted); }
  .shelf-count {
    font-family: var(--font-mono); font-size: 11px;
    padding: 1px 7px; border-radius: var(--radius-pill);
    background: var(--panel); border: 1px solid var(--border); color: var(--fg-2);
  }
  .shelf-list { display: flex; flex-direction: column; gap: 6px; }
  .shelf-chevron { transition: transform 160ms var(--ease-out); color: var(--muted); }
  .shelf.collapsed .shelf-chevron { transform: rotate(-90deg); }

  .qrow {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 10px 12px;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 10px;
    align-items: center;
    cursor: pointer;
    transition: transform 140ms var(--ease-out), border-color 140ms ease, background 140ms ease, box-shadow 140ms ease;
  }
  .qrow:hover { background: var(--surface); border-color: var(--border-hi); transform: translateY(-1px); box-shadow: var(--shadow-card); }
  .qrow.selected { background: var(--surface-active); border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent-soft); }
  .qrow.lane-waiting_on_you { border-color: var(--action-border); }
  .qrow.lane-waiting_on_you.selected { border-color: var(--accent); }
  .qrow.exiting { animation: cardOut 180ms var(--ease-out) forwards; pointer-events: none; }

  .qrow-main { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .qrow-top { display: flex; align-items: center; gap: 7px; min-width: 0; }
  .qrow-title {
    font-size: 13.5px; font-weight: 590; letter-spacing: -0.01em; color: var(--fg);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .qrow-reason {
    font-size: 12px; color: var(--fg-2);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .qrow-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .qrow-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  .quick-actions { display: inline-flex; align-items: center; gap: 4px; opacity: 0.72; transition: opacity 140ms ease; }
  .qrow:hover .quick-actions, .qrow.selected .quick-actions, .card:hover .quick-actions, .card.selected .quick-actions { opacity: 1; }
  .icon-btn {
    width: 26px; height: 26px; border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--fg-2);
    display: inline-grid; place-items: center;
    transition: background 120ms ease, color 120ms ease, border-color 120ms ease, transform 100ms var(--ease-out);
  }
  .icon-btn:hover { background: var(--surface-hover); color: var(--fg); border-color: var(--border-hi); }
  .icon-btn:active { transform: scale(0.94); }
  .icon-btn.ok:hover { color: var(--emerald); border-color: var(--emerald-border); background: var(--emerald-soft); }

  /* Board (4-column Kanban) layout */
  .board {
    display: grid; grid-template-columns: repeat(4, minmax(220px, 1fr));
    gap: 10px; padding: 12px 14px;
    overflow: auto; min-height: 0; align-items: start;
  }
  .lane {
    display: flex; flex-direction: column; gap: 7px;
    min-height: 0; max-height: 100%; overflow-y: auto;
    padding: 8px; border-radius: var(--radius-lg);
    background: var(--panel); border: 1px solid var(--border-soft);
  }
  .lane-head { display: flex; align-items: center; justify-content: space-between; padding: 2px 3px; }
  .lane-title-wrap { display: flex; align-items: center; gap: 7px; }
  .lane-title { font-size: 12px; font-weight: 640; letter-spacing: -0.01em; }
  .lane-count {
    font-family: var(--font-mono); font-size: 10.5px; color: var(--fg-2);
    padding: 1px 6px; border-radius: var(--radius-pill);
    background: var(--surface); border: 1px solid var(--border);
  }
  .lane-hint { font-size: 11px; color: var(--muted); padding: 0 3px 4px; }
  .lane-empty {
    border: 1px dashed var(--border); border-radius: var(--radius-md);
    padding: 18px 12px; text-align: center; color: var(--muted); font-size: 12px;
  }

  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 10px 11px;
    display: flex; flex-direction: column; gap: 7px;
    cursor: pointer;
    transition: transform 140ms var(--ease-out), border-color 140ms ease, background 140ms ease, box-shadow 140ms ease;
  }
  .card:hover { background: var(--surface-hover); border-color: var(--border-hi); transform: translateY(-1px); box-shadow: var(--shadow-card); }
  .card.selected { background: var(--surface-active); border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent-soft); }
  .card.lane-waiting_on_you { border-color: var(--action-border); }
  .card.lane-waiting_on_you.selected { border-color: var(--accent); }
  .card.exiting { animation: cardOut 180ms var(--ease-out) forwards; pointer-events: none; }

  .card-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .scope-row { display: flex; align-items: center; gap: 5px; min-width: 0; }
  .client-tag {
    font-size: 10.5px; font-weight: 600;
    padding: 1px 6px; border-radius: 5px;
    background: var(--accent-soft); color: var(--accent);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 128px;
  }
  .chan-label {
    display: inline-flex; align-items: center; gap: 4px;
    font-family: var(--font-mono); font-size: 10.5px; color: var(--muted);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 140px;
  }
  .age { font-family: var(--font-mono); font-size: 10.5px; color: var(--muted); flex-shrink: 0; }
  .card-title { font-size: 13px; font-weight: 590; line-height: 1.32; color: var(--fg); letter-spacing: -0.01em; }
  .card-reason { font-size: 11.5px; color: var(--fg-2); line-height: 1.38; }
  .card-chips { display: flex; flex-wrap: wrap; gap: 4px; }
  .chip {
    display: inline-flex; align-items: center; gap: 4px;
    font-family: var(--font-mono); font-size: 10.5px;
    padding: 2px 6px; border-radius: 5px;
    background: var(--panel); border: 1px solid var(--border); color: var(--fg-2);
  }
  .chip-action { background: var(--action-soft); border-color: var(--action-border); color: var(--action); }
  .chip-emerald { background: var(--emerald-soft); border-color: var(--emerald-border); color: var(--emerald); }
  .chip-flight { background: var(--flight-soft); border-color: var(--flight-border); color: var(--flight); }
  .card-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding-top: 2px; }
  .agent-list { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
  .agent-pill {
    display: inline-flex; align-items: center; gap: 4px;
    font-size: 11px; color: var(--fg-2);
    padding: 1px 7px; border-radius: var(--radius-pill);
    background: var(--panel); border: 1px solid var(--border);
  }
  .agent-pill.running { border-color: var(--flight-border); color: var(--flight); background: var(--flight-soft); }

  /* Inspector Drawer */
  .drawer {
    background: var(--panel);
    border-left: 1px solid var(--border);
    display: grid; grid-template-rows: auto minmax(0, 1fr) auto;
    height: 100%; min-height: 0; overflow: hidden;
  }
  .drawer-empty {
    grid-row: 1 / -1; display: flex; flex-direction: column;
    align-items: center; justify-content: center; gap: 10px;
    padding: 32px; text-align: center; color: var(--muted);
  }
  .drawer-empty-ico {
    width: 42px; height: 42px; border-radius: 12px;
    background: var(--surface); border: 1px solid var(--border);
    display: grid; place-items: center; color: var(--fg-2);
  }
  .drawer-head {
    padding: 12px 16px; border-bottom: 1px solid var(--border-soft);
    display: flex; flex-direction: column; gap: 8px;
  }
  .drawer-crumb-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .drawer-back { display: none; }
  .drawer-title { font-size: 15px; font-weight: 620; line-height: 1.3; letter-spacing: -0.015em; color: var(--fg); }
  .drawer-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .btn-primary {
    display: inline-flex; align-items: center; gap: 6px;
    height: 29px; padding: 0 12px;
    border-radius: var(--radius-sm);
    background: var(--accent); color: var(--accent-on);
    font-size: 12px; font-weight: 600;
    transition: opacity 120ms ease, transform 120ms var(--ease-out);
  }
  .btn-primary:hover { opacity: 0.92; }
  .btn-primary:active { transform: scale(0.98); }
  .btn-subtle {
    display: inline-flex; align-items: center; gap: 5px;
    height: 29px; padding: 0 10px;
    border-radius: var(--radius-sm);
    background: var(--surface); border: 1px solid var(--border);
    color: var(--fg-2); font-size: 12px; font-weight: 540;
    transition: background 120ms ease, color 120ms ease, border-color 120ms ease, transform 120ms var(--ease-out);
  }
  .btn-subtle:hover { background: var(--surface-hover); color: var(--fg); border-color: var(--border-hi); }
  .btn-subtle:active { transform: scale(0.98); }
  .btn-danger {
    display: inline-flex; align-items: center; gap: 5px;
    height: 29px; padding: 0 10px;
    border-radius: var(--radius-sm);
    background: var(--danger-soft); border: 1px solid rgba(248, 113, 113, 0.3);
    color: var(--danger); font-size: 12px; font-weight: 560;
  }

  .drawer-body {
    overflow-y: auto; padding: 12px 16px 18px;
    display: flex; flex-direction: column; gap: 14px; min-height: 0;
  }
  .gate-banner {
    background: var(--action-soft); border: 1px solid var(--action-border);
    border-radius: var(--radius-md); padding: 9px 11px;
    display: flex; flex-direction: column; gap: 3px;
  }
  .gate-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; font-weight: 600; color: var(--action); }
  .gate-sub { font-size: 12px; color: var(--fg); line-height: 1.4; }
  .section-label {
    font-size: 11px; font-weight: 600; color: var(--muted);
    margin-bottom: 6px; display: flex; align-items: center; justify-content: space-between;
  }
  .section-label-left { display: inline-flex; align-items: center; gap: 5px; }
  .check-list { display: flex; flex-direction: column; gap: 5px; }
  .check-item {
    display: flex; align-items: flex-start; gap: 8px;
    font-size: 12px; color: var(--fg-2);
    padding: 6px 9px; border-radius: var(--radius-sm);
    background: var(--surface); border: 1px solid var(--border-soft);
  }
  .check-item.done { color: var(--muted); text-decoration: line-through; }
  .check-item.waiting { border-color: var(--action-border); background: var(--action-soft); color: var(--fg); }

  .pr-list { display: flex; flex-direction: column; gap: 5px; }
  .pr-row {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 7px 10px; border-radius: var(--radius-sm);
    background: var(--surface); border: 1px solid var(--border);
    font-size: 12px; transition: border-color 140ms ease, background 140ms ease;
  }
  .pr-row:hover { border-color: var(--border-hi); background: var(--surface-hover); }
  .pr-id { font-family: var(--font-mono); font-size: 11px; color: var(--accent); flex-shrink: 0; }
  .pr-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .artifact-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
  .artifact-card {
    display: flex; align-items: center; gap: 8px;
    padding: 8px 10px; border-radius: var(--radius-sm);
    background: var(--surface); border: 1px solid var(--border);
    transition: border-color 140ms ease, background 140ms ease;
    text-align: left;
  }
  .artifact-card:hover { border-color: var(--border-hi); background: var(--surface-hover); }
  .artifact-meta { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .artifact-name { font-size: 12px; font-weight: 560; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .artifact-sub { font-family: var(--font-mono); font-size: 10.5px; color: var(--muted); }

  .msg-list { display: flex; flex-direction: column; gap: 7px; }
  .msg {
    padding: 9px 11px; border-radius: var(--radius-md);
    background: var(--surface); border: 1px solid var(--border-soft);
    display: flex; flex-direction: column; gap: 4px;
    animation: fadeSlideIn 160ms var(--ease-out);
  }
  .msg.human { background: var(--accent-soft); border-color: var(--border-hi); }
  .msg-head { display: flex; align-items: center; justify-content: space-between; font-size: 11px; color: var(--muted); }
  .msg-author { font-weight: 600; color: var(--fg); }
  .msg-text { font-size: 12.5px; color: var(--fg); white-space: pre-wrap; word-break: break-word; line-height: 1.5; max-width: 68ch; }

  .steer-box {
    border-top: 1px solid var(--border);
    padding: 10px 14px 12px;
    background: var(--panel);
    display: flex; flex-direction: column; gap: 8px;
  }
  .steer-input {
    width: 100%; min-height: 60px; max-height: 140px; resize: vertical;
    padding: 9px 11px; border-radius: var(--radius-md);
    background: var(--surface); border: 1px solid var(--border);
    color: var(--fg); font-size: 12.5px; outline: none;
    transition: border-color 140ms ease, box-shadow 140ms ease;
  }
  .steer-input::placeholder { color: var(--muted); }
  .steer-input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
  .steer-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .steer-status { font-size: 11.5px; color: var(--muted); display: inline-flex; align-items: center; gap: 5px; }
  .steer-status.ok { color: var(--emerald); }
  .steer-status.err { color: var(--danger); }

  .statusbar {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 0 16px;
    background: var(--panel); border-top: 1px solid var(--border-soft);
    font-family: var(--font-mono); font-size: 11px; color: var(--muted);
  }
  .status-group { display: flex; align-items: center; gap: 12px; min-width: 0; overflow: hidden; white-space: nowrap; }
  .status-ok { color: var(--emerald); display: inline-flex; align-items: center; gap: 5px; }

  .modal-backdrop {
    position: fixed; inset: 0; background: rgba(0, 0, 0, 0.62);
    backdrop-filter: blur(4px);
    display: grid; place-items: center; z-index: 40; padding: 16px;
    animation: fadeSlideIn 140ms var(--ease-out);
  }
  .modal {
    width: 100%; max-width: 470px; max-height: 86vh; overflow-y: auto;
    background: var(--panel); border: 1px solid var(--border-hi);
    border-radius: var(--radius-lg); padding: 18px 20px;
    box-shadow: var(--shadow-elev);
    display: flex; flex-direction: column; gap: 14px;
  }
  .modal-wide { max-width: 820px; }
  .modal-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .modal-title { font-size: 15px; font-weight: 630; letter-spacing: -0.015em; }
  .field-row { display: flex; flex-direction: column; gap: 6px; }
  .field-label { font-size: 12px; font-weight: 560; color: var(--fg-2); }
  .field-input {
    height: 35px; padding: 0 11px; border-radius: var(--radius-sm);
    background: var(--surface); border: 1px solid var(--border);
    color: var(--fg); font-size: 12.5px; outline: none;
  }
  .field-input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
  .pair-list { display: flex; flex-direction: column; gap: 7px; }
  .pair-row {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 9px 11px; border-radius: var(--radius-md);
    background: var(--surface); border: 1px solid var(--border);
  }
  .pair-meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .pair-name { font-size: 12.5px; font-weight: 600; display: inline-flex; align-items: center; gap: 6px; }
  .pair-sub { font-size: 11.5px; color: var(--muted); }
  .pair-error { font-size: 12px; color: var(--danger); padding: 7px 10px; border-radius: var(--radius-sm); background: var(--danger-soft); }

  .preview-pre {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: var(--radius-md); padding: 12px;
    font-family: var(--font-mono); font-size: 12px; line-height: 1.55;
    white-space: pre-wrap; word-break: break-word; max-height: 64vh; overflow: auto;
  }
  .preview-img { max-width: 100%; max-height: 64vh; border-radius: var(--radius-md); border: 1px solid var(--border); }

  .onboard-wrap {
    display: grid; place-items: center; padding: 28px; min-height: 0; overflow-y: auto;
  }
  .onboard-card {
    max-width: 440px; width: 100%;
    padding: 24px; border-radius: var(--radius-lg);
    background: var(--panel); border: 1px solid var(--border-hi);
    box-shadow: var(--shadow-elev);
    display: flex; flex-direction: column; gap: 14px;
  }
  .onboard-steps { display: flex; flex-direction: column; gap: 8px; }
  .onboard-step {
    display: flex; align-items: flex-start; gap: 10px;
    padding: 9px 11px; border-radius: var(--radius-md);
    background: var(--surface); border: 1px solid var(--border-soft);
    font-size: 12.5px; color: var(--fg-2);
  }
  .code-chip {
    font-family: var(--font-mono); font-size: 11.5px;
    padding: 1px 6px; border-radius: 5px;
    background: var(--accent-soft); color: var(--accent);
  }

  .triage-list { padding: 14px 18px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; }

  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation-duration: 0.01ms !important; animation-iteration-count: 1 !important; transition-duration: 0.01ms !important; }
  }
  @media (max-width: 1140px) {
    body { overflow: auto; }
    .shell { height: auto; min-height: 100vh; overflow: visible; }
    .workspace { grid-template-columns: 1fr; height: auto; overflow: visible; }
    .drawer { border-left: none; border-top: 1px solid var(--border); min-height: 460px; }
    .board { grid-template-columns: repeat(2, minmax(220px, 1fr)); overflow: visible; }
  }
  @media (max-width: ${PHONE_MAX_WIDTH_PX}px) {
    html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
    .shell { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto auto minmax(0, 1fr) auto; min-height: 100vh; min-height: 100dvh; }

    .btn-primary, .btn-subtle, .btn-danger, .btn-ghost, .theme-select, .client-tab, .seg-btn,
    .search-input, .pulse-pill, .filter-select, .filter-toggle, .shelf-head, .field-input,
    .artifact-card, .pr-row { min-height: 44px; }
    .btn-primary, .btn-subtle, .btn-danger, .btn-ghost { padding: 0 14px; font-size: 13.5px; justify-content: center; }
    .search-input, .theme-select, .filter-select, .field-input, .steer-input { font-size: 16px; }

    .topbar {
      flex-wrap: wrap; gap: 8px;
      padding: max(8px, env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) 10px max(12px, env(safe-area-inset-left));
    }
    .topbar-left, .topbar-right { display: contents; }
    .brand { order: 0; flex: 1 1 auto; min-width: 0; }
    .account-btn { order: 1; }
    .client-tabs {
      order: 2; flex: 1 1 100%; min-width: 0; gap: 6px;
      overflow-x: auto; scrollbar-width: none; overscroll-behavior-x: contain;
    }
    .client-tabs::-webkit-scrollbar { display: none; }
    .client-tab { flex-shrink: 0; padding: 0 14px; font-size: 13.5px; }
    .search-wrap { order: 3; flex: 1 1 180px; min-width: 0; }
    .search-input, .search-input:focus { width: 100%; padding-left: 32px; }
    .theme-select { order: 4; flex: 0 1 auto; min-width: 0; max-width: 40%; }
    .seg-group { order: 5; flex: 1 1 120px; padding: 0; gap: 0; }
    .seg-btn { flex: 1 1 0; justify-content: center; font-size: 13.5px; border-radius: 6px; }
    .include-btn { order: 6; gap: 5px; padding: 0 10px; }
    .seg-btn .ico, .include-btn .ico { display: none; }

    .pulse-bar {
      flex-direction: column; align-items: stretch; gap: 8px;
      padding: 10px max(12px, env(safe-area-inset-right)) 10px max(12px, env(safe-area-inset-left));
    }
    .pulse-metrics { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
    .pulse-pill { border-radius: var(--radius-md); padding: 4px 10px; font-size: 12.5px; min-width: 0; }
    .pulse-filters { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
    .filter-select { width: 100%; min-width: 0; }
    .filter-toggle { grid-column: 1 / -1; justify-content: center; border-radius: var(--radius-sm); font-size: 13px; }

    .workspace { display: block; }
    .queue-pane, .triage-list { padding: 12px max(12px, env(safe-area-inset-right)) 24px max(12px, env(safe-area-inset-left)); overflow: visible; }
    .shelf-head { text-align: left; gap: 8px; }
    .shelf-head-left { flex-wrap: wrap; row-gap: 0; min-width: 0; }
    .shelf-hint { flex-basis: 100%; padding-left: 36px; }
    .qrow { grid-template-columns: minmax(0, 1fr); gap: 8px; padding: 12px; }
    .qrow-top { align-items: flex-start; }
    .qrow-top .dot-wrap { margin-top: 6px; }
    .qrow-title, .qrow-reason { white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
    .qrow-right { justify-content: space-between; padding-top: 8px; border-top: 1px solid var(--border-soft); }
    .quick-actions { opacity: 1; gap: 8px; }
    .icon-btn { width: 44px; height: 44px; }
    .scope-row { flex: 1 1 auto; }
    .chan-label { min-width: 0; }
    .qrow:hover, .card:hover { transform: none; }

    .board { grid-template-columns: minmax(0, 1fr); gap: 12px; padding: 12px max(12px, env(safe-area-inset-right)) 24px max(12px, env(safe-area-inset-left)); }
    .lane { max-height: none; overflow: visible; }

    .drawer { display: none; }
    .shell.thread-open .drawer {
      display: grid; grid-template-columns: minmax(0, 1fr); position: fixed; inset: 0 0 auto 0; z-index: 30;
      top: var(--desk-vv-top, 0px); height: 100vh; height: var(--desk-vv-height, 100dvh); min-height: 0; border: none;
      overflow-y: auto; overscroll-behavior: contain;
    }
    body:has(.shell.thread-open) { overflow: hidden; }
    .drawer-back {
      display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0;
      min-height: 44px; min-width: 44px; padding: 0 10px 0 2px; margin-left: -6px;
      border-radius: var(--radius-sm); color: var(--accent); font-size: 15px; font-weight: 600;
    }
    .drawer-back .ico { width: 20px; height: 20px; }
    .drawer-head {
      gap: 8px;
      padding: max(4px, env(safe-area-inset-top)) max(14px, env(safe-area-inset-right)) 12px max(14px, env(safe-area-inset-left));
    }
    .drawer-title { font-size: 17px; }
    .drawer-head .drawer-actions { gap: 8px; flex-wrap: wrap; }
    .drawer-head .drawer-actions > * { flex: 1 1 auto; padding: 0 12px; }
    .drawer-head .drawer-actions .ico { display: none; }
    .drawer-title { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
    .drawer:has(.steer-input:focus) .drawer-head .drawer-actions { display: none; }
    .drawer:has(.steer-input:focus) .drawer-title { -webkit-line-clamp: 1; font-size: 15px; }
    .drawer-body { padding: 12px max(14px, env(safe-area-inset-right)) 20px max(14px, env(safe-area-inset-left)); overscroll-behavior: contain; }
    .msg-text, .qrow-title, .qrow-reason, .card-title, .card-reason, .drawer-title, .gate-sub, .check-item, .pair-name, .pair-sub { overflow-wrap: anywhere; }
    .artifact-grid { grid-template-columns: minmax(0, 1fr); }
    .steer-box { padding: 10px max(12px, env(safe-area-inset-right)) max(12px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left)); }
    .steer-input { min-height: 76px; max-height: 30dvh; resize: none; }
    .steer-foot { flex-wrap: wrap; row-gap: 8px; }
    .steer-foot > .drawer-actions { display: contents; }
    .steer-foot > .drawer-actions > .steer-status { order: -1; flex: 1 1 100%; }
    .steer-foot > .steer-status { flex: 1 1 0; }
    .steer-status { min-width: 0; overflow-wrap: anywhere; }
    .steer-foot > .btn-primary { flex-shrink: 0; margin-left: auto; }

    .modal-backdrop { padding: 0; place-items: stretch; inset: 0 0 auto 0; top: var(--desk-vv-top, 0px); height: 100vh; height: var(--desk-vv-height, 100dvh); }
    .modal {
      max-width: none; height: 100%; max-height: none;
      border: none; border-radius: 0;
      padding: 0 max(16px, env(safe-area-inset-right)) max(16px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
    }
    .modal-head {
      position: sticky; top: 0; z-index: 1; background: var(--panel);
      margin: 0 -16px; padding: max(8px, env(safe-area-inset-top)) 16px 8px;
      border-bottom: 1px solid var(--border-soft);
    }
    .modal-title { min-width: 0; overflow-wrap: anywhere; }
    .pair-row { flex-wrap: wrap; }
    .pair-row .drawer-actions { flex: 1 1 100%; }
    .pair-row .drawer-actions > * { flex: 1 1 0; justify-content: center; }
    .field-row .btn-primary, .field-row .btn-subtle { justify-content: center; }
    .preview-pre, .preview-img { max-height: none; }

    .onboard-wrap { padding: 16px; }
    .status-group > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .statusbar {
      flex-direction: column; align-items: stretch; gap: 2px;
      padding: 8px max(12px, env(safe-area-inset-right)) max(8px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left));
    }
  }
`;

const DESK_SCRIPT = `
(function () {
  var POLL_MS = 20000;
  var THEMES = [
    { id: 'obsidian', label: 'Obsidian' },
    { id: 'tokyo', label: 'Tokyo Night' },
    { id: 'vesper', label: 'Vesper' },
    { id: 'daylight', label: 'Daylight' }
  ];

  function readUiPref(name, allowed, fallback) {
    try {
      var raw = (document.cookie || '').split(';').map(function (c) { return c.trim(); }).find(function (c) { return c.indexOf(name + '=') === 0; });
      var val = raw ? raw.slice(name.length + 1) : '';
      return allowed.indexOf(val) !== -1 ? val : fallback;
    } catch (e) { return fallback; }
  }
  function saveUiPref(name, val) {
    try { document.cookie = name + '=' + val + '; Path=/desk; SameSite=Strict; Secure; Max-Age=31536000'; } catch (e) {}
  }

  var state = {
    theme: readUiPref('nc_desk_theme', ['obsidian', 'tokyo', 'vesper', 'daylight'], 'obsidian'),
    layout: readUiPref('nc_desk_layout', ['queue', 'board'], 'queue'),
    collapsed: { half_baked: false },
    laneFilter: '',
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
    threadOpen: false,
    drawerLoadedAt: null,
    drawerMessages: null,
    drawerArtifacts: [],
    drawerReply: null,
    drafts: {},
    pendingFiles: {},
    pendingSends: {},
    steerNotes: {},
    sendingUid: null,
    exitingUids: {},
    lastSyncedAt: null,
    statusNote: '',
    loading: false
  };

  function applyTheme(themeId) {
    state.theme = THEMES.some(function (t) { return t.id === themeId; }) ? themeId : 'obsidian';
    if (document.documentElement) document.documentElement.setAttribute('data-theme', state.theme);
    saveUiPref('nc_desk_theme', state.theme);
  }
  applyTheme(state.theme);

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var ICONS = {
    logo: ['M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z', 'M4 22v-7'],
    alert: ['M12 9v4', 'M12 17h.01', 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z'],
    ship: ['M22 11.08V12a10 10 0 1 1-5.93-9.14', 'M22 4L12 14.01l-3-3'],
    half: ['M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2z', 'M12 6v6l4 2'],
    pulse: ['M22 12h-4l-3 9L9 3l-3 9H2'],
    check: ['M20 6L9 17l-5-5'],
    moon: ['M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z'],
    external: ['M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6', 'M15 3h6v6', 'M10 14L21 3'],
    send: ['M22 2L11 13', 'M22 2l-7 20-4-9-9-4 20-7z'],
    search: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M21 21l-4.35-4.35'],
    rows: ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'],
    columns: ['M3 3h18v18H3z', 'M9 3v18', 'M15 3v18'],
    pr: ['M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M13 6h3a2 2 0 0 1 2 2v7', 'M6 9v12'],
    file: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6'],
    bot: ['M12 8V4H8', 'M4 8h16v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8z', 'M9 13h.01', 'M15 13h.01'],
    user: ['M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2', 'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z'],
    chevron: ['M6 9l6 6 6-6'],
    back: ['M15 18l-6-6 6-6'],
    slack: ['M12 12v-6a2 2 0 0 1 4 0v6m0 -2a2 2 0 1 1 2 2h-6', 'M12 12h6a2 2 0 0 1 0 4h-6m2 0a2 2 0 1 1 -2 2v-6', 'M12 12v6a2 2 0 0 1 -4 0v-6m0 2a2 2 0 1 1 -2 -2h6', 'M12 12h-6a2 2 0 0 1 0 -4h6m-2 0a2 2 0 1 1 2 -2v6'],
    discord: ['M9 12a1 1 0 1 0 0-2 1 1 0 0 0 0 2z', 'M15 12a1 1 0 1 0 0-2 1 1 0 0 0 0 2z', 'M7.5 7.5c3.5-1 5.5-1 9 0', 'M7 16.5c3.5 1 6.5 1 10 0', 'M15.5 17c0 1 1.5 3 2 3 1.5 0 2.833-1.667 3.5-3 .667-1.667.5-5.833-1.5-11.5-1.457-1.015-3-1.34-4.5-1.5l-1 2.5', 'M8.5 17c0 1-1.356 3-1.832 3-1.429 0-2.698-1.667-3.333-3-.635-1.667-.476-5.833 1.428-11.5C6.151 4.485 7.545 4.16 9 4l1 2.5'],
    inbox: ['M22 12h-6l-2 3h-4l-2-3H2', 'M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z']
  };

  function icon(name, cls) {
    if (typeof document.createElementNS !== 'function') {
      return el('span', { className: 'ico' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true' });
    }
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'ico' + (cls ? ' ' + cls : ''));
    (ICONS[name] || ICONS.inbox).forEach(function (d) {
      var p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    });
    return svg;
  }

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
    if (res.ok && res.data && Array.isArray(res.data.pairings)) {
      state.pairings = res.data.pairings;
    }
  }

  function findPairing(id) {
    return state.pairings.find(function (p) { return p.id === id; }) || null;
  }

  function selectedThread() {
    if (!state.selectedUid) return null;
    return state.threads.find(function (t) { return t.threadKey === state.selectedUid; }) || null;
  }

  function captureLiveDraft() {
    var box = document.getElementById('desk-steer-input');
    var uid = box && typeof box.getAttribute === 'function' ? box.getAttribute('data-uid') : null;
    if (box && uid && typeof box.value === 'string') {
      state.drafts[uid] = box.value;
      if (state.pendingSends[uid] && state.pendingSends[uid].text !== box.value.trim()) {
        delete state.pendingSends[uid];
      }
    }
  }

  function relAge(iso) {
    if (!iso) return '';
    var ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms) || ms < 0) return 'now';
    var mins = Math.floor(ms / 60000);
    if (mins < 1) return 'now';
    if (mins < 60) return mins + 'm';
    var hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + 'h';
    return Math.floor(hrs / 24) + 'd';
  }

  function formatBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function randomSendId() {
    var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
    var bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += chars[bytes[i] % chars.length];
    return out;
  }

  function extractCode(raw) {
    var s = (raw || '').trim();
    if (/^[A-Za-z0-9_-]{32,64}$/.test(s)) return s;
    var mParam = s.match(/[?&](?:code|claim)=([A-Za-z0-9_-]{32,64})/);
    if (mParam) return mParam[1];
    var hashIdx = s.indexOf('#');
    if (hashIdx !== -1) {
      var frag = s.slice(hashIdx + 1).trim();
      if (/^[A-Za-z0-9_-]{32,64}$/.test(frag)) return frag;
      var m = /^(?:pair|claim)=([A-Za-z0-9_-]{32,64})$/.exec(frag);
      if (m) return m[1];
    }
    return null;
  }

  async function api(url, opts) {
    var headers = Object.assign({ 'X-Desk-Request': '1' }, (opts && opts.headers) || {});
    var res = await fetch(url, Object.assign({ credentials: 'same-origin' }, opts || {}, { headers: headers }));
    var data = null;
    try { data = await res.json(); } catch (e) {}
    return { ok: res.ok, status: res.status, data: data };
  }

  function isSelectingInDrawer() {
    try {
      var sel = window.getSelection && window.getSelection();
      if (!sel || !sel.toString()) return false;
      var drawer = document.getElementById('selected-drawer');
      return Boolean(drawer && sel.anchorNode && drawer.contains(sel.anchorNode));
    } catch (e) {
      return false;
    }
  }

  async function fetchDesk(isPoll) {
    if (isPoll) await loadSession();
    if (state.pairings.length === 0) {
      state.threads = [];
      state.workgroups = [];
      state.channels = [];
      state.agents = [];
      state.counts = { waiting_on_you: 0, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 };
      state.hiddenCronCount = 0;
      clearSelection();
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
    var byKey = new Map();
    var wgMap = new Map();
    var chanMap = new Map();
    var agentSet = new Set();
    var counts = { waiting_on_you: 0, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 };
    var hiddenCronCount = 0;
    var statusErrors = [];

    function replyRank(pairing, thread) {
      var own = thread.ownAccount !== false;
      return (own && pairing.canSend ? 4 : 0) + (own ? 2 : 0) + (pairing.canSend ? 1 : 0);
    }

    function mergeCardSignals(base, other) {
      var askMap = new Map();
      (base.asks || []).forEach(function (a) { askMap.set(a.id, a); });
      (other.asks || []).forEach(function (a) { if (!askMap.has(a.id)) askMap.set(a.id, a); });
      var asks = Array.from(askMap.values()).sort(function (a, b) {
        return String(a.askedAt || '').localeCompare(String(b.askedAt || ''));
      });
      var apMap = new Map();
      (base.approvals || []).forEach(function (ap) { apMap.set(ap.approvalId, ap); });
      (other.approvals || []).forEach(function (ap) { if (!apMap.has(ap.approvalId)) apMap.set(ap.approvalId, ap); });
      var approvals = Array.from(apMap.values()).sort(function (a, b) {
        return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
      });
      var replyIds = [];
      (base._replyPairingIds || []).concat(other._replyPairingIds || []).forEach(function (id) {
        if (replyIds.indexOf(id) === -1) replyIds.push(id);
      });
      var merged = Object.assign({}, base, { asks: asks, approvals: approvals, _replyPairingIds: replyIds });
      if ((asks.length > 0 || approvals.length > 0) && merged.lane !== 'waiting_on_you') {
        merged.lane = 'waiting_on_you';
        if (other.lane === 'waiting_on_you') {
          merged.laneReason = other.laneReason;
          merged.waitingSince = other.waitingSince;
        } else {
          merged.laneReason = approvals.length > 0 ? approvals[0].title : asks[0].text;
          merged.waitingSince = approvals.length > 0 ? approvals[0].createdAt : asks[0].askedAt;
        }
      }
      return merged;
    }

    results.forEach(function (entry) {
      var p = entry.pairing;
      var r = entry.res;
      if (!r.ok || !r.data) {
        if (r.status === 401) statusErrors.push((p.label || p.userName) + ': session revoked');
        return;
      }
      var d = r.data;
      (d.workgroups || []).forEach(function (w) { wgMap.set(w.id, w); });
      (d.channels || []).forEach(function (c) { chanMap.set(c.id, c); });
      (d.agents || []).forEach(function (a) { agentSet.add(a); });
      hiddenCronCount += d.hiddenCronCount || 0;
      (d.threads || []).forEach(function (t) {
        var score = replyRank(p, t);
        var candidate = Object.assign({}, t, {
          _pairingId: p.id,
          _uid: t.threadKey,
          _replyPairingIds: t.ownAccount !== false ? [p.id] : []
        });
        var prev = byKey.get(t.threadKey);
        if (!prev) {
          byKey.set(t.threadKey, { score: score, thread: candidate });
        } else if (score > prev.score) {
          byKey.set(t.threadKey, { score: score, thread: mergeCardSignals(candidate, prev.thread) });
        } else {
          byKey.set(t.threadKey, { score: prev.score, thread: mergeCardSignals(prev.thread, candidate) });
        }
      });
      if (d.counts) {
        if (state.include !== 'snoozed') counts.snoozed = Math.max(counts.snoozed, d.counts.snoozed || 0);
        if (state.include !== 'done') counts.done = Math.max(counts.done, d.counts.done || 0);
        if (state.include !== 'active') {
          counts.waiting_on_you = Math.max(counts.waiting_on_you, d.counts.waiting_on_you || 0);
          counts.ready_to_review = Math.max(counts.ready_to_review, d.counts.ready_to_review || 0);
          counts.half_baked = Math.max(counts.half_baked, d.counts.half_baked || 0);
          counts.in_flight = Math.max(counts.in_flight, d.counts.in_flight || 0);
        }
      }
    });

    byKey.forEach(function (entry) {
      var t = entry.thread;
      if (t.triage && t.triage.state === 'snoozed') counts.snoozed += 1;
      else if (t.triage && t.triage.state === 'done') counts.done += 1;
      else if (counts[t.lane] !== undefined) counts[t.lane] += 1;
      threads.push(t);
    });

    var laneOrder = { waiting_on_you: 0, ready_to_review: 1, half_baked: 2, in_flight: 3 };
    threads.sort(function (a, b) {
      var r = (laneOrder[a.lane] || 0) - (laneOrder[b.lane] || 0);
      if (r !== 0) return r;
      if (a.lane === 'in_flight') return Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt);
      return Date.parse(a.waitingSince || a.lastActiveAt) - Date.parse(b.waitingSince || b.lastActiveAt);
    });

    state.threads = threads;
    state.workgroups = Array.from(wgMap.values()).sort(function (a, b) { return a.name.localeCompare(b.name); });
    state.channels = Array.from(chanMap.values()).sort(function (a, b) { return (a.name || '').localeCompare(b.name || ''); });
    state.agents = Array.from(agentSet).sort();
    state.counts = counts;
    state.hiddenCronCount = hiddenCronCount;
    state.lastSyncedAt = new Date();
    state.statusNote = statusErrors.join(' · ');
    state.loading = false;

    if (state.selectedUid && !selectedThread()) clearSelection();
    if (!state.selectedUid && threads.length > 0) {
      selectThread(threads[0]);
      return;
    }
    var cur = selectedThread();
    if (isPoll && isSelectingInDrawer()) return;
    render();
    if (cur && cur.lastActiveAt !== state.drawerLoadedAt) {
      void loadDrawerMessages(cur, true);
    }
  }

  var PHONE_QUERY = '(max-width: ${PHONE_MAX_WIDTH_PX}px)';
  function isPhoneLayout() {
    return typeof window.matchMedia === 'function' && window.matchMedia(PHONE_QUERY).matches;
  }
  function threadHistoryEntryIsCurrent() {
    return typeof history !== 'undefined' && Boolean(history.state && history.state.deskThread);
  }

  var traversalPending = false;
  var openAfterTraversal = null;
  var drawerEpoch = 0;

  function openThread(thread) {
    if (!isPhoneLayout()) {
      selectThread(thread);
      return;
    }
    if (traversalPending) {
      openAfterTraversal = thread;
      return;
    }
    if (typeof history !== 'undefined') {
      var entry = {
        deskThread: thread.threadKey,
        filters: { workgroup: state.workgroup, channel: state.channel, agent: state.agent, include: state.include, hideCron: state.hideCron }
      };
      try {
        if (threadHistoryEntryIsCurrent()) history.replaceState(entry, '');
        else history.pushState(entry, '');
      } catch (e) {}
    }
    state.threadOpen = true;
    selectThread(thread);
  }

  function leaveThreadView() {
    if (!state.threadOpen) return false;
    state.threadOpen = false;
    drawerEpoch += 1;
    if (threadHistoryEntryIsCurrent()) {
      traversalPending = true;
      history.back();
    }
    return true;
  }

  function closeThread() {
    if (leaveThreadView()) render();
  }

  function clearSelection() {
    drawerEpoch += 1;
    state.selectedUid = null;
    state.drawerLoadedAt = null;
    state.drawerMessages = null;
    state.drawerArtifacts = [];
    leaveThreadView();
  }

  function restoreFilters(f) {
    if (!f || typeof f !== 'object') return;
    ['workgroup', 'channel', 'agent'].forEach(function (k) {
      if (typeof f[k] === 'string') state[k] = f[k];
    });
    if (['active', 'snoozed', 'done'].indexOf(f.include) !== -1) state.include = f.include;
    if (typeof f.hideCron === 'boolean') state.hideCron = f.hideCron;
  }

  function topModal() {
    if (typeof document.querySelectorAll !== 'function') return null;
    var open = document.querySelectorAll('.modal-backdrop');
    return open.length > 0 ? open[open.length - 1] : null;
  }

  function mountModal(backdrop, dismiss) {
    backdrop.deskDismiss = dismiss;
    document.body.appendChild(backdrop);
    if (!isPhoneLayout() || typeof history === 'undefined' || typeof history.pushState !== 'function') return;
    var under = history.state && history.state.deskThread ? history.state.deskThread : null;
    try {
      history.pushState({ deskModal: true, deskThread: under }, '');
      backdrop.deskHistory = true;
    } catch (e) {}
  }

  function closeModal(backdrop) {
    if (backdrop.deskHistory && typeof history !== 'undefined' && history.state && history.state.deskModal) {
      backdrop.deskHistory = false;
      traversalPending = true;
      history.back();
      return;
    }
    if (typeof backdrop.deskDismiss === 'function') backdrop.deskDismiss();
    else backdrop.remove();
  }

  function dismissTopModal() {
    var top = topModal();
    if (!top) return false;
    if (typeof top.deskDismiss === 'function') top.deskDismiss();
    else top.remove();
    return true;
  }

  function selectThread(thread) {
    drawerEpoch += 1;
    captureLiveDraft();
    state.selectedUid = thread._uid;
    state.drawerLoadedAt = null;
    state.drawerMessages = null;
    state.drawerArtifacts = [];
    state.drawerReply = null;
    var priorNote = state.steerNotes[thread.threadKey];
    if (priorNote && priorNote.ok) delete state.steerNotes[thread.threadKey];
    render();
    void loadDrawerMessages(thread, false);
  }

  async function loadDrawerMessages(thread, keepExistingOnError) {
    var res = await api('/v1/desk/threads/' + encodeURIComponent(thread.threadKey) + '/messages', {
      headers: { 'X-Desk-Device': thread._pairingId }
    });
    if (state.selectedUid !== thread._uid) return;
    if (res.ok && res.data) {
      state.drawerLoadedAt = thread.lastActiveAt;
      state.drawerMessages = res.data.messages || [];
      state.drawerArtifacts = res.data.artifacts || [];
      state.drawerReply = res.data.reply || null;
    } else if (!keepExistingOnError) {
      state.drawerMessages = [];
      state.drawerArtifacts = [];
      state.drawerReply = null;
    }
    render();
  }

  async function setTriage(thread, payload) {
    state.exitingUids[thread._uid] = true;
    render();
    var res = await api('/v1/desk/threads/' + encodeURIComponent(thread.threadKey) + '/triage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Desk-Device': thread._pairingId },
      body: JSON.stringify(payload)
    });
    delete state.exitingUids[thread._uid];
    if (res.ok) await fetchDesk(false);
    else render();
  }

  async function handleSendUnauthorized(thread, failedPairing, skipRefresh) {
    var priorSend = state.pendingSends[thread.threadKey];
    var priorUnknown = Boolean(priorSend && priorSend.deliveryUnknown);
    delete state.pendingSends[thread.threadKey];
    if (!skipRefresh) await loadSession();
    var altId = (thread._replyPairingIds || []).find(function (id) {
      if (id === failedPairing.id) return false;
      var candidate = findPairing(id);
      return Boolean(candidate && candidate.canSend);
    });
    var failedName = failedPairing.label || failedPairing.userName || 'that account';
    if (altId) {
      thread._pairingId = altId;
      var live = state.threads.find(function (x) { return x.threadKey === thread.threadKey; });
      if (live) live._pairingId = altId;
      var alt = findPairing(altId);
      var altName = (alt && (alt.label || alt.userName)) || 'your other account';
      return {
        ok: false,
        reloadMessages: priorUnknown,
        error: priorUnknown
          ? 'Reply sign-in for ' + failedName + ' expired. Your earlier reply via ' + failedName + ' may already have posted — check the thread above before sending through ' + altName + '.'
          : 'Reply sign-in for ' + failedName + ' expired. Send will now go through ' + altName + '.'
      };
    }
    return {
      ok: false,
      reloadMessages: priorUnknown,
      error: priorUnknown
        ? 'Reply sign-in for ' + failedName + ' expired. Your earlier reply via ' + failedName + ' may already have posted — check the thread above before enabling replies again.'
        : 'Reply sign-in expired. Enable replies to send from Desk.'
    };
  }

  async function sendReply(thread, displayedPairing, text, pendingFile, attempt) {
    // Invariant: Send only ever posts under the pairing the composer displayed when the user clicked.
    if (attempt.pairingId !== displayedPairing.id) {
      var pinned = findPairing(attempt.pairingId);
      var refreshed = false;
      if (!pinned || !pinned.canSend) {
        await loadSession();
        refreshed = true;
        pinned = findPairing(attempt.pairingId);
      }
      if (pinned && pinned.canSend) {
        var pinnedName = pinned.label || pinned.userName || attempt.pairingLabel || 'that account';
        return {
          ok: false,
          error: 'This retry is pinned to ' + pinnedName + ' to prevent duplicates. Send will now go through ' + pinnedName + '.'
        };
      }
      return await handleSendUnauthorized(
        thread,
        pinned || { id: attempt.pairingId, label: attempt.pairingLabel },
        refreshed
      );
    }
    var p = findPairing(displayedPairing.id);
    if (!p || !p.canSend) return await handleSendUnauthorized(thread, displayedPairing);
    var fileIds = [];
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
      if (upRes.status === 401) {
        return await handleSendUnauthorized(thread, p);
      }
      if (!upRes.ok || !upData || !upData.uploadId) {
        return { ok: false, error: (upData && upData.error) || 'Upload failed.' };
      }
      fileIds.push(upData.uploadId);
    }
    var res = await api('/v1/desk/threads/' + encodeURIComponent(thread.threadKey) + '/messages', {
      method: 'POST',
      headers: { 'X-Desk-Device': p.id, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text, sendId: attempt.sendId, files: fileIds })
    });
    if (res.status === 401) {
      return await handleSendUnauthorized(thread, p);
    }
    if (!res.ok) return { ok: false, error: (res.data && res.data.error) || 'Could not send reply.' };
    if (res.data && res.data.outcome && res.data.outcome !== 'sent') {
      if (res.data.outcome === 'unknown') attempt.deliveryUnknown = true;
      return { ok: false, error: res.data.error || ('Reply ' + res.data.outcome + '. Check the thread before retrying.') };
    }
    return { ok: true, data: res.data };
  }

  async function openArtifactPreview(thread, art) {
    var epoch = drawerEpoch;
    var url = '/v1/desk/threads/' + encodeURIComponent(thread.threadKey) + '/artifacts/' + encodeURIComponent(art.id);
    var res = await fetch(url, {
      credentials: 'same-origin',
      headers: { 'X-Desk-Request': '1', 'X-Desk-Device': thread._pairingId }
    });
    if (!res.ok || epoch !== drawerEpoch) return;
    var backdrop = el('div', { className: 'modal-backdrop' });
    var revokeOnDismiss = [];
    var dismiss = function () {
      backdrop.remove();
      revokeOnDismiss.forEach(function (u) { URL.revokeObjectURL(u); });
      revokeOnDismiss = [];
    };
    var close = function () { closeModal(backdrop); };
    backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });

    var contentNode;
    if (art.kind === 'image') {
      var blob = await res.blob();
      if (epoch !== drawerEpoch) return;
      var objUrl = URL.createObjectURL(blob);
      revokeOnDismiss.push(objUrl);
      contentNode = el('img', { className: 'preview-img', src: objUrl, alt: art.name });
    } else if (art.kind === 'pdf') {
      var pdfBlob = await res.blob();
      if (epoch !== drawerEpoch) return;
      var pdfUrl = URL.createObjectURL(pdfBlob);
      revokeOnDismiss.push(pdfUrl);
      contentNode = el('a', { className: 'btn-primary', href: pdfUrl, download: art.name, textContent: 'Download ' + art.name });
    } else {
      var text = await res.text();
      if (epoch !== drawerEpoch) return;
      contentNode = el('pre', { className: 'preview-pre', textContent: text });
    }

    var modal = el('div', { className: 'modal modal-wide' }, [
      el('div', { className: 'modal-head' }, [
        el('div', { className: 'modal-title', textContent: art.name + ' · ' + formatBytes(art.sizeBytes) }),
        el('button', { className: 'btn-subtle', type: 'button', textContent: 'Close', onclick: close })
      ]),
      contentNode
    ]);
    backdrop.appendChild(modal);
    mountModal(backdrop, dismiss);
  }

  function openPairModal(prefillCode, initialError) {
    var backdrop = el('div', { className: 'modal-backdrop' });
    var close = function () { closeModal(backdrop); };
    backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });

    var codeInput = el('input', {
      className: 'field-input',
      placeholder: 'Paste https://app.../pair#... link or 43-char code',
      value: prefillCode || ''
    });
    var labelInput = el('input', {
      className: 'field-input',
      placeholder: 'Optional device label (e.g. Work laptop)'
    });
    var errNode = el('div', {
      className: 'pair-error',
      hidden: !initialError,
      textContent: initialError || ''
    });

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
        ? [el('div', { className: 'pair-sub', textContent: 'Not signed in yet. Ask an agent to run ncl mobile pair.' })]
        : state.pairings.map(function (p) {
            return el('div', { className: 'pair-row' }, [
              el('div', { className: 'pair-meta' }, [
                el('div', { className: 'pair-name' }, [
                  icon(p.platform === 'discord' ? 'discord' : 'slack', 'ico-sm'),
                  (p.label || p.userName)
                ]),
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
                  textContent: 'Disconnect',
                  onclick: async function () {
                    await api('/v1/desk/pairings/' + encodeURIComponent(p.id), { method: 'DELETE' });
                    state.pairings = state.pairings.filter(function (x) { return x.id !== p.id; });
                    close();
                    await fetchDesk(false);
                  }
                })
              ])
            ]);
          })
    );

    var modal = el('div', { className: 'modal' }, [
      el('div', { className: 'modal-head' }, [
        el('div', { className: 'modal-title', textContent: 'Account & Pairing' }),
        el('button', { className: 'btn-subtle', type: 'button', textContent: 'Close', onclick: close })
      ]),
      pairList,
      el('div', { className: 'field-row' }, [
        el('label', { className: 'field-label', textContent: 'Pair via link (ncl mobile pair)' }),
        codeInput,
        labelInput,
        el('button', {
          className: 'btn-primary',
          type: 'button',
          textContent: 'Pair',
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
            await fetchDesk(false);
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
              errNode.textContent = 'Select an account and paste a valid claim link.';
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
    mountModal(backdrop, function () { backdrop.remove(); });
  }

  function buildThreadBadges(t) {
    var chips = [];
    if (t.approvals && t.approvals.length > 0) {
      chips.push(el('span', { className: 'chip chip-action' }, [icon('alert', 'ico-sm'), t.approvals.length + ' approval']));
    }
    if (t.asks && t.asks.length > 0) {
      chips.push(el('span', { className: 'chip chip-action' }, [icon('alert', 'ico-sm'), t.asks.length + ' ask']));
    }
    if (t.checklist && t.checklist.total > 0) {
      chips.push(el('span', {
        className: 'chip' + (t.checklist.finished ? ' chip-emerald' : '')
      }, [icon('check', 'ico-sm'), t.checklist.done + '/' + t.checklist.total]));
    }
    if (t.prs && t.prs.length > 0) {
      chips.push(el('span', { className: 'chip chip-emerald' }, [icon('pr', 'ico-sm'), 'PR #' + t.prs[0].number]));
    }
    return chips;
  }

  function renderQuickTriage(t) {
    return el('div', { className: 'quick-actions' }, [
      el('button', {
        type: 'button', className: 'icon-btn ok', title: 'Mark done', 'aria-label': 'Mark done',
        onclick: function (ev) { ev.stopPropagation(); void setTriage(t, { state: 'done' }); }
      }, [icon('check', 'ico-sm')]),
      el('button', {
        type: 'button', className: 'icon-btn', title: 'Snooze 24h', 'aria-label': 'Snooze 24 hours',
        onclick: function (ev) { ev.stopPropagation(); void setTriage(t, { state: 'snoozed', hours: 24 }); }
      }, [icon('moon', 'ico-sm')])
    ]);
  }

  function renderQueueRow(t) {
    var isSelected = t._uid === state.selectedUid;
    var isExiting = Boolean(state.exitingUids[t._uid]);
    var laneDotClass =
      t.lane === 'waiting_on_you' ? 'dot dot-action' :
      t.lane === 'ready_to_review' ? 'dot dot-emerald' :
      t.lane === 'in_flight' ? 'dot dot-flight' : 'dot dot-muted';

    return el('article', {
      className: 'qrow lane-' + t.lane + (isSelected ? ' selected' : '') + (isExiting ? ' exiting' : ''),
      onclick: function () { openThread(t); }
    }, [
      el('div', { className: 'qrow-main' }, [
        el('div', { className: 'qrow-top' }, [
          el('span', { className: 'dot-wrap' + (t.lane === 'in_flight' ? ' dot-pulse' : '') }, [el('span', { className: laneDotClass })]),
          el('span', { className: 'qrow-title', textContent: t.title })
        ]),
        el('div', { className: 'qrow-reason', textContent: t.laneReason }),
        el('div', { className: 'qrow-meta' }, [
          el('span', { className: 'client-tag', textContent: t.workgroupName }),
          el('span', { className: 'chan-label' }, [
            icon(t.platform === 'discord' ? 'discord' : 'slack', 'ico-sm'),
            t.dmWith ? ('DM · ' + t.dmWith) : (t.channelName || 'channel')
          ])
        ].concat(buildThreadBadges(t)).concat((t.agents || []).slice(0, 2).map(function (a) {
          return el('span', { className: 'agent-pill' + (a.running ? ' running' : '') }, [
            icon('bot', 'ico-sm'),
            a.name
          ]);
        })))
      ]),
      el('div', { className: 'qrow-right' }, [
        el('span', { className: 'age', textContent: relAge(t.waitingSince || t.lastActiveAt) }),
        renderQuickTriage(t)
      ])
    ]);
  }

  function renderCard(t) {
    var isSelected = t._uid === state.selectedUid;
    var isExiting = Boolean(state.exitingUids[t._uid]);
    return el('article', {
      className: 'card lane-' + t.lane + (isSelected ? ' selected' : '') + (isExiting ? ' exiting' : ''),
      onclick: function () { openThread(t); }
    }, [
      el('div', { className: 'card-top' }, [
        el('div', { className: 'scope-row' }, [
          el('span', { className: 'client-tag', textContent: t.workgroupName }),
          el('span', { className: 'chan-label' }, [
            icon(t.platform === 'discord' ? 'discord' : 'slack', 'ico-sm'),
            t.dmWith ? ('DM · ' + t.dmWith) : (t.channelName || 'channel')
          ])
        ]),
        el('span', { className: 'age', textContent: relAge(t.waitingSince || t.lastActiveAt) })
      ]),
      el('div', { className: 'card-title', textContent: t.title }),
      el('div', { className: 'card-reason', textContent: t.laneReason }),
      (function () {
        var chips = buildThreadBadges(t);
        return chips.length > 0 ? el('div', { className: 'card-chips' }, chips) : null;
      })(),
      el('div', { className: 'card-foot' }, [
        el('div', { className: 'agent-list' }, (t.agents || []).slice(0, 2).map(function (a) {
          return el('span', { className: 'agent-pill' + (a.running ? ' running' : '') }, [
            icon('bot', 'ico-sm'),
            a.name
          ]);
        })),
        renderQuickTriage(t)
      ])
    ]);
  }

  function renderDrawer() {
    var t = selectedThread();
    if (!t) {
      return el('aside', { className: 'drawer', id: 'selected-drawer' }, [
        el('div', { className: 'drawer-empty' }, [
          el('div', { className: 'drawer-empty-ico' }, [icon('inbox', 'ico-lg')]),
          el('div', {
            textContent: state.pairings.length === 0
              ? 'Pair your account to inspect and steer threads.'
              : 'Select any thread to inspect blockers, artifacts, PRs, and steer.'
          })
        ])
      ]);
    }

    var headActions = [];
    if (t.triage && t.triage.state !== 'done') {
      headActions.push(el('button', {
        className: 'btn-primary', type: 'button',
        onclick: function () { void setTriage(t, { state: 'done' }); }
      }, [icon('check', 'ico-sm'), 'Done']));
    } else {
      headActions.push(el('button', {
        className: 'btn-subtle', type: 'button',
        onclick: function () { void setTriage(t, { state: 'active' }); }
      }, ['Reopen']));
    }
    if (!t.triage || t.triage.state !== 'snoozed') {
      headActions.push(el('button', {
        className: 'btn-subtle', type: 'button',
        onclick: function () { void setTriage(t, { state: 'snoozed', hours: 4 }); }
      }, [icon('moon', 'ico-sm'), '4h']));
      headActions.push(el('button', {
        className: 'btn-subtle', type: 'button',
        onclick: function () { void setTriage(t, { state: 'snoozed', hours: 24 }); }
      }, [icon('moon', 'ico-sm'), 'Tomorrow']));
    } else {
      headActions.push(el('button', {
        className: 'btn-subtle', type: 'button',
        onclick: function () { void setTriage(t, { state: 'active' }); }
      }, ['Unsnooze']));
    }
    if (t.permalink && t.permalink.slice(0, 8).toLowerCase() === 'https://') {
      headActions.push(el('a', {
        className: 'btn-subtle', href: t.permalink, target: '_blank', rel: 'noopener noreferrer'
      }, [icon('external', 'ico-sm'), 'Open in ' + (t.platform === 'discord' ? 'Discord' : 'Slack')]));
    }

    var bodyItems = [];
    if ((t.approvals && t.approvals.length > 0) || (t.asks && t.asks.length > 0)) {
      (t.approvals || []).forEach(function (ap) {
        bodyItems.push(el('div', { className: 'gate-banner' }, [
          el('div', { className: 'gate-top' }, [
            el('span', {}, [icon('alert', 'ico-sm'), ' Pending approval']),
            el('span', { className: 'age', textContent: relAge(ap.createdAt) })
          ]),
          el('div', { className: 'gate-sub', textContent: ap.title || ap.action })
        ]));
      });
      (t.asks || []).forEach(function (ask) {
        bodyItems.push(el('div', { className: 'gate-banner' }, [
          el('div', { className: 'gate-top' }, [
            el('span', {}, [icon('alert', 'ico-sm'), ' Waiting on your input']),
            el('span', { className: 'age', textContent: relAge(ask.askedAt) })
          ]),
          el('div', { className: 'gate-sub', textContent: ask.text })
        ]));
      });
    }

    if (t.checklist && t.checklist.items && t.checklist.items.length > 0) {
      bodyItems.push(el('div', {}, [
        el('div', { className: 'section-label' }, [
          el('span', { className: 'section-label-left' }, [icon('check', 'ico-sm'), 'Checklist']),
          el('span', { textContent: t.checklist.done + '/' + t.checklist.total })
        ]),
        el('div', { className: 'check-list' }, t.checklist.items.map(function (item) {
          var cls = item.status === 'done' ? 'check-item done' : item.status === 'waiting' ? 'check-item waiting' : 'check-item';
          var mark = item.status === 'done' ? 'check' : item.status === 'waiting' ? 'alert' : item.status === 'in_progress' ? 'pulse' : 'half';
          return el('div', { className: cls }, [
            icon(mark, 'ico-sm'),
            el('span', { textContent: item.waitingOn ? (item.text + ' (waiting on ' + item.waitingOn + ')') : item.text })
          ]);
        }))
      ]));
    }

    if (t.prs && t.prs.length > 0) {
      bodyItems.push(el('div', {}, [
        el('div', { className: 'section-label' }, [
          el('span', { className: 'section-label-left' }, [icon('pr', 'ico-sm'), 'Pull requests'])
        ]),
        el('div', { className: 'pr-list' }, t.prs.map(function (pr) {
          return el('a', { className: 'pr-row', href: pr.url, target: '_blank', rel: 'noopener noreferrer' }, [
            el('span', { className: 'pr-id', textContent: '#' + pr.number }),
            el('span', { className: 'pr-title', textContent: pr.title }),
            el('span', { className: 'chip' + (pr.status === 'merged' ? ' chip-emerald' : ''), textContent: pr.status })
          ]);
        }))
      ]));
    }

    if (state.drawerArtifacts && state.drawerArtifacts.length > 0) {
      bodyItems.push(el('div', {}, [
        el('div', { className: 'section-label' }, [
          el('span', { className: 'section-label-left' }, [icon('file', 'ico-sm'), 'Artifacts (' + state.drawerArtifacts.length + ')'])
        ]),
        el('div', { className: 'artifact-grid' }, state.drawerArtifacts.map(function (art) {
          return el('button', {
            type: 'button', className: 'artifact-card',
            onclick: function () { void openArtifactPreview(t, art); }
          }, [
            icon('file', 'ico-lg'),
            el('div', { className: 'artifact-meta' }, [
              el('span', { className: 'artifact-name', textContent: art.name }),
              el('span', { className: 'artifact-sub', textContent: art.kind + ' · ' + formatBytes(art.sizeBytes) })
            ])
          ]);
        }))
      ]));
    }

    var msgsSection;
    if (state.drawerMessages === null) {
      msgsSection = el('div', { className: 'pair-sub', textContent: 'Loading thread history…' });
    } else if (state.drawerMessages.length === 0) {
      msgsSection = el('div', { className: 'pair-sub', textContent: 'No archived messages yet for this thread.' });
    } else {
      msgsSection = el('div', { className: 'msg-list' }, state.drawerMessages.slice(-24).map(function (m) {
        var isHuman = !m.fromAgent;
        var speaker = m.speaker || (isHuman ? 'Someone' : 'Agent');
        return el('div', { className: 'msg' + (isHuman ? ' human' : '') }, [
          el('div', { className: 'msg-head' }, [
            el('span', { className: 'msg-author', textContent: speaker }),
            el('span', { textContent: relAge(m.sentAt) })
          ]),
          el('div', { className: 'msg-text', textContent: m.text })
        ]);
      }));
    }
    bodyItems.push(el('div', {}, [
      el('div', { className: 'section-label' }, [
        el('span', { className: 'section-label-left' }, [icon('inbox', 'ico-sm'), 'Conversation'])
      ]),
      msgsSection
    ]));

    var pendingSendForDrawer = state.pendingSends[t.threadKey] || null;
    var pinnedPairing = pendingSendForDrawer ? findPairing(pendingSendForDrawer.pairingId) : null;
    var pairing = (pinnedPairing && pinnedPairing.canSend ? pinnedPairing : null) || findPairing(t._pairingId);
    var platName = t.platform === 'discord' ? 'Discord' : 'Slack';
    var threadNote = state.steerNotes[t.threadKey];
    var steerNodes;
    if (t.ownAccount === false) {
      steerNodes = [
        el('div', { className: 'steer-foot' }, [
          el('span', { className: 'steer-status', textContent: 'Pair this ' + platName + ' workspace to reply from Desk.' }),
          el('button', { type: 'button', className: 'btn-primary', textContent: 'Pair workspace', onclick: function () { openPairModal(''); } })
        ])
      ];
    } else if (pairing && pairing.canSend) {
      var renderedPairing = pairing;
      var threadKey = t.threadKey;
      var isSending = state.sendingUid === threadKey;
      var curFile = state.pendingFiles[threadKey] || null;
      var textarea = el('textarea', {
        className: 'steer-input',
        id: 'desk-steer-input',
        'data-uid': threadKey,
        placeholder: 'Reply as ' + renderedPairing.userName + ' in ' + (t.channelName || 'thread') + '… (⌘↵ to send)',
        value: state.drafts[threadKey] || '',
        oninput: function () {
          state.drafts[threadKey] = textarea.value;
          if (state.pendingSends[threadKey] && state.pendingSends[threadKey].text !== textarea.value.trim()) {
            delete state.pendingSends[threadKey];
          }
        },
        onkeydown: function (ev) {
          if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter' && state.sendingUid !== threadKey) {
            ev.preventDefault();
            void submitReply();
          }
        }
      });
      var fileInput = el('input', { type: 'file', hidden: true, disabled: isSending });
      var attachLabel = el('span', {
        className: 'steer-status',
        textContent: curFile ? curFile.name : ('Posts to ' + platName + ' as ' + renderedPairing.userName)
      });
      fileInput.addEventListener('change', function () {
        if (state.sendingUid === threadKey) return;
        var picked = fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;
        if (picked) state.pendingFiles[threadKey] = picked;
        else delete state.pendingFiles[threadKey];
        delete state.pendingSends[threadKey];
        attachLabel.textContent = picked ? picked.name : ('Posts to ' + platName + ' as ' + renderedPairing.userName);
      });
      async function submitReply() {
        if (state.sendingUid === threadKey) return;
        var liveThread = state.threads.find(function (x) { return x.threadKey === threadKey; }) || t;
        var bodyText = textarea.value.trim();
        var pendingFile = state.pendingFiles[threadKey] || null;
        if (!bodyText && !pendingFile) return;
        var existingSend = state.pendingSends[threadKey];
        var attempt =
          existingSend && existingSend.text === bodyText && existingSend.file === pendingFile
            ? existingSend
            : (state.pendingSends[threadKey] = {
                sendId: randomSendId(),
                pairingId: renderedPairing.id,
                pairingLabel: renderedPairing.label || renderedPairing.userName || 'that account',
                text: bodyText,
                file: pendingFile
              });
        state.sendingUid = threadKey;
        state.steerNotes[threadKey] = { ok: true, text: 'Sending to ' + platName + '…' };
        render();
        var r;
        try {
          r = await sendReply(liveThread, renderedPairing, bodyText, pendingFile, attempt);
        } catch (err) {
          attempt.deliveryUnknown = true;
          r = {
            ok: false,
            error: 'Delivery status is unknown after a network error. Sending again will not duplicate this reply.'
          };
        } finally {
          if (state.sendingUid === threadKey) state.sendingUid = null;
        }
        if (r.ok) {
          delete state.pendingSends[threadKey];
          state.drafts[threadKey] = '';
          delete state.pendingFiles[threadKey];
          state.steerNotes[threadKey] = { ok: true, text: 'Sent to ' + platName };
          render();
          try {
            await loadDrawerMessages(liveThread, true);
          } catch (e) {}
          void fetchDesk(true);
        } else {
          state.steerNotes[threadKey] = { ok: false, text: r.error || 'Could not send reply.' };
          render();
          if (r.reloadMessages) {
            try {
              await loadDrawerMessages(liveThread, true);
            } catch (e) {}
          }
        }
      }
      var note = state.steerNotes[threadKey];
      var statusNode = note
        ? el('span', { className: 'steer-status ' + (note.ok ? 'ok' : 'err'), textContent: note.text })
        : attachLabel;
      steerNodes = [
        textarea,
        fileInput,
        el('div', { className: 'steer-foot' }, [
          el('div', { className: 'drawer-actions' }, [
            el('button', {
              type: 'button',
              className: 'btn-subtle',
              textContent: 'Attach',
              disabled: isSending,
              onclick: function () { if (state.sendingUid !== threadKey) fileInput.click(); }
            }),
            statusNode
          ]),
          el('button', {
            className: 'btn-primary',
            type: 'button',
            disabled: isSending,
            onclick: function () { if (state.sendingUid !== threadKey) void submitReply(); }
          }, [icon('send', 'ico-sm'), isSending ? 'Sending…' : ('Send to ' + platName)])
        ])
      ];
    } else {
      steerNodes = [
        el('div', { className: 'steer-foot' }, [
          el('span', {
            className: 'steer-status' + (threadNote && !threadNote.ok ? ' err' : ''),
            textContent: (threadNote && !threadNote.ok && threadNote.text) || 'Enable replies to post in this thread from Desk.'
          }),
          el('button', { type: 'button', className: 'btn-primary', textContent: 'Enable replies', onclick: function () { openPairModal(''); } })
        ])
      ];
    }

    return el('aside', { className: 'drawer', id: 'selected-drawer' }, [
      el('div', { className: 'drawer-head' }, [
        el('div', { className: 'drawer-crumb-row' }, [
          el('button', {
            type: 'button', className: 'drawer-back', 'aria-label': 'Back to threads',
            onclick: closeThread
          }, [icon('back'), 'Back']),
          el('div', { className: 'scope-row' }, [
            el('span', { className: 'client-tag', textContent: t.workgroupName }),
            el('span', { className: 'chan-label' }, [
              icon(t.platform === 'discord' ? 'discord' : 'slack', 'ico-sm'),
              t.dmWith ? ('DM · ' + t.dmWith) : (t.channelName || 'channel')
            ])
          ]),
          el('span', { className: 'age', textContent: relAge(t.waitingSince || t.lastActiveAt) })
        ]),
        el('div', { className: 'drawer-title', textContent: t.title }),
        el('div', { className: 'drawer-actions' }, headActions)
      ]),
      el('div', { className: 'drawer-body', id: 'desk-drawer-body' }, bodyItems),
      el('div', { className: 'steer-box' }, steerNodes)
    ]);
  }

  function render() {
    var active = document.activeElement;
    var activeId = active && active.id ? active.id : null;
    var selStart = active && typeof active.selectionStart === 'number' ? active.selectionStart : null;
    var selEnd = active && typeof active.selectionEnd === 'number' ? active.selectionEnd : null;
    captureLiveDraft();

    var prevDrawer = document.getElementById('desk-drawer-body');
    var prevDrawerScroll = prevDrawer ? prevDrawer.scrollTop : null;
    var prevMain = document.getElementById('desk-main-scroll');
    var prevMainTop = prevMain ? prevMain.scrollTop : null;
    var prevMainLeft = prevMain ? prevMain.scrollLeft : null;
    var prevLaneScrolls = {};
    var root = document.getElementById('app');
    if (root && typeof root.querySelectorAll === 'function') {
      var prevLanes = root.querySelectorAll('[data-lane-scroll]');
      for (var li = 0; li < prevLanes.length; li++) {
        var lk = prevLanes[li].getAttribute('data-lane-scroll');
        if (lk) prevLaneScrolls[lk] = prevLanes[li].scrollTop;
      }
    }

    root.textContent = '';

    var totalActive = state.counts.waiting_on_you + state.counts.ready_to_review + state.counts.half_baked + state.counts.in_flight;
    var wgTabs = [
      el('button', {
        type: 'button',
        className: 'client-tab' + (state.workgroup === '' ? ' active' : ''),
        onclick: function () { state.workgroup = ''; state.channel = ''; void fetchDesk(false); }
      }, ['All', el('span', { className: 'tab-count', textContent: String(totalActive) })])
    ];
    state.workgroups.forEach(function (w) {
      wgTabs.push(el('button', {
        type: 'button',
        className: 'client-tab' + (state.workgroup === w.id ? ' active' : ''),
        onclick: function () { state.workgroup = w.id; state.channel = ''; void fetchDesk(false); }
      }, [w.name]));
    });

    var searchEl = el('input', {
      className: 'search-input',
      id: 'desk-search',
      placeholder: 'Search threads, PRs, agents… (/)',
      value: state.q,
      onkeydown: function (ev) {
        if (ev.key === 'Enter') { state.q = searchEl.value; void fetchDesk(false); }
      }
    });
    var searchTimer = null;
    searchEl.addEventListener('input', function () {
      state.q = searchEl.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () { void fetchDesk(false); }, 300);
    });

    var themeSelect = el('select', {
      className: 'theme-select',
      'aria-label': 'Color theme',
      onchange: function () { applyTheme(themeSelect.value); }
    }, THEMES.map(function (t) {
      return el('option', { value: t.id, selected: state.theme === t.id, textContent: t.label });
    }));

    var layoutSwitch = el('div', { className: 'seg-group', role: 'group', 'aria-label': 'Layout' }, [
      el('button', {
        type: 'button',
        className: 'seg-btn' + (state.layout === 'queue' ? ' active' : ''),
        title: 'Queue view',
        onclick: function () { state.layout = 'queue'; saveUiPref('nc_desk_layout', 'queue'); render(); }
      }, [icon('rows', 'ico-sm'), 'Queue']),
      el('button', {
        type: 'button',
        className: 'seg-btn' + (state.layout === 'board' ? ' active' : ''),
        title: 'Board view',
        onclick: function () { state.layout = 'board'; saveUiPref('nc_desk_layout', 'board'); render(); }
      }, [icon('columns', 'ico-sm'), 'Board'])
    ]);

    var topbar = el('header', { className: 'topbar' }, [
      el('div', { className: 'topbar-left' }, [
        el('div', { className: 'brand' }, [
          el('div', { className: 'brand-mark' }, [icon('logo')]),
          el('span', { className: 'brand-name', textContent: 'Finish-Line Desk' })
        ]),
        el('nav', { className: 'client-tabs', 'aria-label': 'Workgroup scope' }, wgTabs)
      ]),
      el('div', { className: 'topbar-right' }, [
        el('div', { className: 'search-wrap' }, [icon('search', 'ico-sm'), searchEl]),
        layoutSwitch,
        themeSelect,
        el('button', {
          type: 'button',
          className: 'btn-ghost include-btn' + (state.include === 'snoozed' ? ' active' : ''),
          onclick: function () { state.include = state.include === 'snoozed' ? 'active' : 'snoozed'; void fetchDesk(false); }
        }, [icon('moon', 'ico-sm'), 'Snoozed', el('span', { className: 'tab-count', textContent: String(state.counts.snoozed) })]),
        el('button', {
          type: 'button',
          className: 'btn-ghost include-btn' + (state.include === 'done' ? ' active' : ''),
          onclick: function () { state.include = state.include === 'done' ? 'active' : 'done'; void fetchDesk(false); }
        }, [icon('check', 'ico-sm'), 'Done', el('span', { className: 'tab-count', textContent: String(state.counts.done) })]),
        el('button', {
          type: 'button', className: 'btn-ghost account-btn',
          onclick: function () { openPairModal(''); }
        }, [icon('user', 'ico-sm'), state.pairings.length > 0 ? 'Account' : 'Pair'])
      ])
    ]);

    var chanSelect = el('select', {
      className: 'filter-select',
      'aria-label': 'Channel filter',
      onchange: function () { state.channel = chanSelect.value; void fetchDesk(false); }
    }, [el('option', { value: '', textContent: 'Channel: All' })].concat(
      state.channels.map(function (c) {
        return el('option', { value: c.id, selected: state.channel === c.id, textContent: (c.name || c.id) + ' (' + c.platform + ')' });
      })
    ));

    var agentSelect = el('select', {
      className: 'filter-select',
      'aria-label': 'Agent filter',
      onchange: function () { state.agent = agentSelect.value; void fetchDesk(false); }
    }, [el('option', { value: '', textContent: 'Agent: All' })].concat(
      state.agents.map(function (a) {
        return el('option', { value: a, selected: state.agent === a, textContent: a });
      })
    ));

    function pulseBtn(laneId, dotCls, count, label) {
      return el('button', {
        type: 'button',
        className: 'pulse-pill' + (state.laneFilter === laneId ? ' active' : ''),
        onclick: function () { state.laneFilter = state.laneFilter === laneId ? '' : laneId; render(); }
      }, [
        el('span', { className: 'dot-wrap' + (laneId === 'in_flight' && count > 0 ? ' dot-pulse' : '') }, [el('span', { className: 'dot ' + dotCls })]),
        el('strong', { textContent: String(count) }),
        label
      ]);
    }

    var pulseBar = el('section', { className: 'pulse-bar' }, [
      el('div', { className: 'pulse-metrics' }, [
        pulseBtn('waiting_on_you', 'dot-action', state.counts.waiting_on_you, 'Waiting on you'),
        pulseBtn('ready_to_review', 'dot-emerald', state.counts.ready_to_review, 'Ready to ship'),
        pulseBtn('in_flight', 'dot-flight', state.counts.in_flight, 'In flight'),
        pulseBtn('half_baked', 'dot-muted', state.counts.half_baked, 'Half-baked')
      ]),
      el('div', { className: 'pulse-filters' }, [
        chanSelect,
        agentSelect,
        el('button', {
          type: 'button', className: 'filter-toggle', role: 'switch',
          'aria-checked': state.hideCron ? 'true' : 'false',
          onclick: function () { state.hideCron = !state.hideCron; void fetchDesk(false); }
        }, [
          el('span', { className: 'toggle-track' }, [el('span', { className: 'toggle-knob' })]),
          el('span', { textContent: 'Hide cron (' + state.hiddenCronCount + ')' })
        ])
      ])
    ]);

    var laneDefs = [
      { id: 'waiting_on_you', title: 'Waiting on You', hint: 'Real approvals & open asks · oldest first', icon: 'alert', dot: 'dot-action' },
      { id: 'ready_to_review', title: 'Ready to Review / Ship', hint: 'Finished deliverables & open PRs', icon: 'ship', dot: 'dot-emerald' },
      { id: 'in_flight', title: 'In Flight', hint: 'Agents actively working right now', icon: 'pulse', dot: 'dot-flight' },
      { id: 'half_baked', title: 'Half-Baked', hint: 'Started & stalled threads', icon: 'half', dot: 'dot-muted' }
    ];

    var mainContent;
    if (state.pairings.length === 0) {
      mainContent = el('main', { className: 'workspace' }, [
        el('div', { className: 'onboard-wrap' }, [
          el('div', { className: 'onboard-card' }, [
            el('div', { className: 'brand' }, [
              el('div', { className: 'brand-mark' }, [icon('logo')]),
              el('span', { className: 'modal-title', textContent: 'Connect Finish-Line Desk' })
            ]),
            el('div', { className: 'card-reason', textContent: 'See every thread waiting on your decision, ready to ship, or stalled across your agents — and steer any of them in one click.' }),
            el('div', { className: 'onboard-steps' }, [
              el('div', { className: 'onboard-step' }, [
                icon('bot'),
                el('span', {}, ['Ask an agent to run ', el('span', { className: 'code-chip', textContent: 'ncl mobile pair' })])
              ]),
              el('div', { className: 'onboard-step' }, [
                icon('external'),
                el('span', { textContent: 'Click the link in your DM and choose Open in Finish-Line Desk (or paste it below).' })
              ])
            ]),
            el('button', {
              type: 'button', className: 'btn-primary',
              onclick: function () { openPairModal(''); }
            }, [icon('user', 'ico-sm'), 'Pair with link'])
          ])
        ]),
        renderDrawer()
      ]);
    } else if (state.include !== 'active') {
      mainContent = el('main', { className: 'workspace' }, [
        el('div', { className: 'triage-list', id: 'desk-main-scroll' },
          state.threads.length === 0
            ? [el('div', { className: 'lane-empty', textContent: 'No ' + state.include + ' threads.' })]
            : state.threads.map(renderQueueRow)
        ),
        renderDrawer()
      ]);
    } else if (state.layout === 'board') {
      var shownBoardLanes = state.laneFilter
        ? laneDefs.filter(function (l) { return l.id === state.laneFilter; })
        : laneDefs;
      mainContent = el('main', { className: 'workspace' }, [
        el('div', { className: 'board', id: 'desk-main-scroll' }, shownBoardLanes.map(function (lane) {
          var items = state.threads.filter(function (t) { return t.lane === lane.id; });
          return el('section', { className: 'lane', 'data-lane-scroll': lane.id }, [
            el('div', { className: 'lane-head' }, [
              el('div', { className: 'lane-title-wrap' }, [
                el('span', { className: 'dot-wrap' + (lane.id === 'in_flight' && items.length > 0 ? ' dot-pulse' : '') }, [el('span', { className: 'dot ' + lane.dot })]),
                el('h2', { className: 'lane-title', textContent: lane.title })
              ]),
              el('span', { className: 'lane-count', textContent: String(items.length) })
            ]),
            el('div', { className: 'lane-hint', textContent: lane.hint })
          ].concat(items.length === 0 ? [el('div', { className: 'lane-empty', textContent: 'All clear' })] : items.map(renderCard)));
        })),
        renderDrawer()
      ]);
    } else {
      var shownQueueLanes = state.laneFilter
        ? laneDefs.filter(function (l) { return l.id === state.laneFilter; })
        : laneDefs;
      mainContent = el('main', { className: 'workspace' }, [
        el('div', { className: 'queue-pane', id: 'desk-main-scroll' }, shownQueueLanes.map(function (lane) {
          var items = state.threads.filter(function (t) { return t.lane === lane.id; });
          var isCollapsed = Boolean(state.collapsed[lane.id]) && !state.laneFilter;
          return el('section', { className: 'shelf' + (isCollapsed ? ' collapsed' : '') }, [
            el('button', {
              type: 'button', className: 'shelf-head',
              onclick: function () { state.collapsed[lane.id] = !state.collapsed[lane.id]; render(); }
            }, [
              el('div', { className: 'shelf-head-left' }, [
                icon('chevron', 'ico-sm shelf-chevron'),
                el('span', { className: 'dot-wrap' + (lane.id === 'in_flight' && items.length > 0 ? ' dot-pulse' : '') }, [el('span', { className: 'dot ' + lane.dot })]),
                el('span', { className: 'shelf-title', textContent: lane.title }),
                el('span', { className: 'shelf-hint', textContent: lane.hint })
              ]),
              el('span', { className: 'shelf-count', textContent: String(items.length) })
            ]),
            !isCollapsed && el('div', { className: 'shelf-list' },
              items.length === 0
                ? [el('div', { className: 'lane-empty', textContent: 'All clear' })]
                : items.map(renderQueueRow)
            )
          ]);
        })),
        renderDrawer()
      ]);
    }

    var pairedNames = state.pairings.map(function (p) { return p.label || p.userName; }).join(' · ');
    var footer = el('footer', { className: 'statusbar' }, [
      el('div', { className: 'status-group' }, [
        el('span', { className: 'status-ok' }, [
          el('span', { className: 'dot dot-emerald' }),
          state.lastSyncedAt ? ('Live · synced ' + relAge(state.lastSyncedAt.toISOString()) + ' ago') : 'Ready'
        ]),
        pairedNames && el('span', { textContent: pairedNames })
      ]),
      el('div', { className: 'status-group' }, [
        el('span', { textContent: state.statusNote || 'Per-user scope · Auto-reopens on new activity' })
      ])
    ]);

    var shellClass = 'shell' + (state.threadOpen && selectedThread() ? ' thread-open' : '');
    root.appendChild(el('div', { className: shellClass }, [topbar, pulseBar, mainContent, footer]));

    if (prevDrawerScroll !== null) {
      var nextDrawer = document.getElementById('desk-drawer-body');
      if (nextDrawer) nextDrawer.scrollTop = prevDrawerScroll;
    }
    var nextMain = document.getElementById('desk-main-scroll');
    if (nextMain) {
      if (prevMainTop !== null) nextMain.scrollTop = prevMainTop;
      if (prevMainLeft !== null) nextMain.scrollLeft = prevMainLeft;
    }
    if (typeof root.querySelectorAll === 'function') {
      var nextLanes = root.querySelectorAll('[data-lane-scroll]');
      for (var ni = 0; ni < nextLanes.length; ni++) {
        var nk = nextLanes[ni].getAttribute('data-lane-scroll');
        if (nk && prevLaneScrolls[nk] !== undefined) nextLanes[ni].scrollTop = prevLaneScrolls[nk];
      }
    }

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
    if (ev.key === 'Escape') {
      var openModal = topModal();
      if (openModal) { closeModal(openModal); return; }
      if (state.threadOpen && isPhoneLayout()) { closeThread(); return; }
    }
    if (ev.key === '/' && document.activeElement && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
      ev.preventDefault();
      var box = document.getElementById('desk-search');
      if (box) box.focus();
    }
  });

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('popstate', function (ev) {
      traversalPending = false;
      var entryState = ev && ev.state ? ev.state : null;
      if (entryState && entryState.deskModal) {
        if (!topModal()) {
          traversalPending = true;
          history.back();
        }
        return;
      }
      dismissTopModal();
      var key = entryState ? entryState.deskThread : null;
      var target = key && isPhoneLayout()
        ? state.threads.find(function (x) { return x.threadKey === key; }) || null
        : null;
      if (openAfterTraversal) {
        var next = openAfterTraversal;
        openAfterTraversal = null;
        openThread(next);
        return;
      }
      if (target) {
        state.threadOpen = true;
        if (state.selectedUid !== target._uid) selectThread(target);
        else render();
        return;
      }
      if (!state.threadOpen) return;
      state.threadOpen = false;
      drawerEpoch += 1;
      render();
    });
  }
  if (typeof window.matchMedia === 'function') {
    var phoneMedia = window.matchMedia(PHONE_QUERY);
    if (phoneMedia && typeof phoneMedia.addEventListener === 'function') {
      phoneMedia.addEventListener('change', function () {
        if (!phoneMedia.matches && leaveThreadView()) render();
      });
    }
  }
  function syncVisualViewport() {
    var vv = window.visualViewport;
    var rootEl = document.documentElement;
    if (!vv || !rootEl || !rootEl.style || typeof rootEl.style.setProperty !== 'function') return;
    rootEl.style.setProperty('--desk-vv-height', vv.height + 'px');
    rootEl.style.setProperty('--desk-vv-top', vv.offsetTop + 'px');
  }
  if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
    window.visualViewport.addEventListener('resize', syncVisualViewport);
    window.visualViewport.addEventListener('scroll', syncVisualViewport);
    syncVisualViewport();
  }

  var pendingPairCode = (function takePairFragment() {
    var rawHash = (location.hash || '').replace(/^#/, '');
    var pairMatch = /^pair=([A-Za-z0-9_-]{43})$/.exec(rawHash);
    if (!pairMatch) return null;
    try { history.replaceState(history.state || null, '', location.pathname + location.search); } catch (e) {}
    return pairMatch[1];
  })();

  async function consumeUrlHash() {
    if (!pendingPairCode) return;
    var code = pendingPairCode;
    pendingPairCode = null;
    var res = await api('/v1/desk/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code, label: 'Finish-Line Desk' })
    });
    if (res.ok && res.data && res.data.id) {
      state.pairings.push({
        id: res.data.id,
        canSend: false,
        userName: res.data.userName,
        platform: res.data.platform,
        label: res.data.label || res.data.userName
      });
      return;
    }
    openPairModal('', (res.data && res.data.error) || 'That pairing link expired or was already used.');
  }

  render();
  void (async function () {
    await loadSession();
    var bootEntry = isPhoneLayout() && typeof history !== 'undefined' && history.state && (history.state.deskThread || history.state.deskModal) ? history.state : null;
    var bootFilters = bootEntry && state.pairings.length > 0 ? bootEntry.filters : null;
    if (bootEntry && bootEntry.deskModal) {
      traversalPending = true;
      history.back();
      bootEntry = null;
    }
    if (bootEntry) restoreFilters(bootFilters);
    await consumeUrlHash();
    await fetchDesk(false);
    if (bootEntry) {
      var reopen = state.threads.find(function (x) { return x.threadKey === bootEntry.deskThread; });
      if (reopen) {
        state.threadOpen = true;
        selectThread(reopen);
      } else {
        traversalPending = true;
        history.back();
      }
    }
  })();
  setInterval(function () {
    if (!document.hidden && state.pairings.length > 0) void fetchDesk(true);
  }, POLL_MS);
})();
`;

export const DESK_PAGE = {
  csp: `default-src 'none'; script-src ${inlineHash(DESK_SCRIPT)}; style-src ${inlineHash(DESK_STYLE)}; img-src 'self' blob: data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  html: `<!doctype html>
<html lang="en" data-theme="obsidian">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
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
