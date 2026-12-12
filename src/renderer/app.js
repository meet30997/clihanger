'use strict';

const DEFAULT_APPEARANCE = {
  effectiveAppearance: 'light',
  selectionBackground: '#b3d7ff',
  selectionForeground: '#000000',
  selectionInactiveBackground: '#dcdce0',
};

let state = {
  projects: [], sessions: [], agents: {}, lastActiveSessionId: null,
  appearance: DEFAULT_APPEARANCE,
};
let appearance = { ...DEFAULT_APPEARANCE };
let changesSessionId = null;
const gitSummaries = {};   // sessionId → { files, added, removed, scope } | { error }
let activeId = null;
const statuses = {};   // sessionId → status
const statusMetadata = {}; // sessionId → { waitingSince, snoozed, promptKind, seen, reason, tailExcerpt }

/** Mirrors `status.isWaiting` in main: a reply you have looked at is no longer waiting. */
function isWaitingStatus(sessionId) {
  const meta = statusMetadata[sessionId];
  return statuses[sessionId] === 'needs_input' && !meta?.snoozed
    && !(meta?.promptKind === 'reply' && meta?.seen);
}

/** Class list for a status dot; a stale status is the last one observed, not a current one. */
function statusDotClass(status, meta) {
  return 'status-dot status-' + status + (meta?.snoozed ? ' snoozed' : '') + (meta?.stale ? ' stale' : '');
}
function readableStatus(status, meta) {
  return status.replace('_', ' ') + (meta?.snoozed ? ' (snoozed)' : '') + (meta?.stale ? ' (not current)' : '');
}
const collapsedProjects = new Set();
try {
  const saved = JSON.parse(localStorage.getItem('hangar.collapsedProjects') || '[]');
  if (Array.isArray(saved)) saved.filter((id) => typeof id === 'string').forEach((id) => collapsedProjects.add(id));
} catch {}
let portsError = null;
let portRows = [];
let portsCheckedAt = null;
let portsView = false;
let roomProjectId = null;
let lastRoomProjectId = null;
let portsGrouped = true;
let selectedPortKey = null;
let portsRequest = 0;
let openLauncherProjectId = null;
let projectPresetsCache = {};
let activePresetModal = null;

const $ = (sel) => document.querySelector(sel);

// The stored ID survives parking and restart; never derive identity from row order.
function sessionDisplayName(session) {
  const agentLabel = state.agents[session.agentId]?.label || session.agentId;
  const fallback = state.agents[session.agentId]?.kind === 'shell'
    ? `${agentLabel} · ${session.id.replace(/^s_/, '')}` : (session.pending ? 'Untitled chat' : 'New chat');
  return session.title || session.autoTitle || fallback;
}

/** Room members are listed in their project's Team Room instead of the sidebar. */
function isRoomMember(session) {
  const agent = state.agents[session.agentId];
  return !!(session.inRoom && session.projectId && agent && agent.kind !== 'shell');
}

async function setRoomMember(sessionId, member) {
  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session?.projectId) return;
  try {
    state = await window.hangar.setRoomMember(session.projectId, sessionId, member);
    render();
    showToast(member ? `“${sessionDisplayName(session)}” joined the Team Room` : `“${sessionDisplayName(session)}” left the Team Room`);
  } catch (err) {
    showError(err.message);
  }
}

function submittedChatTitle(sessionId, term, data) {
  if (data !== '\r') return undefined;
  const session = state.sessions.find((s) => s.id === sessionId);
  const agent = session && state.agents[session.agentId];
  if (!agent?.chatPromptPattern || agent.kind === 'shell' || statuses[sessionId] === 'exited') return undefined;
  try {
    const buffer = term.buffer.active;
    const line = buffer.getLine(buffer.baseY + buffer.cursorY);
    // Empty-input placeholders are painted after the cursor. A title must
    // contain actual text before it; multiline/hidden editors use backfill.
    const beforeCursor = line?.translateToString(true, 0, buffer.cursorX) || '';
    const pattern = new RegExp(agent.chatPromptPattern, 'u');
    const typed = beforeCursor.match(pattern)?.[1]?.trim();
    if (!typed || typed.startsWith('/')) return undefined;
    const full = line.translateToString(true).match(pattern)?.[1]?.trim();
    return [...(full || typed)].slice(0, 100).join('');
  } catch { return undefined; }
}

function sessionContext(session) {
  const project = state.projects.find((p) => p.id === session.projectId);
  return [sessionDisplayName(session), state.agents[session.agentId]?.label || session.agentId,
    project?.name || 'Unassigned', session.launchPath || session.worktreePath || project?.path,
    session.note].filter(Boolean).join('\n');
}

// Full context is exposed to assistive technology through aria-label, and to
// sighted users only on request (the switcher's Details button), never on hover.
let identityAnchor = null;
function setFullContext(el, text) {
  el.dataset.fullContext = text;
  el.setAttribute('aria-label', text);
  if (identityAnchor === el) {
    requestAnimationFrame(() => {
      if (identityAnchor === el) showIdentityDetail(el);
    });
  }
}
function hideIdentityDetail() {
  $('#identity-detail').hidden = true;
  identityAnchor?.removeAttribute('aria-describedby');
  identityAnchor = null;
}
function showIdentityDetail(el) {
  if (!el?.dataset.fullContext) return;
  hideIdentityDetail();
  identityAnchor = el;
  const detail = $('#identity-detail');
  detail.textContent = el.dataset.fullContext;
  detail.hidden = false;
  el.setAttribute('aria-describedby', 'identity-detail');
  const rect = el.getBoundingClientRect();
  detail.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - detail.offsetWidth - 8))}px`;
  const below = rect.bottom + 6;
  detail.style.top = `${Math.max(8, below + detail.offsetHeight <= window.innerHeight - 8
    ? below : rect.top - detail.offsetHeight - 6)}px`;
}
document.addEventListener('focusout', hideIdentityDetail);
document.addEventListener('pointerdown', hideIdentityDetail);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideIdentityDetail(); });
window.addEventListener('resize', hideIdentityDetail);
document.addEventListener('scroll', hideIdentityDetail, true);

const TERMINAL_THEMES = {
  dark: {
    // Every colour except black is >= 4.8:1 on the background.
    background: '#181818', foreground: '#ececec', cursor: '#8fb4ff',
    black: '#3a3a3c', red: '#ff6b61', green: '#4fd17a', yellow: '#e5c07b',
    blue: '#5aa9ff', magenta: '#d78bf0', cyan: '#4fd0d6', white: '#d6d6db',
    brightBlack: '#8a8a90', brightRed: '#ff8a80', brightGreen: '#7ee59b',
    brightYellow: '#ffd479', brightBlue: '#8cc4ff', brightMagenta: '#e5a8f7',
    brightCyan: '#7ee4e8', brightWhite: '#ffffff',
  },
  light: {
    background: '#ffffff', foreground: '#1d1d1f', cursor: '#0066cc',
    black: '#1d1d1f', red: '#b42318', green: '#18794e', yellow: '#765f00',
    blue: '#005ea8', magenta: '#8f3f71', cyan: '#006d77', white: '#4a4a4f',
    brightBlack: '#6e6e73', brightRed: '#d70015', brightGreen: '#1a7f37',
    brightYellow: '#8a6d00', brightBlue: '#0066cc', brightMagenta: '#a23b8e',
    brightCyan: '#007f8b', brightWhite: '#1d1d1f',
  },
};

function terminalTheme() {
  return { ...TERMINAL_THEMES[appearance.effectiveAppearance === 'light' ? 'light' : 'dark'] };
}

/* A selection must look the same whoever paints it — xterm here, tmux via
   `mode-style`, or app chrome via `::selection`. Main supplies the current
   macOS selected-text colours and broadcasts changes. */
function applyAppearance(next) {
  if (!next) return;
  appearance = { ...DEFAULT_APPEARANCE, ...next };
  const root = document.documentElement.style;
  root.setProperty('--selection', appearance.selectionBackground);
  root.setProperty('--selection-text', appearance.selectionForeground);
  root.setProperty('--selection-inactive', appearance.selectionInactiveBackground);

  document.documentElement.dataset.theme = appearance.effectiveAppearance;

  if (typeof terms !== 'undefined') {
    for (const { term } of terms.values()) {
      term.options.theme = {
        ...terminalTheme(),
        selectionBackground: appearance.selectionBackground,
        selectionForeground: appearance.selectionForeground,
        selectionInactiveBackground: appearance.selectionInactiveBackground,
      };
    }
  }
}

/* ---------- Terminal Configuration & Helpers ---------- */
const DEFAULT_FONT_SIZE = 13;
const MIN_FONT_SIZE = 9;
const MAX_FONT_SIZE = 32;
let currentFontSize = Number(localStorage.getItem('hangar:font-size')) || DEFAULT_FONT_SIZE;

function setFontSize(size) {
  currentFontSize = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, size));
  localStorage.setItem('hangar:font-size', String(currentFontSize));
  if (typeof terms !== 'undefined') {
    for (const { term } of terms.values()) {
      term.options.fontSize = currentFontSize;
    }
    scheduleRefit();
  }
}

function getMacOptionIsMeta() {
  const stored = localStorage.getItem('hangar:mac-option-is-meta');
  return stored !== null ? stored === 'true' : false;
}

function setMacOptionIsMeta(val) {
  localStorage.setItem('hangar:mac-option-is-meta', String(val));
  if (typeof terms !== 'undefined') {
    for (const { term } of terms.values()) {
      term.options.macOptionIsMeta = val;
    }
  }
}

async function clearTerminal(sessionId) {
  const entry = terms.get(sessionId);
  if (!entry) return;
  try {
    await window.hangar.clearTerminal(sessionId);
    entry.term.clear();
    updateCopyModeBadge(sessionId, { inCopyMode: false, scrollPosition: 0 });
  } catch (err) {
    showError(`Could not clear terminal: ${err.message}`);
  }
}

function clearActiveTerminal() {
  if (hasActiveTerminal() && !document.activeElement?.closest('#inspector-room')) return clearTerminal(activeId);
}

function hasActiveTerminal() {
  const session = state.sessions.find((s) => s.id === activeId);
  return !portsView && !roomProjectId && !!session && !session.pending && !parkedStarts.has(activeId) && terms.has(activeId);
}


/* ---------- Icons ----------
   Inline SVG on a 16-grid. Glyph characters (⟳ ▾ × ⚠️) fall back to whatever
   font on the system happens to carry them, so they landed at the wrong weight,
   size and baseline; these follow `currentColor` and the surrounding metrics. */

const ICONS = {
  activity:     '<path d="M1.5 8h3l2-5 3 10 2-5h3"/>',
  folder:       '<path d="M2 5a1.5 1.5 0 0 1 1.5-1.5h3L8 5h4.5A1.5 1.5 0 0 1 14 6.5v5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1Z"/>',
  inspector:    '<rect x="2" y="3" width="12" height="10" rx="2"/><path d="M10 3v10"/>',
  plus:         '<path d="M8 3.75v8.5M3.75 8h8.5"/>',
  close:        '<path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5"/>',
  chevronDown:  '<path d="M4 6.25L8 10.25l4-4"/>',
  refresh:      '<path d="M13.1 8a5.1 5.1 0 1 1-1.6-3.7"/><path d="M13.4 2.4v2.9h-2.9"/>',
  sidebar:      '<rect x="2" y="3" width="12" height="10" rx="2"/><path d="M6.4 3v10"/>',
  warning:      '<path d="M8 2.6l5.9 10.2H2.1z"/><path d="M8 6.4v3"/><path d="M8 11.1h.01"/>',
  terminal:     '<path d="M3 4.25L6.5 8 3 11.75"/><path d="M8 11.75h5"/>',
  pencil:       '<path d="M11.5 2.5l2 2-8 8H3v-2.5l8.5-8.5z"/><path d="M10 4l2 2"/>',
  handoff:      '<rect x="5" y="5" width="9" height="9" rx="2"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"/>',
  search:       '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/>',
  package:      '<path d="M8 2.5L2.5 5.5v5L8 13.5l5.5-3V5.5L8 2.5z"/><path d="M2.5 5.5L8 8.5l5.5-3"/><path d="M8 8.5v5"/>',
  folder:       '<path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-7.5z"/>',
  folderPlus:   '<path d="M6.5 12.5h-3a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3L8 5h4.5a1 1 0 0 1 1 1v1"/><path d="M11.5 9v5M9 11.5h5"/>',
  chat:         '<path d="M3 4.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6l-3 2.5v-9.5a1 1 0 0 1 1-1z"/>',
  check:        '<path d="M3.5 8.5l3 3 6-6"/>',
  stop:         '<rect x="4.25" y="4.25" width="7.5" height="7.5" rx="1.5"/>',
  help:         '<circle cx="8" cy="8" r="6"/><path d="M6.25 6a1.75 1.75 0 1 1 2.7 1.45C8.2 7.9 8 8.2 8 9"/><path d="M8 11h.01"/>',
  settings:     '<path d="M2.5 4h11M2.5 8h11M2.5 12h11"/><circle cx="5.5" cy="4" r="1.5"/><circle cx="10.5" cy="8" r="1.5"/><circle cx="6.5" cy="12" r="1.5"/>',
  more:         '<circle cx="3" cy="8" r="1"/><circle cx="8" cy="8" r="1"/><circle cx="13" cy="8" r="1"/>',
};

function iconSvg(name, extraClass = '') {
  return `<svg class="icon${extraClass ? ' ' + extraClass : ''}" viewBox="0 0 16 16" `
       + `aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
}

/** Fill the icon slots that live in index.html. */
function mountStaticIcons() {
  const slots = [
    ['#add-project', 'folderPlus'],
    ['#new-terminal', 'terminal'],
    ['#sidebar-search .icon-slot', 'search'],
    ['#sidebar-more .icon-slot', 'more'],
    ['#sidebar-help .icon-slot', 'help'],
    ['#sidebar-settings .icon-slot', 'settings'],
    ['#help-close .icon-slot', 'close'],
    ['#sidebar-collapse', 'sidebar'],
    ['#sidebar-expand .icon-slot', 'sidebar'],
    ['#ports-refresh', 'refresh'],
    ['#sidebar-ports .icon-slot', 'activity'],
    ['#inspector-toggle', 'inspector'],
    ['#topbar-files', 'folder'],
    ['.ports-search .icon-slot', 'search'],
    ['#next-waiting .icon-slot', 'chat'],
    ['#no-tmux-banner .banner-icon', 'warning'],
    ['#breadcrumb-icon', 'pencil'],
    ['#topbar-handoff .btn-icon', 'handoff'],
    ['#switcher-search-icon', 'search'],
  ];
  document.querySelectorAll('[data-icon]').forEach((el) => { el.innerHTML = iconSvg(el.dataset.icon); });
  for (const [sel, name] of slots) {
    const el = $(sel);
    if (el) el.innerHTML = iconSvg(name);
  }
}

/* ---------- UI Notifications / Toasts ---------- */

function showError(msg) {
  const container = $('#toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = 'toast toast-error';
  toast.textContent = msg;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 0.3s ease';
    setTimeout(() => toast.remove(), 300);
  }, 4000);
}

function showToast(msg) {
  const container = $('#toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = 'toast toast-copied';
  toast.textContent = msg;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 0.3s ease';
    setTimeout(() => toast.remove(), 300);
  }, 2500);
}

function formatDuration(sec) {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

let copiedToast = null;
let copiedToastHideTimer = null;
let copiedToastRemoveTimer = null;

function showCopiedIndicator() {
  const container = $('#toast-container');
  if (!container) return;

  clearTimeout(copiedToastHideTimer);
  clearTimeout(copiedToastRemoveTimer);
  if (!copiedToast?.isConnected) {
    copiedToast = document.createElement('div');
    copiedToast.className = 'toast toast-copied';
    copiedToast.textContent = 'Copied to clipboard';
    container.appendChild(copiedToast);
  }

  copiedToast.style.transition = 'none';
  copiedToast.style.opacity = '1';
  copiedToastHideTimer = setTimeout(() => {
    copiedToast.style.transition = 'opacity 0.2s ease';
    copiedToast.style.opacity = '0';
    copiedToastRemoveTimer = setTimeout(() => {
      copiedToast?.remove();
      copiedToast = null;
    }, 200);
  }, 1100);
}

/* ---------- In-App Modal Dialog (HIG / Confirmation / Input) ---------- */

let modalResolve = null;

const FOCUSABLE = 'button, input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** Keep Tab and Shift-Tab inside an open dialog, skipping hidden and disabled controls. */
function cycleFocus(event, container) {
  const controls = [...container.querySelectorAll(FOCUSABLE)]
    .filter((el) => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);
  if (!controls.length) return;
  event.preventDefault();
  const index = controls.indexOf(document.activeElement);
  const next = index < 0 ? (event.shiftKey ? controls.length - 1 : 0)
    : (index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length;
  controls[next].focus();
}

/** Return focus to whatever opened an overlay, unless the closing action already moved it elsewhere. */
function restoreFocusFrom(container, opener) {
  const active = document.activeElement;
  const stranded = !active || active === document.body || container.contains(active);
  if (stranded && opener?.isConnected && opener.getClientRects().length) opener.focus();
}

function showModal({ title, message, inputPlaceholder = null, defaultValue = '', confirmText = 'Confirm', cancelText = 'Cancel', isDanger = false, choices = null }) {
  const modal = $('#modal');
  const titleEl = $('#modal-title');
  const bodyEl = $('#modal-body');
  const confirmBtn = $('#modal-confirm');
  const cancelBtn = $('#modal-cancel');

  titleEl.textContent = title;
  bodyEl.innerHTML = '';

  const msgP = document.createElement('div');
  msgP.textContent = message;
  bodyEl.appendChild(msgP);

  let inputEl = null;
  if (choices?.length) {
    inputEl = document.createElement('select');
    inputEl.size = Math.min(8, Math.max(2, choices.length));
    inputEl.setAttribute('aria-label', title);
    for (const choice of choices) {
      const option = document.createElement('option');
      option.value = choice.value;
      option.textContent = choice.label;
      inputEl.appendChild(option);
    }
    inputEl.value = choices.some((choice) => choice.value === defaultValue) ? defaultValue : choices[0].value;
    bodyEl.appendChild(inputEl);
  } else if (inputPlaceholder !== null) {
    inputEl = document.createElement('input');
    inputEl.type = 'text';
    inputEl.placeholder = inputPlaceholder;
    inputEl.value = defaultValue;
    inputEl.setAttribute('aria-label', title);
    bodyEl.appendChild(inputEl);
  }

  // The destructive weight is a class, not an inline colour: the palette lives
  // in style.css and nothing here should name a token.
  confirmBtn.textContent = confirmText;
  cancelBtn.textContent = cancelText;
  confirmBtn.className = isDanger ? 'btn-primary btn-danger' : 'btn-primary';

  const opener = document.activeElement;
  modal.hidden = false;
  // A destructive action is never the Return default: it takes a deliberate
  // Tab or click, as in a macOS alert.
  if (inputEl) {
    inputEl.focus();
    inputEl.select?.();
  } else {
    (isDanger ? cancelBtn : confirmBtn).focus();
  }

  return new Promise((resolve) => {
    modalResolve = (confirmed) => {
      modal.hidden = true;
      const val = inputEl ? inputEl.value.trim() : null;
      modalResolve = null;
      restoreFocusFrom(modal, opener);
      resolve({ confirmed, value: val });
    };

    confirmBtn.onclick = () => modalResolve(true);
    cancelBtn.onclick = () => modalResolve(false);

    modal.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Tab') {
        cycleFocus(e, modal);
      } else if (e.key === 'Escape' && modalResolve) {
        e.preventDefault();
        modalResolve(false);
      }
    };

    if (inputEl) {
      inputEl.onkeydown = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); modalResolve(true); }
      };
    }
  });
}

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && modalResolve) {
    modalResolve(false);
  }
});

/* ---------- Sidebar menu ---------- */

const moreButton = $('#sidebar-more');
const moreMenu = $('#sidebar-menu');
const moreItems = [...moreMenu.querySelectorAll('[role="menuitem"]')];

function closeMoreMenu() {
  if (!moreMenu.matches(':popover-open')) return;
  const restore = moreMenu.contains(document.activeElement);
  moreMenu.hidePopover();
  moreButton.setAttribute('aria-expanded', 'false');
  if (restore) moreButton.focus();
}

function openMoreMenu(last = false) {
  closeLauncher();
  moreMenu.showPopover();
  const rect = moreButton.getBoundingClientRect();
  moreMenu.style.left = `${Math.max(8, Math.min(rect.right - moreMenu.offsetWidth, innerWidth - moreMenu.offsetWidth - 8))}px`;
  moreMenu.style.top = `${Math.max(8, rect.top - moreMenu.offsetHeight - 6)}px`;
  moreButton.setAttribute('aria-expanded', 'true');
  moreItems[last ? moreItems.length - 1 : 0].focus();
}

moreButton.addEventListener('click', (event) => {
  event.preventDefault();
  if (moreMenu.matches(':popover-open')) closeMoreMenu();
  else openMoreMenu();
});
moreButton.addEventListener('keydown', (event) => {
  if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  openMoreMenu(event.key === 'ArrowUp');
});
moreMenu.addEventListener('toggle', () => {
  moreButton.setAttribute('aria-expanded', String(moreMenu.matches(':popover-open')));
});
// Restore the visible trigger before a menu item opens its modal dialog.
moreMenu.addEventListener('click', (event) => {
  if (event.target.closest('[role="menuitem"]')) closeMoreMenu();
}, true);
moreMenu.addEventListener('keydown', (event) => {
  event.stopPropagation();
  if (event.key === 'Tab') { closeMoreMenu(); return; }
  if (event.key === 'Escape') {
    event.preventDefault();
    closeMoreMenu();
    return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const index = moreItems.indexOf(document.activeElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? moreItems.length - 1
    : (index + (event.key === 'ArrowDown' ? 1 : -1) + moreItems.length) % moreItems.length;
  moreItems[next].focus();
});
window.addEventListener('resize', closeMoreMenu);

/* ---------- Help ---------- */

const helpDialog = $('#help-dialog');
const helpTabs = [...helpDialog.querySelectorAll('[role="tab"]')];
let helpOpener = null;

function selectHelpTab(tab) {
  for (const item of helpTabs) {
    const selected = item === tab;
    item.setAttribute('aria-selected', String(selected));
    item.tabIndex = selected ? 0 : -1;
    document.getElementById(item.getAttribute('aria-controls')).hidden = !selected;
  }
  helpDialog.querySelector('.help-content').scrollTop = 0;
}

function openHelp() {
  if (helpDialog.open || $('#settings-dialog').open) return;
  // Keep existing dialogs intact; Help must not cover a pending decision.
  if (modalResolve || !$('#preset-modal').hidden || !$('#handoff-modal').hidden
    || !$('#breadcrumb-editor').classList.contains('hidden')) return;
  closeMoreMenu();
  helpOpener = document.activeElement;
  selectHelpTab(helpTabs[0]);
  helpDialog.showModal();
}

function closeHelp() {
  if (!helpDialog.open) return;
  helpDialog.close();
  restoreFocusFrom(helpDialog, helpOpener);
  helpOpener = null;
}

$('#sidebar-help').addEventListener('click', openHelp);
$('#empty-help').addEventListener('click', openHelp);
$('#help-close').addEventListener('click', closeHelp);
$('#help-done').addEventListener('click', closeHelp);
helpDialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  closeHelp();
});
window.addEventListener('hangar:help', openHelp);
for (const tab of helpTabs) tab.addEventListener('click', () => selectHelpTab(tab));
helpDialog.querySelector('[role="tablist"]').addEventListener('keydown', (event) => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const index = helpTabs.indexOf(document.activeElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? helpTabs.length - 1
    : (index + (event.key === 'ArrowRight' ? 1 : -1) + helpTabs.length) % helpTabs.length;
  selectHelpTab(helpTabs[next]);
  helpTabs[next].focus();
});

// Capture before application shortcuts and Escape handlers. Native <dialog>
// makes the workspace inert; the close handler restores the opener's focus.
window.addEventListener('keydown', (event) => {
  if ($('#settings-dialog').open) return;
  const helpShortcut = event.metaKey && !event.ctrlKey && !event.altKey
    && !event.shiftKey && event.key === '/';
  if (!helpDialog.open) {
    if (helpShortcut) {
      event.preventDefault();
      event.stopImmediatePropagation();
      openHelp();
    }
    return;
  }
  if (event.key === 'Escape' || helpShortcut) {
    event.preventDefault();
    event.stopImmediatePropagation();
    closeHelp();
  } else if (event.metaKey || event.ctrlKey) {
    // Selection/copy and the system quit/hide/minimize/close shortcuts stay
    // available in the guide; workspace actions stay put.
    if (!['a', 'c', 'q', 'h', 'm', 'w'].includes(event.key.toLowerCase())) event.preventDefault();
    event.stopImmediatePropagation();
  } else if (event.key === 'Tab') {
    cycleFocus(event, helpDialog);
    event.stopImmediatePropagation();
  }
}, { capture: true });

/* ---------- Context Menu for Sidebar ---------- */

let ctxTargetSessionId = null;
const ctxMenu = $('#context-menu');

// The native menu is suppressed for the whole window, not just the terminal
// subtree: xterm's helper textarea, link overlays, and the sidebar all sit in
// different trees, and any one of them reaching the default handler puts a
// system menu on screen. Propagation is left alone so the sidebar's own
// oncontextmenu can still open the app menu below.
document.addEventListener('contextmenu', (event) => event.preventDefault(), { capture: true });
// A file dropped anywhere but a terminal would otherwise navigate the window to it.
document.addEventListener('dragover', (event) => event.preventDefault());
document.addEventListener('drop', (event) => event.preventDefault());

let ctxOpener = null;

function showContextMenu(x, y, sessionId, opener = null) {
  hideIdentityDetail();
  ctxTargetSessionId = sessionId;
  ctxOpener = opener;
  ctxMenu.style.left = `${Math.min(x, window.innerWidth - 180)}px`;
  ctxMenu.style.top = `${Math.min(y, window.innerHeight - 200)}px`;

  const meta = statusMetadata[sessionId] || {};
  const isWaiting = statuses[sessionId] === 'needs_input';
  const snoozeItem = $('#ctx-snooze');
  if (snoozeItem) {
    if (isWaiting) {
      snoozeItem.hidden = false;
      snoozeItem.textContent = meta.snoozed ? 'Unsnooze Attention' : 'Snooze Attention';
    } else {
      snoozeItem.hidden = true;
    }
  }

  const target = state.sessions.find((s) => s.id === sessionId);
  const roomItem = $('#ctx-room');
  const targetAgent = state.agents[target?.agentId];
  roomItem.hidden = !target?.projectId || !targetAgent || targetAgent.kind === 'shell';
  roomItem.textContent = target && isRoomMember(target) ? 'Remove from Team Room' : 'Add to Team Room';

  ctxMenu.hidden = false;
  if (opener) ctxMenuItems()[0]?.focus();
}

function hideContextMenu() {
  if (ctxMenu.hidden) return;
  ctxMenu.hidden = true;
  ctxTargetSessionId = null;
  restoreFocusFrom(ctxMenu, ctxOpener);
  ctxOpener = null;
}

const ctxMenuItems = () => [...ctxMenu.querySelectorAll('.ctx-item')].filter((item) => !item.hidden);

/** Open the session menu from the keyboard (⇧F10, or VoiceOver's menu command), under the row. */
function showContextMenuFor(row, sessionId, event) {
  if (event?.clientX || event?.clientY) {
    showContextMenu(event.clientX, event.clientY, sessionId);
    return;
  }
  const rect = row.getBoundingClientRect();
  showContextMenu(rect.left + 24, rect.bottom, sessionId, row);
}

// A mouse press must not pull focus out of the terminal; keyboard use moves it in deliberately.
ctxMenu.addEventListener('mousedown', (e) => e.preventDefault());
ctxMenu.addEventListener('keydown', (e) => {
  const items = ctxMenuItems();
  const index = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const step = e.key === 'ArrowDown' ? 1 : -1;
    items[(index + step + items.length) % items.length]?.focus();
  } else if (e.key === 'Home' || e.key === 'End') {
    e.preventDefault();
    items[e.key === 'Home' ? 0 : items.length - 1]?.focus();
  } else if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    document.activeElement?.click();
  } else if (e.key === 'Tab') {
    e.preventDefault();
    hideContextMenu();
  }
});

/* ---------- Native Context Menu for Terminal ---------- */

const hoveredTerminalLinks = new Map();

/* ---------- Terminal In-Pane Search (⌘F) ---------- */

let termSearchQuery = '';
let termSearchMatchCount = 0;
let currentTermSearchIdx = -1;
let termSearchRequest = 0;
let termSearchQueue = Promise.resolve();

function queueTermSearch(sessionId, query, direction, request) {
  // tmux searches move a shared copy cursor. Keep steps in order and skip
  // queued work whose query or session was replaced before it could start.
  const search = termSearchQueue.catch(() => {}).then(() => {
    if (request !== termSearchRequest || sessionId !== activeId || $('#term-search').hidden) return null;
    return window.hangar.searchTerminal(sessionId, query, direction);
  });
  termSearchQueue = search;
  return search;
}

function openTermSearch() {
  if (!hasActiveTerminal() || document.activeElement?.closest('#inspector-room')) return;
  const searchEl = $('#term-search');
  if (!searchEl) return;
  searchEl.hidden = false;
  const input = $('#term-search-input');
  if (input) {
    input.focus();
    input.select();
    if (input.value) runTermSearch(input.value);
  }
}

function closeTermSearch() {
  const searchEl = $('#term-search');
  if (!searchEl) return;
  searchEl.hidden = true;
  termSearchRequest++;
  termSearchQuery = '';
  termSearchMatchCount = 0;
  currentTermSearchIdx = -1;
  const countEl = $('#term-search-count');
  if (countEl) countEl.textContent = '';
  if (hasActiveTerminal()) {
    terms.get(activeId).term.focus();
  }
}

async function runTermSearch(query) {
  const request = ++termSearchRequest;
  termSearchQuery = (query || '').trim() ? query : '';
  termSearchMatchCount = 0;
  currentTermSearchIdx = -1;
  const countEl = $('#term-search-count');
  if (countEl) countEl.textContent = '';

  if (!termSearchQuery || !activeId || !terms.has(activeId)) {
    return;
  }

  const sessionId = activeId;
  try {
    const result = await queueTermSearch(sessionId, termSearchQuery, 'start', request);
    if (!result || request !== termSearchRequest || sessionId !== activeId) return;
    termSearchMatchCount = result.matchCount;
    currentTermSearchIdx = result.matchCount > 0 ? 0 : -1;
    if (countEl) countEl.textContent = result.matchCount > 0 ? `1 of ${result.matchCount}` : '0 of 0';
    updateCopyModeBadge(sessionId, result);
  } catch (err) {
    if (request === termSearchRequest && sessionId === activeId && countEl) countEl.textContent = 'Search failed';
  }
}

async function navigateTermSearch(step) {
  if (termSearchMatchCount === 0 || !activeId || !termSearchQuery) return;
  const request = termSearchRequest;
  const sessionId = activeId;
  const direction = step < 0 ? 'previous' : 'next';
  try {
    const result = await queueTermSearch(sessionId, termSearchQuery, direction, request);
    if (!result || request !== termSearchRequest || sessionId !== activeId) return;
    termSearchMatchCount = result.matchCount;
    if (termSearchMatchCount === 0) {
      currentTermSearchIdx = -1;
      const countEl = $('#term-search-count');
      if (countEl) countEl.textContent = '0 of 0';
      updateCopyModeBadge(sessionId, result);
      return;
    }
    currentTermSearchIdx = (currentTermSearchIdx + step + termSearchMatchCount) % termSearchMatchCount;
    const countEl = $('#term-search-count');
    if (countEl) countEl.textContent = `${currentTermSearchIdx + 1} of ${termSearchMatchCount}`;
    updateCopyModeBadge(sessionId, result);
  } catch {
    if (request === termSearchRequest && sessionId === activeId) $('#term-search-count').textContent = 'Search failed';
  }
}

$('#term-search-input')?.addEventListener('input', (e) => {
  runTermSearch(e.target.value);
});

$('#term-search-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (e.shiftKey) navigateTermSearch(-1);
    else navigateTermSearch(1);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeTermSearch();
  }
});

$('#term-search-prev')?.addEventListener('click', () => navigateTermSearch(-1));
$('#term-search-next')?.addEventListener('click', () => navigateTermSearch(1));
$('#term-search-close')?.addEventListener('click', () => closeTermSearch());

/* ---------- Copy Mode / Scroll Position Indicator ---------- */

const terminalScrollStates = new Map();
const pendingScrollStateChecks = new Set();
const scrollStateRefreshTimers = new Map();

function updateCopyModeBadge(sessionId, nextState) {
  const state = {
    inCopyMode: !!nextState?.inCopyMode,
    scrollPosition: Math.max(0, Number(nextState?.scrollPosition) || 0),
  };
  terminalScrollStates.set(sessionId, state);
  if (sessionId !== activeId) return;
  const badge = $('#copy-mode-badge');
  if (!badge) return;
  if (state.inCopyMode) {
    badge.hidden = false;
    const textEl = $('#copy-mode-text');
    if (textEl) {
      textEl.textContent = state.scrollPosition > 0
        ? `Scrolled up (${state.scrollPosition} lines)`
        : 'Copy mode';
    }
  } else {
    badge.hidden = true;
  }
}

async function refreshTerminalScrollState(sessionId) {
  try {
    const next = await window.hangar.getTerminalScrollState(sessionId);
    updateCopyModeBadge(sessionId, next);
  } catch {}
}

function scheduleTerminalScrollStateRefresh(sessionId) {
  pendingScrollStateChecks.add(sessionId);
  clearTimeout(scrollStateRefreshTimers.get(sessionId));
  scrollStateRefreshTimers.set(sessionId, setTimeout(() => {
    scrollStateRefreshTimers.delete(sessionId);
    pendingScrollStateChecks.delete(sessionId);
    refreshTerminalScrollState(sessionId);
  }, 80));
}

async function scrollActiveTerminalToBottom() {
  if (!activeId) return;
  const sessionId = activeId;
  try {
    const next = await window.hangar.scrollTerminalToBottom(sessionId);
    updateCopyModeBadge(sessionId, next);
    terms.get(sessionId)?.term.focus();
  } catch {}
}

$('#copy-mode-exit')?.addEventListener('click', scrollActiveTerminalToBottom);

/* ---------- The "New" launcher popover ---------- */

/** Shut the open launcher, if any. Returns whether anything closed. */
function closeLauncher() {
  if (openLauncherProjectId === null) return false;
  openLauncherProjectId = null;
  render();
  return true;
}

window.addEventListener('click', (event) => {
  hideContextMenu();
  if (event.target && event.target.id === 'preset-modal') {
    closePresetModal();
  }
  if (event.target && event.target.id === 'handoff-modal') {
    closeHandoffModal();
  }

  const inLauncher = event.target instanceof Element
    && event.target.closest('.project-launcher');
  if (!inLauncher) closeLauncher();

  const inBreadcrumb = event.target instanceof Element
    && (event.target.closest('#breadcrumb-editor') || event.target.closest('#breadcrumb-pill'));
  if (!inBreadcrumb) closeBreadcrumbEditor();

  const inPopover = event.target instanceof Element
    && event.target.closest('#status-popover, .status-dot, #current-status');
  if (!inPopover) hideStatusPopover();
});

// Escape unwinds one layer at a time; the modal owns it while it is up.
window.addEventListener('keydown', (event) => {
  if ($('#settings-dialog').open) return;
  if (event.key !== 'Escape' || modalResolve) return;
  if (!$('#switcher').hidden) {
    event.preventDefault();
    event.stopImmediatePropagation();
    closeSwitcher();
    return;
  }
  const handoffModal = $('#handoff-modal');
  if (handoffModal && !handoffModal.hidden) { closeHandoffModal(); return; }
  const presetModal = $('#preset-modal');
  if (presetModal && !presetModal.hidden) { closePresetModal(); return; }
  const popover = $('#status-popover');
  if (popover && !popover.classList.contains('hidden')) { hideStatusPopover(); return; }
  const editor = $('#breadcrumb-editor');
  if (editor && !editor.classList.contains('hidden')) {
    event.preventDefault();
    event.stopImmediatePropagation();
    closeBreadcrumbEditor();
    return;
  }
  const termSearch = $('#term-search');
  if (termSearch && !termSearch.hidden) {
    event.preventDefault();
    event.stopImmediatePropagation();
    closeTermSearch();
    return;
  }
  if (!ctxMenu.hidden) { hideContextMenu(); return; }
  const copyBadge = $('#copy-mode-badge');
  if (copyBadge && !copyBadge.hidden && activeId) {
    event.preventDefault();
    event.stopImmediatePropagation();
    scrollActiveTerminalToBottom();
    return;
  }
  closeLauncher();
}, { capture: true });


$('#ctx-note')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const id = ctxTargetSessionId;
  hideContextMenu();
  if (!id) return;
  if (id !== activeId) selectSession(id);
  openBreadcrumbEditor();
});

$('#ctx-snooze')?.addEventListener('click', async (e) => {
  e.stopPropagation();
  const id = ctxTargetSessionId;
  hideContextMenu();
  if (!id) return;
  const meta = statusMetadata[id] || {};
  const willSnooze = !meta.snoozed;
  try {
    await window.hangar.snoozeStatus(id, willSnooze);
    showToast(willSnooze ? 'Session attention snoozed' : 'Session attention unsnoozed');
  } catch (err) {
    showError(err.message);
  }
});

$('#ctx-conv')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const id = ctxTargetSessionId;
  hideContextMenu();
  if (id) promptSetConversationId(id);
});

$('#ctx-handoff')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const id = ctxTargetSessionId;
  hideContextMenu();
  if (id) openHandoffModal(id);
});

async function promptRenameSession(sessionId) {
  const session = state.sessions.find((row) => row.id === sessionId);
  if (!session) return;
  const renameButton = $('#inspector-rename');
  const restoreFocus = sessionId === activeId ? (renameButton.getClientRects().length ? renameButton : $('#current-title'))
    : $(`[data-session-id="${sessionId}"]`);
  const { confirmed, value } = await showModal({
    title: 'Rename Session',
    message: 'Give this chat a recognizable title. Leave blank to use its automatic chat title.',
    inputPlaceholder: sessionDisplayName({ ...session, title: null }),
    defaultValue: session.title || '',
    confirmText: 'Save',
  });
  if (confirmed) {
    try {
      state = await window.hangar.renameSession(sessionId, value || null);
      render();
    } catch (err) { showError(`Could not rename session: ${err.message}`); }
  }
  // Sidebar rows are rebuilt when state changes; resolve the new row on return.
  (restoreFocus?.isConnected ? restoreFocus : $(`[data-session-id="${sessionId}"]`))?.focus();
}

$('#topbar-room').addEventListener('click', () => {
  const session = state.sessions.find((s) => s.id === activeId);
  if (session) showProjectRoom(session.projectId);
});

$('#topbar-rename').addEventListener('click', () => {
  if (activeId) promptRenameSession(activeId);
});
$('#ctx-rename')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const id = ctxTargetSessionId;
  hideContextMenu();
  if (id) promptRenameSession(id);
});

$('#ctx-room').addEventListener('click', (e) => {
  e.stopPropagation();
  const session = state.sessions.find((s) => s.id === ctxTargetSessionId);
  hideContextMenu();
  if (session) setRoomMember(session.id, !isRoomMember(session));
});

$('#ctx-kill')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const id = ctxTargetSessionId;
  hideContextMenu();
  if (id) confirmKillSession(id);
});

async function promptSetConversationId(sessionId, onSaved = null) {
  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) return;
  const currentId = session.conversationId || '';

  const { confirmed, value } = await showModal({
    title: 'Link Conversation ID (Advanced)',
    message: 'Link a conversation reference for agents with explicit resume support. Leave blank to remove the reference. Picker or continue commands choose context in the agent.',
    inputPlaceholder: 'e.g. session-uuid or identifier',
    defaultValue: currentId,
    confirmText: 'Save',
  });

  if (!confirmed) { $('#current-title')?.focus(); return; }

  try {
    const updatedState = await window.hangar.setSessionConversation(sessionId, value || null);
    state = updatedState;
    render();
    showToast(value ? 'Conversation identifier updated' : 'Conversation identifier removed');
    if (typeof onSaved === 'function') onSaved();
    else $('#current-title')?.focus();
  } catch (err) {
    showError(`Failed to update conversation ID: ${err.message}`);
  }
}

/* ---------- Breadcrumb Notes (F1) ---------- */

let breadcrumbSessionId = null;

function openBreadcrumbEditor(anchor = null) {
  if (!activeId) return;
  const active = state.sessions.find((s) => s.id === activeId);
  if (!active) return;

  const editor = $('#breadcrumb-editor');
  const input = $('#breadcrumb-input');
  const counter = $('#breadcrumb-counter');

  breadcrumbSessionId = active.id;
  input.value = active.note || '';
  counter.textContent = `${input.value.length}/500`;

  const preferred = anchor instanceof Element ? anchor : $('#breadcrumb-pill');
  const pill = preferred.getClientRects().length ? preferred : !$('#stopped').classList.contains('hidden') ? $('#stopped-edit-note') : $('#current-title');
  if (pill) {
    const pillRect = pill.getBoundingClientRect();
    const left = Math.max(20, Math.min(window.innerWidth - 400, pillRect.left));
    editor.style.left = `${left}px`;
    editor.style.top = `${Math.min(pillRect.bottom + 6, window.innerHeight - 160)}px`;
  }

  editor.classList.remove('hidden');
  input.focus();
  input.select();
}

function closeBreadcrumbEditor() {
  const editor = $('#breadcrumb-editor');
  if (editor) {
    const restoreFocus = editor.contains(document.activeElement);
    editor.classList.add('hidden');
    if (restoreFocus) $('#breadcrumb-pill').focus();
  }
}

async function saveBreadcrumbNote() {
  if (!activeId) return;
  const input = $('#breadcrumb-input');
  const val = input.value.trim();
  const note = val.length > 0 ? val.slice(0, 500) : null;
  const sessionId = breadcrumbSessionId;
  const saveButton = $('#breadcrumb-save');
  if (saveButton.disabled) return;
  saveButton.disabled = true;
  try {
    state = await window.hangar.setSessionNote(sessionId, note);
    closeBreadcrumbEditor();
    render();
  } catch (err) {
    $('#breadcrumb-editor').classList.remove('hidden');
    input.focus();
    showError(`Could not save note: ${err.message}`);
  } finally {
    saveButton.disabled = false;
  }
}

$('#breadcrumb-pill')?.addEventListener('click', (e) => {
  e.stopPropagation();
  openBreadcrumbEditor();
});

$('#breadcrumb-pill')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    e.stopPropagation();
    openBreadcrumbEditor();
  }
});

$('#breadcrumb-save')?.addEventListener('click', (e) => {
  e.stopPropagation();
  saveBreadcrumbNote();
});

$('#breadcrumb-cancel')?.addEventListener('click', (e) => {
  e.stopPropagation();
  closeBreadcrumbEditor();
});

$('#breadcrumb-input')?.addEventListener('input', (e) => {
  const counter = $('#breadcrumb-counter');
  if (counter) counter.textContent = `${e.target.value.length}/500`;
});

$('#breadcrumb-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.stopPropagation();
    closeBreadcrumbEditor();
  } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || !e.shiftKey)) {
    e.preventDefault();
    e.stopPropagation();
    saveBreadcrumbNote();
  }
});

$('#breadcrumb-editor').addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Tab') cycleFocus(e, $('#breadcrumb-editor'));
});

/* ---------- Status Explanation Popover (F4) ---------- */

let popoverRequest = 0;
const statusPopover = $('#status-popover');

function showStatusPopover(dotEl) {
  const sessionId = dotEl.getAttribute('data-session-id');
  if (!sessionId || !statusPopover) return;

  const request = ++popoverRequest;
  const rect = dotEl.getBoundingClientRect();
  const popoverWidth = 290;
  const left = Math.min(window.innerWidth - popoverWidth - 10, rect.right + 10);
  statusPopover.style.left = `${Math.max(10, left)}px`;
  statusPopover.style.top = `${Math.min(window.innerHeight - 200, Math.max(10, rect.top - 20))}px`;

  window.hangar.getStatusDetails(sessionId).then((details) => {
    if (request !== popoverRequest) return;
    const session = state.sessions.find((s) => s.id === sessionId);
    const resolvedDetails = details || {
      status: session?.pending ? 'exited' : (statuses[sessionId] || 'unknown'),
      reason: session?.pending ? 'Stopped — no managed process is running' : 'No observation recorded yet',
      source: 'none',
      waitingSince: null,
      transitionedAt: null,
      tailExcerpt: null,
      snoozed: false,
    };
    const lifecycle = session && lifecycleLabel(session);
    if (lifecycle) {
      resolvedDetails.reason = lifecycle === 'Starting'
        ? 'Launch requested; the terminal is not ready yet'
        : 'Stopped — no managed process is running';
      resolvedDetails.tailExcerpt = null;
      resolvedDetails.waitingSince = null;
      resolvedDetails.transitionedAt = null;
      resolvedDetails.source = 'none';
      resolvedDetails.snoozed = false;
    }
    const dot = $('#popover-dot');
    if (lifecycle) resolvedDetails.stale = false;
    dot.className = statusDotClass(resolvedDetails.status, resolvedDetails);
    $('#popover-title').textContent = lifecycle || readableStatus(resolvedDetails.status, resolvedDetails);

    let timeText = '';
    if (resolvedDetails.waitingSince && resolvedDetails.status === 'needs_input') {
      const sec = Math.max(0, Math.floor((Date.now() - resolvedDetails.waitingSince) / 1000));
      timeText = `Waiting ${formatDuration(sec)}`;
    } else if (resolvedDetails.transitionedAt) {
      const sec = Math.max(0, Math.floor((Date.now() - resolvedDetails.transitionedAt) / 1000));
      timeText = `${formatDuration(sec)} ago`;
    }
    $('#popover-time').textContent = timeText;
    $('#popover-reason').textContent = resolvedDetails.reason || 'No observation recorded';

    const excerptEl = $('#popover-excerpt');
    if (resolvedDetails.tailExcerpt) {
      excerptEl.textContent = resolvedDetails.tailExcerpt;
      excerptEl.classList.remove('hidden');
    } else {
      excerptEl.classList.add('hidden');
    }

    $('#popover-source').textContent = resolvedDetails.source === 'hook' ? 'Source: Webhook' : (resolvedDetails.source === 'none' ? 'Source: N/A' : 'Source: Detector poll');

    const snoozeBtn = $('#popover-snooze');
    if (!lifecycle && resolvedDetails.status === 'needs_input') {
      snoozeBtn.classList.remove('hidden');
      snoozeBtn.textContent = resolvedDetails.snoozed ? 'Unsnooze' : 'Snooze';
      snoozeBtn.onclick = async (e) => {
        e.stopPropagation();
        await window.hangar.snoozeStatus(sessionId, !resolvedDetails.snoozed);
        hideStatusPopover();
      };
    } else {
      snoozeBtn.classList.add('hidden');
    }

    statusPopover.classList.remove('hidden');
    statusPopover.setAttribute('aria-hidden', 'false');
  }).catch(() => {});
}

function hideStatusPopover() {
  popoverRequest++;
  if (statusPopover) {
    statusPopover.classList.add('hidden');
    statusPopover.setAttribute('aria-hidden', 'true');
  }
}

// The explanation card opens on request (click, Enter or Space), not on hover.
function toggleStatusPopover(dotEl) {
  const open = !statusPopover.classList.contains('hidden');
  if (open && statusPopover.dataset.sessionId === dotEl.getAttribute('data-session-id')) {
    hideStatusPopover();
    return;
  }
  statusPopover.dataset.sessionId = dotEl.getAttribute('data-session-id');
  showStatusPopover(dotEl);
}

$('#tree')?.addEventListener('click', (e) => {
  const dot = e.target.closest('.status-dot');
  if (dot) toggleStatusPopover(dot);
});

$('#tree')?.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('status-dot')) {
    e.preventDefault();
    e.stopPropagation();
    toggleStatusPopover(e.target);
  }
}, { capture: true });

/* ---------- Terminals & WebLinks ---------- */

// Copy the current xterm selection or ask tmux for its own selection.
async function copyTerminalSelection(sessionId) {
  const entry = terms.get(sessionId);
  if (!entry) return;
  try {
    const text = entry.term.getSelection();
    if (text) {
      window.hangar.copyText(text);
      showCopiedIndicator();
    } else if ((await window.hangar.copyTerminalSelection(sessionId)).copied) {
      showCopiedIndicator();
    }
  } catch (err) {
    showError(`Could not copy terminal selection: ${err.message}`);
  }
}

const terminalEditActions = {
  copy: (sessionId) => copyTerminalSelection(sessionId),
  paste: (_sessionId, term) => {
    const text = window.hangar.readClipboardText();
    if (text) term.paste(text);
  },
  selectAll: (_sessionId, term) => term.selectAll(),
};

for (const [action, run] of Object.entries(terminalEditActions)) {
  window.addEventListener(`hangar:${action}`, (event) => {
    const entry = terms.get(activeId);
    if (!entry?.el.classList.contains('active') || !entry.el.contains(document.activeElement)) return;
    event.preventDefault();
    run(activeId, entry.term);
  });
}

// Catch browser Copy before xterm's textarea handler as well. Inputs elsewhere
// in the app retain the browser's normal copy behavior.
document.addEventListener('copy', (event) => {
  if (!activeId || !terms.get(activeId)?.el.contains(document.activeElement)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  copyTerminalSelection(activeId);
}, true);

const terms = new Map();   // sessionId → { term, fit, el }
const openingTerms = new Set(); // sessionIds with an in-flight term:open invoke
const parkedStarts = new Map(); // sessionId → requested resume mode until attachment completes
const resumePrompts = new Set(); // one recovery dialog per selected stopped row

function lifecycleLabel(session) {
  if (parkedStarts.has(session.id)) return 'Starting';
  if (session.pending) return 'Stopped';
  return null;
}

function startCapability(session) {
  const agent = state.agents[session.agentId] || {};
  const explicit = typeof agent.resumeCommand === 'string' && !!agent.resumeCommand.trim();
  const picker = typeof agent.resumePickerCommand === 'string' && !!agent.resumePickerCommand.trim();
  const shell = agent.kind === 'shell';
  const resume = !shell && ((explicit && !!session.conversationId) || picker);
  const label = shell ? 'Open terminal' : resume ? 'Resume' : 'Start session';
  return { explicit: !shell && explicit, picker: !shell && picker, shell, resume, label };
}
const wheelRemainders = new Map(); // sessionId → fractional terminal rows

const TERMINAL_URL_REGEX = /(https?|HTTPS?):\/\/[^\s"'!*(){}|\\\^<>`]*[^\s"':,.!?{}|\\\^~\[\]`()<>]/g;

/**
 * Resolve an http(s) URL at the pointer position directly from xterm's active
 * buffer so Cmd-click works even before mousemove has populated Linkifier2.
 */
function terminalLinkAtPoint(term, event) {
  const screen = term.element?.querySelector('.xterm-screen');
  const rect = screen?.getBoundingClientRect();
  if (!screen || !rect.width || !rect.height) return null;
  const col = Math.floor((event.clientX - rect.left) / rect.width * term.cols);
  const viewRow = Math.floor((event.clientY - rect.top) / rect.height * term.rows);
  if (col < 0 || col >= term.cols || viewRow < 0 || viewRow >= term.rows) return null;

  const buf = term.buffer.active;
  const row = buf.viewportY + viewRow;
  if (!buf.getLine(row)) return null;

  let startRow = row;
  while (startRow > 0 && row - startRow < 8 && buf.getLine(startRow)?.isWrapped) {
    startRow -= 1;
  }
  let endRow = row;
  while (endRow - row < 8 && buf.getLine(endRow + 1)?.isWrapped) {
    endRow += 1;
  }

  let text = '';
  for (let r = startRow; r <= endRow; r++) {
    const line = buf.getLine(r);
    if (!line) break;
    text += line.translateToString(r === endRow);
  }
  const targetIdx = (row - startRow) * term.cols + col;
  const re = new RegExp(TERMINAL_URL_REGEX.source, 'g');
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match.index <= targetIdx && targetIdx < match.index + match[0].length) {
      try {
        const parsed = new URL(match[0]);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return match[0];
      } catch {}
    }
  }
  return null;
}

/**
 * Open http(s) links on the first Cmd-click without letting xterm/tmux mouse
 * tracking or selection handlers swallow or invalidate the gesture.
 */
function trackTerminalCmdLink(sessionId, term, el) {
  let cancelPending = null;
  el.addEventListener('mousedown', (press) => {
    if (press.button !== 0 || !press.metaKey || press.ctrlKey || press.altKey) return;
    if (!term.element?.querySelector('.xterm-screen')?.contains(press.target)) return;
    const url = hoveredTerminalLinks.get(sessionId) || terminalLinkAtPoint(term, press);
    if (!url) return;

    cancelPending?.();
    press.preventDefault();
    press.stopImmediatePropagation();
    term.focus();

    const listeners = new AbortController();
    const { signal } = listeners;
    cancelPending = () => {
      listeners.abort();
      cancelPending = null;
    };

    document.addEventListener('mouseup', (up) => {
      if (up.button !== 0) return;
      up.preventDefault();
      up.stopImmediatePropagation();
      cancelPending?.();
      if (Math.hypot(up.clientX - press.clientX, up.clientY - press.clientY) <= 6) {
        window.hangar.openUrl(url).catch((err) => showError(`Could not open link: ${err.message}`));
      }
    }, { capture: true, signal });
    window.addEventListener('blur', () => cancelPending?.(), { signal, once: true });
  }, true);
  return () => cancelPending?.();
}

function terminalMouseCell(term, rect, event) {
  const col = Math.floor((event.clientX - rect.left) / rect.width * term.cols) + 1;
  const row = Math.floor((event.clientY - rect.top) / rect.height * term.rows) + 1;
  return `${Math.max(1, Math.min(term.cols, col))};${Math.max(1, Math.min(term.rows, row))}`;
}

function trackTerminalSelection(sessionId, term, el) {
  let stop = null;
  const screen = term.element.querySelector('.xterm-screen');
  el.addEventListener('mousedown', (press) => {
    if (press.button !== 0 || press.ctrlKey || !screen.contains(press.target)) return;
    stop?.();
    const mode = term.modes.mouseTrackingMode;
    const local = press.altKey || mode === 'none';
    const canResume = !local && (mode === 'drag' || mode === 'any');
    if (!local) term.clearSelection();

    const listeners = new AbortController();
    const { signal } = listeners;
    const cell = (event) => {
      const rect = screen.getBoundingClientRect();
      return rect.width && rect.height ? terminalMouseCell(term, rect, event) : null;
    };
    let lastCell = cell(press);
    let dragged = false;
    let trackingInterrupted = false;
    // xterm removes its document drag listeners if tmux turns tracking off
    // during a redraw. Turning it back on only prepares the next press.
    const observer = canResume ? new MutationObserver((changes) => {
      if (changes.some(({ oldValue }) => !oldValue?.split(/\s+/).includes('enable-mouse-events'))
        || term.modes.mouseTrackingMode === 'none') trackingInterrupted = true;
    }) : null;
    observer?.observe(term.element, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });

    const sendMouse = (code, at, end = 'M') => {
      if (at) window.hangar.termInput(sessionId, `\x1b[<${code};${at}${end}`);
    };
    stop = () => {
      observer?.disconnect();
      listeners.abort();
      stop = null;
    };

    if (canResume) {
      document.addEventListener('mousemove', (event) => {
        if (!(event.buttons & 1)) return;
        if (Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) > 3) dragged = true;
        const at = cell(event);
        if (!at || at === lastCell) return;
        lastCell = at;
        if (!trackingInterrupted) return;
        event.stopImmediatePropagation();
        sendMouse(32 + (event.shiftKey ? 4 : 0), at);
      }, { capture: true, signal });
    }
    document.addEventListener('mouseup', (event) => {
      if (event.button !== 0) return;
      if (trackingInterrupted) {
        if (dragged || !hoveredTerminalLinks.has(sessionId)) event.stopImmediatePropagation();
        const at = cell(event) || lastCell;
        const modifiers = event.shiftKey ? 4 : 0;
        if (at !== lastCell) sendMouse(32 + modifiers, at);
        sendMouse(modifiers, at, 'm');
      } else if (local && activeId === sessionId) {
        const text = term.getSelection();
        if (text) window.hangar.copyText(text);
        else if (press.altKey && !press.metaKey && !press.shiftKey && press.detail === 1
          && Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) <= 3
          && !terminalScrollStates.get(sessionId)?.inCopyMode) {
          optionClickMove(sessionId, term, event);
        }
      }
      stop();
      scheduleTerminalScrollStateRefresh(sessionId);
    }, { capture: true, signal });
    window.addEventListener('blur', () => {
      if (trackingInterrupted) sendMouse(press.shiftKey ? 4 : 0, lastCell, 'm');
      stop();
    }, { signal, once: true });
  }, true);
  return () => stop?.();
}

/**
 * xterm 6 reduces every wheel event sent through a mouse protocol to one
 * up/down report, even when consumeWheelEvent() measured several rows. tmux
 * enables that protocol, so preserving the browser's pixel delta here is the
 * only way to retain macOS trackpad acceleration and momentum.
 */
function forwardWheelToTmux(sessionId, term, event) {
  if (term.modes.mouseTrackingMode === 'none' || event.deltaY === 0 || event.shiftKey) {
    return true;
  }

  const screen = term.element?.querySelector('.xterm-screen');
  const rect = screen?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0 || term.cols <= 0 || term.rows <= 0) {
    return true;
  }

  const cellHeight = rect.height / term.rows;
  let pixels = event.deltaY;
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) pixels *= cellHeight;
  if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) pixels *= rect.height;

  let remainder = wheelRemainders.get(sessionId) || 0;
  const rows = pixels / cellHeight;
  if (remainder !== 0 && Math.sign(remainder) !== Math.sign(rows)) remainder = 0;
  remainder += rows;

  const wholeRows = Math.trunc(remainder);
  wheelRemainders.set(sessionId, remainder - wholeRows);
  if (wholeRows === 0) return false;

  const button = wholeRows < 0 ? 64 : 65; // SGR wheel up/down
  const report = `\x1b[<${button};${terminalMouseCell(term, rect, event)}M`;
  scheduleTerminalScrollStateRefresh(sessionId);
  window.hangar.termInput(sessionId, report.repeat(Math.abs(wholeRows)));
  return false;
}

// Command-Left, -Right and -Delete reach tmux as its User0–2 keys, which tmux
// turns into Control-A, -E and -U at a shell, or Home, End and Control-U when a
// full-screen program owns the pane (KEY_ROUTING in tmux.js, ADR-072/073). xterm itself drops Command chords. Option
// chords need nothing here: xterm's own M-Left/M-Right are routed the same way.
const COMMAND_EDITING_KEYS = { ArrowLeft: '\x1b[9001~', ArrowRight: '\x1b[9002~', Backspace: '\x1b[9003~' };

function commandEditingSequence(event) {
  if (event.isComposing || !event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;
  return COMMAND_EDITING_KEYS[event.key] || null;
}

// Backslash-quote every ASCII character zsh or bash would interpret, as
// Terminal.app does for a Finder drop; non-ASCII text is literal to both shells.
// Control characters have no quoting that survives every shell and line editor
// (a backslash-newline is a line continuation), so a caller must reject them.
const UNQUOTABLE_PATH = /[\x00-\x1f\x7f-\x9f]/;

function shellEscapePath(filePath) {
  return filePath.replace(/[^\w\-.,:+@%/=\u00a0-\uffff]/g, '\\$&');
}

/** Resolve dropped Files to shell words, or say why the drop types nothing. */
function droppedPathText(files) {
  const paths = [];
  let notOnDisk = 0;
  const unquotable = [];
  for (const file of files) {
    let filePath = '';
    try { filePath = window.hangar.pathForFile(file); } catch {}
    if (!filePath) notOnDisk += 1;
    else if (UNQUOTABLE_PATH.test(filePath)) unquotable.push(file.name);
    else paths.push(filePath);
  }
  // All or nothing: a command missing one of the dropped arguments is worse
  // than no insertion at all.
  if (unquotable.length) {
    // JSON quoting shows the offending character instead of breaking the message.
    return { error: `Nothing was inserted: ${unquotable.map((name) => JSON.stringify(name)).join(', ')} has a line break or control character in its name.` };
  }
  if (notOnDisk) {
    return { error: notOnDisk === files.length
      ? 'Nothing was inserted: only files and folders from disk can be dropped.'
      : `Nothing was inserted: ${notOnDisk} of ${files.length} dropped items are not files on disk.` };
  }
  return { text: paths.map(shellEscapePath).join(' ') + ' ' };
}

/**
 * Option-click positions the shell cursor, as in Terminal.app (ADR-073). The
 * signed distance is counted in characters, not cells, so a wide CJK or emoji
 * cell is one arrow press. Main sends the arrows only if tmux confirms the
 * pane is a shell line on the main screen; anything else sends nothing.
 */
function optionClickMove(sessionId, term, event) {
  const screen = term.element?.querySelector('.xterm-screen');
  const rect = screen?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return;
  const buffer = term.buffer.active;
  const row = Math.floor((event.clientY - rect.top) / rect.height * term.rows);
  let col = Math.round((event.clientX - rect.left) / rect.width * term.cols);
  if (row < 0 || row >= term.rows || col < 0) return;
  const fromRow = buffer.cursorY;
  const fromCol = buffer.cursorX;
  // Past the end of the text means the end of the text, never trailing blanks.
  const line = buffer.getLine(buffer.viewportY + row);
  if (!line) return;
  let end = 0;
  for (let x = term.cols - 1; x >= 0; x -= 1) {
    const chars = line.getCell(x)?.getChars();
    if (chars && chars !== ' ') { end = x + 1; break; }
  }
  col = Math.min(col, row === fromRow ? Math.max(end, fromCol) : end);

  const forward = row > fromRow || (row === fromRow && col > fromCol);
  let [x, y] = forward ? [fromCol, fromRow] : [col, row];
  const [stopX, stopY] = forward ? [col, row] : [fromCol, fromRow];
  let chars = 0;
  while (y < stopY || (y === stopY && x < stopX)) {
    if ((buffer.getLine(buffer.viewportY + y)?.getCell(x)?.getWidth() ?? 1) > 0) chars += 1;
    x += 1;
    if (x >= term.cols) { x = 0; y += 1; }
  }
  if (chars === 0) return;
  window.hangar.moveTerminalCursor(sessionId, fromCol, fromRow, row, forward ? chars : -chars)
    .catch((err) => showError(`Could not move the cursor: ${err.message}`));
}

function applyScreenReader() {
  for (const { term } of terms.values()) term.options.screenReaderMode = !!state.screenReader;
}

function getTerm(sessionId) {
  if (terms.has(sessionId)) return terms.get(sessionId);

  const el = document.createElement('div');
  el.className = 'term-wrap';
  $('#terminals').appendChild(el);

  const term = new Terminal({
    // Agent CLIs draw their own marks — Claude Code's ✻, spinner and box-drawing
    // frames, powerline separators, emoji. `SF Mono, Menlo, monospace` covers
    // none of the symbol blocks, and `monospace` resolves to one more Latin
    // face, so those characters had nothing to fall back to. The two Apple
    // faces below carry the dingbat, arrow, geometric and emoji blocks.
    fontFamily: '"JetBrains Mono Variable", "JetBrains Mono", "SF Mono", SFMono-Regular, Menlo, Monaco, "Apple Symbols", "Apple Color Emoji", monospace',
    fontSize: currentFontSize,
    lineHeight: 1.2,
    cursorBlink: true,
    allowProposedApi: true,
    // A glyph taken from a fallback face is not built to the cell width of the
    // primary one; without this it is drawn at its natural size and spills over
    // its neighbour instead of being fitted to the cell.
    rescaleOverlappingGlyphs: true,
    scrollback: 0,            // tmux owns scrollback; don't duplicate it
    macOptionIsMeta: getMacOptionIsMeta(),
    macOptionClickForcesSelection: true,
    // xterm's own Option-click mover reads its wrap markers, which tmux never
    // sets, and sends Up/Down for other rows: in a shell that recalls history.
    // optionClickMove() replaces it.
    altClickMovesCursor: false,
    // Only while VoiceOver (or another AT) runs: in this mode xterm ignores
    // insertText input, which is how the emoji picker and Character Viewer type.
    screenReaderMode: !!state.screenReader,
    // Agent CLIs paint truecolor picked for one background (usually dark: pale
    // yellow-green, light blue, light grey) that the palettes above cannot reach.
    // xterm nudges any cell below WCAG AA contrast until it passes, in either
    // appearance.
    minimumContrastRatio: 4.5,
    linkHandler: {
      activate: (_event, uri) => {
        window.hangar.openUrl(uri).catch((err) => showError(`Could not open link: ${err.message}`));
      },
      hover: (_event, uri) => hoveredTerminalLinks.set(sessionId, uri),
      leave: () => hoveredTerminalLinks.delete(sessionId),
    },
    theme: {
      ...terminalTheme(),
      selectionBackground: appearance.selectionBackground,
      selectionForeground: appearance.selectionForeground,
      selectionInactiveBackground: appearance.selectionInactiveBackground,
    },
  });

  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);

  // xterm defaults to Unicode 6 widths, where most emoji are one cell, and
  // counts every part of a skin-tone or ZWJ sequence. tmux 3.7 draws each as
  // one two-cell cluster, so the cursor drifted after them (ADR-073).
  term.loadAddon(new UnicodeGraphemesAddon.UnicodeGraphemesAddon());
  term.unicode.activeVersion = '15-graphemes';

  // Clickable links via url:open IPC (Finding 1.4)
  if (typeof WebLinksAddon !== 'undefined' && WebLinksAddon.WebLinksAddon) {
    const webLinks = new WebLinksAddon.WebLinksAddon(
      (_e, uri) => window.hangar.openUrl(uri).catch((err) => showError(`Could not open link: ${err.message}`)),
      {
        hover: (_event, uri) => hoveredTerminalLinks.set(sessionId, uri),
        leave: () => hoveredTerminalLinks.delete(sessionId),
      },
    );
    term.loadAddon(webLinks);
  }

  term.open(el);
  term.attachCustomWheelEventHandler((event) => forwardWheelToTmux(sessionId, term, event));
  // OSC 52: a program's own copy (nvim "+y, a CLI's copy command) reaches the
  // Mac pasteboard, relayed by tmux's set-clipboard (ADR-095). Writes only:
  // a "?" read request is never answered, so programs cannot read the clipboard.
  term.parser.registerOscHandler(52, (data) => {
    const payload = data.slice(data.indexOf(';') + 1);
    if (!payload || payload === '?' || payload.length > 8 * 1024 * 1024) return true;
    try {
      const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
      window.hangar.copyText(new TextDecoder().decode(bytes));
    } catch {}
    return true;
  });
  // xterm 6 collapses Shift/Ctrl-Enter to CR. Agent editors need Shift-Enter;
  // regular shells need a bracketed-paste newline to avoid execution.
  term.attachCustomKeyEventHandler((event) => {
    const editing = commandEditingSequence(event);
    if (editing) {
      if (event.type === 'keydown') term.input(editing, true);
      event.preventDefault();
      return false;
    }
    if (event.key !== 'Enter' || event.isComposing || event.altKey || event.metaKey
      || (!event.shiftKey && !event.ctrlKey)) return true;
    if (event.type === 'keydown') {
      const session = state.sessions.find((s) => s.id === sessionId);
      const shell = state.agents[session?.agentId]?.kind === 'shell';
      if (shell && term.modes.bracketedPasteMode) term.paste('\n');
      else term.input('\x1b[13;2u', true);
    }
    event.preventDefault();
    return false;
  });
  term.onData((data) => {
    const chatTitle = submittedChatTitle(sessionId, term, data);
    if (terminalScrollStates.get(sessionId)?.inCopyMode) {
      scheduleTerminalScrollStateRefresh(sessionId);
    }
    window.hangar.termInput(sessionId, data, chatTitle);
  });
  // Dropping files types their shell-escaped paths, as Terminal.app does: one
  // paste, a trailing space, no Return. A paste rather than keystrokes keeps
  // bracketed paste, which is how agent CLIs recognise a dropped image path.
  const isFileDrag = (event) => !!event.dataTransfer?.types.includes('Files');
  el.addEventListener('dragover', (event) => {
    event.preventDefault();
    const accept = isFileDrag(event) && el.classList.contains('active');
    event.dataTransfer.dropEffect = accept ? 'copy' : 'none';
    el.classList.toggle('drop-target', accept);
  });
  el.addEventListener('dragleave', (event) => {
    if (!el.contains(event.relatedTarget)) el.classList.remove('drop-target');
  });
  el.addEventListener('drop', (event) => {
    event.preventDefault();
    el.classList.remove('drop-target');
    // Only the visible, live terminal accepts a drop; a hidden or stopped one
    // must never receive input meant for the session on screen.
    if (!isFileDrag(event) || activeId !== sessionId || !el.classList.contains('active')) return;
    const files = [...event.dataTransfer.files];
    if (!files.length) return;
    const { text, error } = droppedPathText(files);
    if (error) { showError(error); return; }
    term.paste(text);
    term.focus();
  });
  // The contextmenu event is too late: xterm has already forwarded the press
  // to tmux/the CLI and may have changed the selection. Keep the entire native
  // menu gesture out of their mouse handlers, including macOS Control-click.
  const isContextClick = (event) => event.button === 2 || (event.button === 0 && event.ctrlKey);
  for (const type of ['mousedown', 'mouseup', 'auxclick']) {
    el.addEventListener(type, (event) => {
      if (!isContextClick(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
  }
  const stopCmdLinkGesture = trackTerminalCmdLink(sessionId, term, el);
  const stopSelection = trackTerminalSelection(sessionId, term, el);
  const stopSelectionGesture = () => {
    stopCmdLinkGesture();
    stopSelection();
  };
  el.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    hideContextMenu();
    const linkUrl = hoveredTerminalLinks.get(sessionId) || null;
    const hasSelection = term.hasSelection();
    window.hangar.showTerminalContextMenu(sessionId, hasSelection, linkUrl)
      .catch((err) => showError(`Could not open terminal menu: ${err.message}`));
  }, { capture: true });

  const entry = { term, fit, el, stopSelectionGesture };
  terms.set(sessionId, entry);
  return entry;
}

/**
 * Resize the terminal to its wrapper. Returns false when xterm has not measured
 * a cell yet — proposeDimensions() gives nothing and fit() would silently no-op,
 * leaving the terminal at its 80x24 default.
 */
function fitTerm(entry) {
  const { term, fit } = entry;
  let dims;
  try { dims = fit.proposeDimensions(); } catch { return false; }
  if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return false;
  if (dims.cols !== term.cols || dims.rows !== term.rows) {
    const before = term.cols;
    try { fit.fit(); } catch { return false; }
    if (term.cols < before) trimRowsToWidth(term);
  }
  return true;
}

/**
 * xterm 6.0 cuts buffer rows down to a narrower width only on its reflow path,
 * and reflow never runs here: scrollback is 0 and tmux draws in the alternate
 * screen, neither of which reflows. The rows keep their old cells, and the DOM
 * renderer paints every non-blank cell whatever the column count, so text from
 * the wider layout shows past the right edge (HG-252, ADR-109). Trim both
 * buffers the way the reflow path would. Uses xterm internals, so it checks
 * each step and does nothing if a later xterm moves them.
 */
function trimRowsToWidth(term) {
  const buffers = term._core?._bufferService?.buffers;
  if (!buffers) return;
  const cols = term.cols;
  let trimmed = false;
  for (const buffer of [buffers.normal, buffers.alt]) {
    if (!buffer?.lines || typeof buffer.getNullCell !== 'function') continue;
    const nullCell = buffer.getNullCell();
    for (let i = 0; i < buffer.lines.length; i++) {
      const line = buffer.lines.get(i);
      if (line && line.length > cols && typeof line.resize === 'function') {
        line.resize(cols, nullCell);
        trimmed = true;
      }
    }
  }
  if (trimmed) term.refresh(0, term.rows - 1);
}

function showTerm(sessionId, resume = false, focus = true) {
  if (roomProjectId) return;
  if (portsView) { portsView = false; render(); }
  if (openingTerms.has(sessionId)) return;
  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) return;
  const starting = !!session.pending;
  openingTerms.add(sessionId);
  if (starting) {
    parkedStarts.set(sessionId, resume);
    hideIdentityDetail();
    render();
  }
  const entry = getTerm(sessionId);
  if (!starting && activeId === sessionId) {
    for (const [id, { el }] of terms) el.classList.toggle('active', id === sessionId);
    if (focus) entry.term.focus();
  }

  let failure = null;
  let attempts = 0;
  const attempt = () => {
    // A stopped terminal stays hidden until the launch succeeds. Its initial
    // default dimensions are refit after the live wrapper becomes visible.
    if (!starting && !fitTerm(entry) && ++attempts < 10) {
      requestAnimationFrame(attempt);
      return;
    }
    Promise.resolve()
      .then(() => window.hangar.termOpen(sessionId, entry.term.cols, entry.term.rows, resume))
      .then((res) => {
        if (res && res.ok === false) throw new Error(res.error);
      })
      .catch((err) => {
        if (starting) failure = err.message;
        else showError(`Could not open session: ${err.message}`);
      })
      .finally(() => {
        openingTerms.delete(sessionId);
        parkedStarts.delete(sessionId);
        render();
        if (activeId !== sessionId || roomProjectId || portsView) return;
        if (failure) {
          offerResumeRetry(sessionId, resume, failure);
        } else {
          if (focus && (document.activeElement === document.body || entry.el.contains(document.activeElement))) {
            entry.term.focus();
          }
          scheduleRefit();
        }
      });
  };
  // Starting uses default terminal dimensions and must continue if the window
  // becomes occluded before its next animation frame. Refit after attachment.
  if (starting) attempt();
  else requestAnimationFrame(attempt);
}

/** Refit the active terminal after any layout change and push the new size to tmux. */
let refitTimer = null;
function scheduleRefit() {
  clearTimeout(refitTimer);
  refitTimer = setTimeout(() => {
    if (!hasActiveTerminal()) return;
    const entry = terms.get(activeId);
    const before = `${entry.term.cols}x${entry.term.rows}`;
    if (!fitTerm(entry)) return;
    if (`${entry.term.cols}x${entry.term.rows}` !== before) {
      window.hangar.termResize(activeId, entry.term.cols, entry.term.rows);
    }
  }, 100);
}

// Window resize is only one of the things that moves this box: the ports panel
// filling in, collapsing it, and the sidebar opening or shutting all do too.
new ResizeObserver(scheduleRefit).observe($('#terminals'));

function refreshTerminalFontsAndRefit() {
  for (const [, entry] of terms) {
    // Re-assert fontFamily by toggling to force optionsService to fire _onOptionChange
    // and trigger CharSizeService/WidthCache re-measurement with the loaded web font metrics
    const orig = entry.term.options.fontFamily;
    entry.term.options.fontFamily = 'monospace';
    entry.term.options.fontFamily = orig;
  }
  scheduleRefit();
}

if (document.fonts) {
  document.fonts.ready.then(refreshTerminalFontsAndRefit).catch(() => {});
  document.fonts.addEventListener?.('loadingdone', refreshTerminalFontsAndRefit);
}

const LOCALHOST_PORT_REGEX = /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1):(\d{2,5})/i;
let portScanDebounce = null;

window.hangar.onTermData(({ sessionId, data }) => {
  if (closingSessions.has(sessionId) || !state.sessions.some((s) => s.id === sessionId)) return;
  // create the terminal if data arrives before we've rendered it
  getTerm(sessionId).term.write(data);
  if (pendingScrollStateChecks.delete(sessionId)) {
    clearTimeout(scrollStateRefreshTimers.get(sessionId));
    scrollStateRefreshTimers.delete(sessionId);
    refreshTerminalScrollState(sessionId);
  }
  if (LOCALHOST_PORT_REGEX.test(data)) {
    // Debounce port refreshes triggered by terminal output (Finding 2.6)
    clearTimeout(portScanDebounce);
    portScanDebounce = setTimeout(refreshPorts, 1000);
  }
});

window.hangar.onTermContextAction(({ sessionId, action, linkUrl }) => {
  const entry = terms.get(sessionId);
  if (!entry) return;

  if (action === 'copy') {
    terminalEditActions.copy(sessionId, entry.term);
  } else if (action === 'paste') {
    terminalEditActions.paste(sessionId, entry.term);
  } else if (action === 'select-all') {
    terminalEditActions.selectAll(sessionId, entry.term);
  } else if (action === 'clear') {
    clearTerminal(sessionId);
  } else if (action === 'open-link' && linkUrl) {
    window.hangar.openUrl(linkUrl).catch((err) => showError(`Could not open link: ${err.message}`));
  } else if (action === 'copy-link' && linkUrl) {
    window.hangar.copyText(linkUrl);
    showCopiedIndicator();
  }
});

function updateStatusDot(sessionId, status) {
  const sessionEl = $(`.session[data-session-id="${sessionId}"]`);
  if (!sessionEl) return;
  const dot = sessionEl.querySelector('.status-dot');
  if (dot) {
    dot.className = statusDotClass(status, statusMetadata[sessionId]);
    dot.setAttribute('aria-label', `Status: ${readableStatus(status, statusMetadata[sessionId])}`);
    dot.setAttribute('data-session-id', sessionId);
  }
  sessionEl.classList.toggle('attention', isWaitingStatus(sessionId));
}

window.hangar.onStatusChanged(({ sessionId, status, waitingSince, snoozed, promptKind, seen, stale, reason, tailExcerpt }) => {
  statuses[sessionId] = status;
  statusMetadata[sessionId] = {
    waitingSince: waitingSince || null,
    snoozed: !!snoozed,
    promptKind: promptKind || null,
    seen: !!seen,
    stale: !!stale,
    reason: reason || null,
    tailExcerpt: tailExcerpt || null,
  };
  // Fine-grained update in place to avoid destroying typing/inputs (Finding 4.1)
  updateStatusDot(sessionId, status);
  if (sessionId === changesSessionId) gitChanges.refreshControls();
  refreshAttention();
  refreshSessionInspector();
  refreshWaitingDurations();
  if (!$('#switcher').hidden) {
    const selected = swItems[swIndex]?.id;
    updateSwitcher($('#switcher-input').value);
    const index = swItems.findIndex((item) => item.id === selected);
    if (index >= 0) swIndex = index;
    renderSwitcher();
  }
});

function refreshWaitingDurations() {
  document.querySelectorAll('[data-waiting-session]').forEach((el) => {
    const id = el.dataset.waitingSession;
    const meta = statusMetadata[id];
    const session = state.sessions.find((row) => row.id === id);
    const waiting = !session?.pending && isWaitingStatus(id) && meta?.waitingSince;
    el.textContent = waiting ? formatDuration(Math.max(0, Math.floor((Date.now() - meta.waitingSince) / 1000)))
      + (meta.stale ? ' · not current' : '') : '';
  });
}
setInterval(refreshWaitingDurations, 1000);

/* ---------- Sidebar ---------- */

const SIDEBAR_KEY = 'hangar.sidebarCollapsed';

function setSidebarCollapsed(collapsed) {
  const hadSidebarFocus = $('#sidebar').contains(document.activeElement) || document.activeElement === $('#sidebar-resizer') || document.activeElement === $('#sidebar-collapse');
  document.body.classList.toggle('sidebar-collapsed', collapsed);
  const btn = $('#sidebar-collapse');
  if (btn) btn.setAttribute('aria-expanded', String(!collapsed));
  $('#sidebar-expand').setAttribute('aria-expanded', String(!collapsed));
  if (collapsed && hadSidebarFocus) $('#sidebar-expand').focus();
  else if (!collapsed && document.activeElement === $('#sidebar-expand')) btn?.focus();
  try { localStorage.setItem(SIDEBAR_KEY, collapsed ? '1' : '0'); } catch {}
  // the transition moves the terminal box for ~180ms after the class flips
  setTimeout(scheduleRefit, 200);
}

function toggleSidebar() {
  setSidebarCollapsed(!document.body.classList.contains('sidebar-collapsed'));
}

$('#sidebar-collapse').onclick = toggleSidebar;
$('#sidebar-expand').onclick = toggleSidebar;
$('#sidebar-search').onclick = openSwitcher;
window.addEventListener('hangar:toggle-sidebar', toggleSidebar);

/* ---------- Sidebar Resizing ---------- */

const resizer = $('#sidebar-resizer');
let isResizing = false;

function setSidebarWidth(width) {
  const value = Math.max(220, Math.min(600, width));
  document.documentElement.style.setProperty('--sidebar-width', `${value}px`);
  resizer.setAttribute('aria-valuenow', String(value));
  return value;
}

function saveSidebarWidth() {
  try { localStorage.setItem('hangar.sidebarWidth', `${resizer.getAttribute('aria-valuenow')}px`); } catch {}
}

if (resizer) {
  resizer.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    resizer.focus();
    isResizing = true;
    resizer.classList.add('is-resizing');
    document.body.style.cursor = 'col-resize';

    // Disable transitions during resize for smooth dragging
    $('#sidebar').style.transition = 'none';
  });

  window.addEventListener('mousemove', (e) => {
    if (!isResizing) return;

    setSidebarWidth(e.clientX);
  });

  window.addEventListener('mouseup', () => {
    if (isResizing) {
      isResizing = false;
      resizer.classList.remove('is-resizing');
      document.body.style.cursor = '';

      // Restore transition
      $('#sidebar').style.transition = '';

      // Trigger terminal refit
      scheduleRefit();

      // Save width
      saveSidebarWidth();
    }
  });
  resizer.addEventListener('keydown', (e) => {
    const current = Number(resizer.getAttribute('aria-valuenow'));
    const step = e.shiftKey ? 32 : 16;
    const widths = { ArrowLeft: current - step, ArrowRight: current + step, Home: 220, End: 600 };
    if (!(e.key in widths)) return;
    e.preventDefault();
    setSidebarWidth(widths[e.key]);
    saveSidebarWidth();
    scheduleRefit();
  });
  resizer.addEventListener('dblclick', () => {
    setSidebarWidth(236);
    saveSidebarWidth();
    scheduleRefit();
  });
}

// Restore saved width on load
try {
  const savedWidth = localStorage.getItem('hangar.sidebarWidth');
  if (/^\d+(?:\.\d+)?px$/.test(savedWidth || '')) setSidebarWidth(parseFloat(savedWidth));
} catch {}

/* ---------- Native workspace chrome ---------- */

function agentIcon(agent) {
  const icon = document.createElement('span');
  icon.className = 'agent-icon';
  icon.setAttribute('aria-hidden', 'true');
  if (agent.color) icon.style.setProperty('--agent-color', agent.color);
  const file = agent.icon?.file;
  if (typeof file === 'string' && /^agent-icons\/[a-z0-9-]+\.png$/.test(file)) {
    if (agent.icon.monochrome) {
      icon.classList.add('agent-mask');
      icon.style.maskImage = `url("${file}")`;
    } else {
      const img = document.createElement('img'); img.src = file; img.alt = ''; img.width = 16; img.height = 16;
      icon.append(img);
    }
  } else {
    icon.innerHTML = iconSvg(agent.kind === 'shell' ? 'terminal' : 'chat');
  }
  return icon;
}

function waitingSessionsInOrder() {
  return orderedSessions().filter((s) => !s.pending && !!s.tmuxName && isWaitingStatus(s.id))
    .sort((a, b) => (statusMetadata[a.id]?.waitingSince || 0) - (statusMetadata[b.id]?.waitingSince || 0));
}

let attentionSignature = '';
function refreshAttention() {
  const waiting = waitingSessionsInOrder();
  $('#attention-count').textContent = waiting.length;
  // With the sidebar hidden, the expand button carries the same count.
  $('#sidebar-expand-count').hidden = !waiting.length;
  $('#sidebar-expand-count').textContent = waiting.length;
  $('#sidebar-expand').setAttribute('aria-label', waiting.length ? `Show sidebar, ${waiting.length} waiting for you` : 'Show sidebar');
  const signature = JSON.stringify([portsView, roomProjectId, activeId, waiting.map((s) => [s.id, sessionDisplayName(s), s.agentId])]);
  if (signature === attentionSignature) { refreshWaitingDurations(); return; }
  attentionSignature = signature;
  const list = $('#attention-list');
  const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.attentionSession : null;
  list.replaceChildren();
  for (const session of waiting) {
    const row = document.createElement('button');
    row.className = 'attention-row' + (!portsView && !roomProjectId && activeId === session.id ? ' active' : '');
    row.dataset.attentionSession = session.id;
    row.setAttribute('aria-label', sessionContext(session));
    const label = document.createElement('span');
    label.className = 'attention-label';
    label.textContent = sessionDisplayName(session);
    const duration = document.createElement('span');
    duration.className = 'waiting-duration';
    duration.dataset.waitingSession = session.id;
    row.append(agentIcon(state.agents[session.agentId] || {}), label, duration);
    row.onclick = () => selectSession(session.id);
    list.append(row);
  }
  if (!waiting.length) {
    const empty = document.createElement('p');
    empty.className = 'attention-empty';
    empty.textContent = 'Nothing right now';
    list.append(empty);
  }
  if (focusedId) [...list.children].find((el) => el.dataset.attentionSession === focusedId)?.focus({ preventScroll: true });
  refreshWaitingDurations();
}

// Tell main which terminal is on screen, so a reply that finishes while you
// watch it, or that you open, counts as seen.
let reportedViewing;
function reportViewing() {
  const session = !portsView && !roomProjectId && state.sessions.find((s) => s.id === activeId);
  const viewing = session && !session.pending ? session.id : null;
  if (viewing === reportedViewing) return;
  reportedViewing = viewing;
  window.hangar.setViewing(viewing).catch(() => {});
}

function observedStatus(session) {
  if (parkedStarts.has(session.id)) return 'Starting…';
  if (session.pending) return 'Stopped';
  const status = statuses[session.id];
  const meta = statusMetadata[session.id];
  const labels = { needs_input: 'Waiting for input', working: 'Working', idle: 'No recent output', exited: 'Agent exited' };
  let label = labels[status] || 'Not yet observed';
  if (status === 'needs_input' && meta?.promptKind === 'approval') label = 'Needs approval';
  if (status === 'needs_input' && meta?.promptKind === 'reply' && meta.seen) label = 'Reply seen';
  if (status && meta?.stale) label += ' · not current';
  return label + (meta?.snoozed ? ' · snoozed' : '');
}

function refreshWorkspaceChrome() {
  const firstRun = !state.projects.length && !state.sessions.length;
  document.body.classList.toggle('first-run', firstRun);
  document.body.classList.toggle('ports-view', portsView);
  document.body.classList.toggle('room-view', !!roomProjectId);
  const viewed = !portsView && !roomProjectId && state.sessions.find((s) => s.id === activeId);
  $('#topbar-room').hidden = !viewed || !isRoomMember(viewed);
  $('#project-room').hidden = !roomProjectId;
  $('#terminals').classList.toggle('hidden', portsView || !!roomProjectId);
  $('#ports').classList.toggle('hidden', !portsView);
  $('#ports-toolbar').hidden = !portsView;
  $('#topbar-right').hidden = portsView || !!roomProjectId;
  $('#sidebar-ports').classList.toggle('active', portsView);
  $('#sidebar-ports').setAttribute('aria-pressed', String(portsView));
  $('#sidebar-ports-count').textContent = portsError ? '?' : portsCheckedAt ? String(portRows.length) : '—';
  $('#sidebar-ports').classList.toggle('scan-failed', !!portsError);
  $('#sidebar-ports').setAttribute('aria-label', portsError ? 'Listening Ports, scan unavailable'
    : portsCheckedAt ? `Listening Ports, ${portRows.length}` : 'Listening Ports, checking');
  $('#running-count').textContent = `${state.sessions.filter((s) => !s.pending && s.tmuxName).length} running`;
  if (portsView) {
    $('#current-title').textContent = 'Listening Ports';
    const age = portsCheckedAt ? Math.max(0, Math.floor((Date.now() - portsCheckedAt) / 1000)) : null;
    const subtitle = portsError ? 'Scan unavailable — last result may be out of date'
      : portsCheckedAt ? `${portRows.length} ports — checked ${age === 0 ? 'just now' : `${age} seconds ago`}` : 'Checking local TCP listeners…';
    $('#current-subtitle').textContent = subtitle;
    setFullContext($('#current-title'), 'Listening Ports');
    setFullContext($('#current-subtitle'), subtitle);
  } else if (roomProjectId) {
    const project = state.projects.find((row) => row.id === roomProjectId);
    $('#current-title').textContent = project.name;
    $('#current-subtitle').textContent = project.path;
    setFullContext($('#current-title'), project.name);
    setFullContext($('#current-subtitle'), project.path);
  }
  if (firstRun) {
    const list = $('#ready-agents');
    list.replaceChildren();
    for (const agent of Object.values(state.agents)) {
      if (agent.kind === 'shell') continue;
      const row = document.createElement('div'); row.className = 'ready-row';
      const label = document.createElement('span'); label.textContent = agent.label;
      const configured = document.createElement('span'); configured.textContent = 'Configured';
      row.append(agentIcon(agent), label, configured); list.append(row);
    }
    if (!list.children.length) { const row = document.createElement('div'); row.className = 'ready-row'; row.textContent = 'No agent CLIs configured'; list.append(row); }
    $('#ready-tmux').textContent = state.noTmux ? 'Unavailable' : 'Available';
  }
}

function addDetail(list, title, value, className = '') {
  const key = document.createElement('dt'); key.textContent = title;
  const text = document.createElement('dd'); text.textContent = value || '—'; text.className = className;
  list.append(key, text);
}

let inspectorView = 'details';

const filesResizer = $('#files-resizer');
const filesWidthKey = 'hangar.filesWidth';
const filesMinWidth = Number(filesResizer.getAttribute('aria-valuemin'));
const filesMaxWidth = Number(filesResizer.getAttribute('aria-valuemax'));
const filesDefaultWidth = Number(filesResizer.getAttribute('aria-valuenow'));
let filesWidth = filesDefaultWidth;

function setFilesWidth(percent) {
  filesWidth = Math.max(filesMinWidth, Math.min(filesMaxWidth, Math.round(percent)));
  $('#inspector').style.setProperty('--files-width', `${filesWidth}%`);
  filesResizer.setAttribute('aria-valuenow', String(filesWidth));
  filesResizer.setAttribute('aria-valuetext', `${filesWidth}% of workspace`);
}

function saveFilesWidth() {
  try { localStorage.setItem(filesWidthKey, String(filesWidth)); } catch {}
}

try {
  const saved = Number(localStorage.getItem(filesWidthKey));
  if (saved >= filesMinWidth && saved <= filesMaxWidth) setFilesWidth(saved);
} catch {}

let filesDragOffset = 0;
filesResizer.addEventListener('pointerdown', (event) => {
  if (!event.isPrimary || event.button !== 0) return;
  event.preventDefault();
  filesResizer.focus({ preventScroll: true });
  filesDragOffset = $('#inspector').getBoundingClientRect().left - event.clientX;
  filesResizer.setPointerCapture(event.pointerId);
  filesResizer.classList.add('is-resizing');
});

filesResizer.addEventListener('pointermove', (event) => {
  if (!filesResizer.hasPointerCapture(event.pointerId)) return;
  const { right, width } = $('#workspace').getBoundingClientRect();
  if (width) setFilesWidth(100 * (right - event.clientX - filesDragOffset) / width);
});

filesResizer.addEventListener('lostpointercapture', () => {
  filesResizer.classList.remove('is-resizing');
  saveFilesWidth();
});

filesResizer.addEventListener('keydown', (event) => {
  const widths = { ArrowLeft: filesWidth + 5, ArrowRight: filesWidth - 5, Home: filesMinWidth, End: filesMaxWidth };
  if (!Object.hasOwn(widths, event.key) || event.metaKey || event.ctrlKey || event.altKey) return;
  event.preventDefault();
  setFilesWidth(widths[event.key]);
  saveFilesWidth();
});

filesResizer.addEventListener('dblclick', () => {
  setFilesWidth(filesDefaultWidth);
  saveFilesWidth();
});

for (const view of ['details', 'files', 'changes', 'room']) {
  $(`#inspector-${view}-view`).onclick = () => {
    inspectorView = view;
    refreshSessionInspector();
  };
}

$('#topbar-files').onclick = () => {
  inspectorView = $('#topbar-files').getAttribute('aria-pressed') === 'true' ? 'details' : 'files';
  setInspectorVisible(true);
};

const changesLocation = $('#git-changes-location');

/* ---------- File path actions (Changes and Files) ---------- */

const pathMenu = $('#path-menu');
let pathMenuOpener = null;

function hidePathMenu() {
  if (pathMenu.hidden) return;
  pathMenu.hidden = true;
  restoreFocusFrom(pathMenu, pathMenuOpener);
  pathMenuOpener = null;
}

/** Insert shell-quoted text into the active live terminal, as a Finder drop does. */
function insertPathIntoTerminal(absolutePath) {
  const session = state.sessions.find((s) => s.id === activeId);
  const entry = terms.get(activeId);
  if (!session || session.pending || !entry) return showError('Select a running session to insert a path.');
  if (UNQUOTABLE_PATH.test(absolutePath)) return showError('This path has a control character and cannot be typed safely.');
  entry.term.paste(`${shellEscapePath(absolutePath)} `);
  entry.term.focus();
}

function showPathMenu({
  x, y, opener, sessionId, projectId, base, relativePath, absolutePath, deleted,
  canOpen = !deleted, canReveal = !deleted,
}) {
  hideContextMenu();
  pathMenuOpener = opener || null;
  const live = state.sessions.find((s) => s.id === activeId && !s.pending) && terms.has(activeId);
  const items = [
    ['Open', canOpen, async () => {
      const result = await window.hangar.openProjectPath(sessionId, projectId, base, relativePath, 'open');
      if (!result.ok) showError(result.error || 'Could not open this file.');
    }],
    ['Reveal in Finder', canReveal, async () => {
      const result = await window.hangar.openProjectPath(sessionId, projectId, base, relativePath, 'reveal');
      if (!result.ok) showError(result.error || 'Could not reveal this file.');
    }],
    ['Copy Path', !!absolutePath, () => { window.hangar.copyText(absolutePath); showToast('Path copied'); }],
    ['Copy Relative Path', true, () => { window.hangar.copyText(relativePath); showToast('Relative path copied'); }],
    ['Insert Path into Terminal', !!absolutePath && live, () => insertPathIntoTerminal(absolutePath)],
  ];
  pathMenu.replaceChildren(...items.map(([label, enabled, run]) => {
    const item = document.createElement('div');
    item.className = 'ctx-item';
    item.setAttribute('role', 'menuitem');
    item.tabIndex = -1;
    item.textContent = label;
    if (!enabled) {
      item.setAttribute('aria-disabled', 'true');
      item.style.opacity = '.45';
    }
    item.onclick = (event) => {
      event.stopPropagation();
      if (!enabled) return;
      hidePathMenu();
      run();
    };
    return item;
  }));
  pathMenu.hidden = false;
  pathMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - pathMenu.offsetWidth - 8))}px`;
  pathMenu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - pathMenu.offsetHeight - 8))}px`;
  if (opener && !(x && y && opener !== document.activeElement)) pathMenu.querySelector('.ctx-item')?.focus();
}

pathMenu.addEventListener('mousedown', (event) => event.preventDefault());
pathMenu.addEventListener('keydown', (event) => {
  const items = [...pathMenu.querySelectorAll('.ctx-item')];
  const index = items.indexOf(document.activeElement);
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  } else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    document.activeElement?.click();
  } else if (event.key === 'Escape' || event.key === 'Tab') {
    event.preventDefault();
    event.stopPropagation();
    hidePathMenu();
  }
});
window.addEventListener('click', (event) => {
  if (!pathMenu.hidden && !pathMenu.contains(event.target)) hidePathMenu();
}, { capture: true });

/* ---------- Review comments → agent ---------- */

function commentTarget() {
  const session = state.sessions.find((s) => s.id === changesSessionId);
  const agent = session && state.agents[session.agentId];
  if (!session || session.pending || !agent || agent.kind === 'shell' || !terms.has(session.id)) return null;
  const current = statuses[session.id];
  // A finished turn waits for a reply; an approval prompt is mid-turn and would
  // read the pasted text as its answer.
  const canSubmit = current === 'idle'
    || (current === 'needs_input' && statusMetadata[session.id]?.promptKind === 'reply');
  const reason = {
    working: 'The agent is working. Insert types the comments without submitting.',
    needs_input: 'The agent is asking a question. Answer it first, or Insert the comments.',
    exited: 'The agent has exited.',
  }[current];
  return { sessionId: session.id, canSubmit, reason };
}

projectFiles.configure({ pathMenu: showPathMenu });

gitChanges.configure({
  commentTarget,
  pathMenu: showPathMenu,
  deliver(sessionId, text, submit) {
    const entry = terms.get(sessionId);
    if (!entry) return;
    entry.term.paste(text);
    entry.term.focus();
    // Let the bracketed paste land before Return submits it.
    if (submit) setTimeout(() => window.hangar.termInput(sessionId, '\r'), 150);
    showToast(submit ? 'Comments sent to the agent' : 'Comments typed into the prompt');
  },
});

/* ---------- Per-session change counts ---------- */

let gitSummaryTimer;
let gitSummaryGeneration = 0;

function sessionDiffText(sessionId) {
  const summary = gitSummaries[sessionId];
  return summary && !summary.error && summary.files ? summary : null;
}

function fillSessionDiff(el, sessionId) {
  const summary = sessionDiffText(sessionId);
  el.hidden = !summary;
  el.replaceChildren();
  if (!summary) return;
  const added = document.createElement('span');
  added.className = 'added';
  added.textContent = `+${summary.added}`;
  const removed = document.createElement('span');
  removed.className = 'removed';
  removed.textContent = ` −${summary.removed}`;
  el.append(added, removed);
  el.title = `${summary.files} file${summary.files === 1 ? '' : 's'} changed ${summary.scope === 'session' ? 'since this session started' : 'and not committed'}`;
}

async function pollGitSummaries() {
  const request = ++gitSummaryGeneration;
  clearTimeout(gitSummaryTimer);
  const ids = state.sessions.filter((s) => !s.pending && s.tmuxName).map((s) => s.id);
  if (!ids.length) {
    for (const key of Object.keys(gitSummaries)) delete gitSummaries[key];
    for (const el of document.querySelectorAll('.session-diff[data-session-id]')) fillSessionDiff(el, el.dataset.sessionId);
    refreshChangesCard();
  } else if (!document.hidden) {
    try {
      const { summaries } = await window.hangar.getGitSummary(ids);
      if (request !== gitSummaryGeneration) return;
      for (const key of Object.keys(gitSummaries)) if (!summaries[key]) delete gitSummaries[key];
      Object.assign(gitSummaries, summaries);
      for (const el of document.querySelectorAll('.session-diff[data-session-id]')) fillSessionDiff(el, el.dataset.sessionId);
      refreshChangesCard();
    } catch {}
  }
  if (request === gitSummaryGeneration) {
    gitSummaryTimer = setTimeout(pollGitSummaries, document.hasFocus() ? 5000 : 15000);
  }
}

function refreshChangesCard() {
  const section = $('#inspector-changes-section');
  const summary = sessionDiffText(activeId);
  section.hidden = !summary;
  if (!summary) return;
  $('#inspector-changes').textContent = `+${summary.added} −${summary.removed} in ${summary.files} file${summary.files === 1 ? '' : 's'} ${summary.scope === 'session' ? 'since this session started' : 'not committed'}`;
}

$('#inspector-changes').onclick = () => {
  showChangesView(sessionDiffText(activeId)?.scope === 'session' ? 'session' : 'uncommitted');
};

function showChangesView(scope) {
  if (portsView || roomProjectId) {
    portsView = false;
    roomProjectId = null;
    render();
  }
  inspectorView = 'changes';
  setInspectorVisible(true);
  refreshSessionInspector();
  if (scope) gitChanges.showScope(scope);
}

document.addEventListener('visibilitychange', () => { if (!document.hidden) pollGitSummaries(); });
setTimeout(pollGitSummaries, 1500);

function refreshSessionInspector() {
  const session = state.sessions.find((s) => s.id === activeId);
  const project = state.projects.find((p) => p.id === session?.projectId);
  const selectedPort = portsView && portRows.find((r) => portKey(r) === selectedPortKey);
  const showSession = !portsView && !roomProjectId && !!session;
  const selectedProject = !session ? state.projects[0] : null;
  const changesSession = session || null;
  changesSessionId = changesSession?.id ?? null;
  refreshChangesCard();
  const changesFolder = changesSession?.worktreePath || changesSession?.launchPath || (selectedProject || project)?.path;
  const canShowChanges = !portsView && !roomProjectId && !!changesFolder;
  const canShowRoom = showSession && !!project;
  if (canShowChanges) {
    changesLocation.textContent = changesFolder.split('/').filter(Boolean).pop() || changesFolder;
    changesLocation.title = changesFolder;
  }
  const showChanges = canShowChanges && inspectorView === 'changes';
  const showFiles = showSession && inspectorView === 'files';
  const showRoom = canShowRoom && inspectorView === 'room';
  const inspectorOpen = !document.body.classList.contains('inspector-hidden');
  $('#topbar-files').hidden = !showSession;
  $('#topbar-files').setAttribute('aria-pressed', String(showFiles && inspectorOpen));
  filesResizer.hidden = !(showFiles || showChanges || showRoom) || !inspectorOpen;
  $('#inspector-views').hidden = !showSession && !canShowChanges;
  $('#inspector-files-view').hidden = !showSession;
  $('#inspector-changes-view').hidden = !canShowChanges;
  $('#inspector-room-view').hidden = !canShowRoom;
  $('#inspector-room-view').setAttribute('aria-pressed', String(showRoom));
  $('#inspector-details-view').setAttribute('aria-pressed', String(!showFiles && !showChanges && !showRoom));
  $('#inspector-changes-view').setAttribute('aria-pressed', String(showChanges));
  $('#inspector-files-view').setAttribute('aria-pressed', String(showFiles));
  $('#session-inspector').hidden = !showSession || showFiles || showChanges || showRoom;
  $('#inspector').classList.toggle('files-mode', showFiles || showChanges || showRoom);
  $('#inspector-room').hidden = !showRoom;
  teamRoom.show(roomProjectId ? $('#project-room') : showRoom && inspectorOpen ? $('#inspector-room') : null,
    roomProjectId || project?.id);
  gitChanges.update(changesSession, selectedProject || project, showChanges, inspectorOpen);
  projectFiles.update(session?.id, session?.worktreePath || project?.path || session?.launchPath,
    showFiles, inspectorOpen, session?.worktreePath || session?.launchPath || project?.path);
  $('#port-inspector').hidden = !portsView;
  $('#inspector-empty').classList.toggle('hidden', portsView || !!session || showChanges);
  if (portsView) { renderPortInspector(selectedPort); return; }
  const status = $('#current-status');
  status.classList.toggle('hidden', !session);
  if (!session) return;
  status.classList.toggle('needs_input', statuses[session.id] === 'needs_input' && !session.pending);
  status.textContent = observedStatus(session);
  status.dataset.sessionId = session.id;
  const details = $('#inspector-session-details'); details.replaceChildren();
  const agent = state.agents[session.agentId] || {};
  addDetail(details, 'Agent', agent.label || session.agentId);
  addDetail(details, 'State', observedStatus(session));
  addDetail(details, 'Created', session.createdAt ? new Date(session.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Not recorded');
  addDetail(details, 'Folder', session.launchPath || session.worktreePath || project?.path || 'Unknown', 'folder-path');
  $('#inspector-note-section').hidden = !!session.pending;
  $('#inspector-observation').hidden = !!session.pending;
  $('#inspector-ports-section').hidden = !!session.pending;
  $('#inspector-conversation').classList.toggle('conversation-first', !!session.pending);
  $('#inspector-note').textContent = session.note || '';
  const meta = statusMetadata[session.id];
  $('#inspector-reason').textContent = session.pending ? 'No managed process is running for this stopped session.'
    : meta?.reason || 'No status observation is available yet. The terminal remains the source of truth.';
  $('#inspector-excerpt').hidden = session.pending || !meta?.tailExcerpt;
  $('#inspector-excerpt').textContent = meta?.tailExcerpt || '';
  const snooze = $('#inspector-snooze');
  snooze.hidden = session.pending || statuses[session.id] !== 'needs_input';
  snooze.textContent = meta?.snoozed ? 'Unsnooze Attention' : 'Snooze Attention';
  $('#inspector-conversation').hidden = agent.kind === 'shell';
  const reference = session.conversationId || session.autoTitleConversationId;
  const cap = startCapability(session);
  // A recovered title reference is saved context, not an established resume target.
  // Show it before launch without promoting it to conversationId.
  $('#inspector-conversation-heading').textContent = session.conversationId ? 'Linked conversation'
    : reference ? 'Saved conversation' : 'Conversation';
  const conversationTitle = $('#inspector-conversation-title');
  conversationTitle.hidden = !session.autoTitle || !reference || session.autoTitleConversationId !== reference;
  conversationTitle.textContent = conversationTitle.hidden ? '' : session.autoTitle;
  $('#inspector-conversation-id').textContent = reference || (session.pending && cap.resume
    ? 'Resume available in agent' : 'Conversation not identified yet');
  const conversationHint = $('#inspector-conversation-hint');
  conversationHint.hidden = !!session.conversationId;
  conversationHint.textContent = session.pending && cap.picker
    ? 'Resume opens the agent’s conversation picker or continue action.'
    : reference ? 'Recovered from saved history. An exact resume link has not been established.'
    : session.pending ? 'Conversation details will appear after the agent identifies a conversation.'
    : 'Conversation details will appear when the agent identifies the active conversation.';
  $('#inspector-link').textContent = session.conversationId ? 'Change Conversation…' : 'Set Conversation ID…';
  const ports = $('#inspector-ports'); ports.replaceChildren();
  // A failed scan is unknown, not zero: keep the last observation, say it may be out of date.
  if (portsError) {
    const unknown = document.createElement('p'); unknown.className = 'inspector-ports-error';
    unknown.textContent = portsCheckedAt ? 'Port scan unavailable. These are the last known listeners and may be out of date.'
      : 'Port scan unavailable. Could not determine current listeners.';
    ports.append(unknown);
  }
  if (!portsError || portsCheckedAt) {
    const rows = session.pending ? [] : portRows.filter((r) => r.sessionId === session.id);
    for (const row of rows) {
      const item = document.createElement('div'); item.className = 'inspector-port';
      const num = document.createElement('button'); num.className = 'text-button'; num.textContent = row.port;
      num.onclick = () => window.hangar.openUrl(`http://localhost:${row.port}`).catch((err) => showError(err.message));
      const process = document.createElement('span'); process.className = 'port-process'; process.textContent = row.command;
      const pid = document.createElement('small'); pid.textContent = ` · ${row.pid}`; process.append(pid); process.title = `${row.command} · PID ${row.pid}`;
      const stop = document.createElement('button'); stop.className = 'btn-secondary'; stop.textContent = 'Stop'; stop.disabled = !!portsError;
      stop.setAttribute('aria-label', `Stop ${row.command}, process ${row.pid}`); stop.onclick = () => stopPortProcess(row);
      item.append(num, process, stop); ports.append(item);
    }
    if (!rows.length) { const empty = document.createElement('p'); empty.textContent = !portsCheckedAt ? 'Checking listeners…' : portsError ? 'None in the last scan.' : 'No attributed listeners.'; ports.append(empty); }
  }
  $('#inspector-all-ports').textContent = portsError ? 'All listening ports — scan unavailable…' : `All listening ports${portsCheckedAt ? ` (${portRows.length})` : ''}…`;
  const waiting = waitingSessionsInOrder();
  const current = waiting.findIndex((s) => s.id === activeId);
  const next = waiting[(current + 1) % waiting.length];
  $('#next-waiting').hidden = !next || (waiting.length === 1 && next.id === activeId);
  $('#next-waiting-title').textContent = next ? sessionDisplayName(next) : '';
}

function renderPortInspector(row) {
  const inspector = $('#port-inspector'); inspector.replaceChildren();
  const title = document.createElement('h2'); title.className = 'port-inspector-title';
  title.textContent = row ? `Port ${row.port}` : 'Listening Ports'; inspector.append(title);
  if (!row) {
    const hint = document.createElement('p'); hint.className = 'port-inspector-note';
    hint.textContent = 'Select a listener to see its process, session, and stop action.'; inspector.append(hint); return;
  }
  const details = document.createElement('dl'); details.className = 'port-details';
  addDetail(details, 'Process', row.command); addDetail(details, 'PID', String(row.pid)); addDetail(details, 'Address', row.address);
  const owner = state.sessions.find((s) => s.id === row.sessionId);
  addDetail(details, 'Session', owner ? sessionDisplayName(owner) : 'Unknown ownership');
  addDetail(details, 'Project', row.projectName || 'Unknown'); inspector.append(details);
  const actions = document.createElement('div'); actions.className = 'port-inspector-actions';
  const open = document.createElement('button'); open.className = 'btn-secondary'; open.textContent = 'Open in Browser';
  open.onclick = () => window.hangar.openUrl(`http://localhost:${row.port}`).catch((err) => showError(err.message));
  const stop = document.createElement('button'); stop.className = 'btn-secondary'; stop.textContent = 'Stop Process…'; stop.disabled = !!portsError;
  stop.onclick = () => stopPortProcess(row); actions.append(open, stop); inspector.append(actions);
  if (owner) { const link = document.createElement('button'); link.className = 'text-button'; link.style.marginTop = '16px'; link.textContent = 'Go to Session'; link.onclick = () => selectSession(owner.id); inspector.append(link); }
  const note = document.createElement('p'); note.className = 'port-inspector-note';
  note.textContent = portsError ? 'The scan is unavailable. This is a previous observation; refresh before stopping the process.'
    : owner ? 'Stopping the process may close other ports it owns. The session stays open.'
    : 'Ownership could not be connected to a managed session. Verify the process before stopping it.';
  inspector.append(note);
}

function renderStoppedSession(session) {
  const stopped = !!session?.pending && !parkedStarts.has(session.id);
  $('#stopped').classList.toggle('hidden', !stopped);
  if (!stopped) return;
  const agent = state.agents[session.agentId] || {};
  const cap = startCapability(session);
  $('#stopped-title').textContent = sessionDisplayName(session);
  $('#stopped-agent-icon').replaceChildren(agentIcon(agent));
  $('#stopped-note-text').textContent = session.note || 'Add a note to remember where you left off.';
  $('#stopped-resume').textContent = cap.resume ? 'Resume' : cap.shell ? 'Open Terminal' : 'Start Session';
  $('#stopped-fresh').hidden = !cap.resume;
  $('#stopped-explanation').textContent = cap.shell
    ? 'Opens a new terminal in this folder. Output from the earlier terminal is not kept.'
    : cap.explicit && session.conversationId ? 'Resumes the linked conversation in a new terminal. Output from the earlier terminal is not kept.'
    : cap.picker ? 'Opens the agent’s configured conversation picker or continue action. Output from the earlier terminal is not kept.'
    : 'Starts a new agent conversation in this folder. This agent has no configured resume action.';
}

function setInspectorVisible(visible) {
  const hadFocus = $('#inspector').contains(document.activeElement) || document.activeElement === filesResizer;
  document.body.classList.toggle('inspector-hidden', !visible);
  $('#inspector-toggle').setAttribute('aria-expanded', String(visible));
  if (!visible && hadFocus) $('#inspector-toggle').focus();
  try { localStorage.setItem('hangar.inspectorHidden', visible ? '0' : '1'); } catch {}
  refreshSessionInspector();
  scheduleRefit();
}

$('#inspector-toggle').onclick = () => setInspectorVisible(document.body.classList.contains('inspector-hidden'));
$('#inspector-rename').onclick = () => activeId && promptRenameSession(activeId);
$('#inspector-link').onclick = () => activeId && promptSetConversationId(activeId);
$('#inspector-snooze').onclick = async () => {
  const id = activeId;
  if (!id) return;
  try { await window.hangar.snoozeStatus(id, !statusMetadata[id]?.snoozed); } catch (err) { showError(err.message); }
};
$('#next-waiting').onclick = jumpToNextWaitingSession;
$('#stopped-resume').onclick = () => activeId && openStoppedSession(activeId);
$('#stopped-fresh').onclick = () => activeId && showTerm(activeId, false);
$('#stopped-edit-note').onclick = (event) => openBreadcrumbEditor(event.currentTarget);
$('#stopped-handoff').onclick = () => activeId && openHandoffModal(activeId);
$('#current-status').onclick = (event) => toggleStatusPopover(event.currentTarget);
$('#current-status').onkeydown = (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  toggleStatusPopover(event.currentTarget);
};
setInterval(() => { if (portsView) refreshWorkspaceChrome(); }, 1000);

/* ---------- Sidebar Reordering ---------- */

// The row being dragged. dataTransfer contents are unreadable during dragover,
// so drop targets read this instead. Rebuilding the tree mid-drag would detach
// the drag source, so render() waits for the drag to end.
let sidebarDrag = null;
let renderAfterDrag = false;

function clearDropMarks() {
  $('#tree').querySelectorAll('.drop-before, .drop-after')
    .forEach((el) => el.classList.remove('drop-before', 'drop-after'));
}

/** Move `id` to sit before `beforeId` (null: last) among `siblingIds`, unless that is where it is. */
async function moveSidebarItem(kind, id, beforeId, siblingIds) {
  const index = siblingIds.indexOf(id);
  if (beforeId === id || beforeId === (siblingIds[index + 1] ?? null)) return;
  try {
    state = kind === 'project'
      ? await window.hangar.moveProject(id, beforeId)
      : await window.hangar.moveSession(id, beforeId);
    render();
  } catch (err) {
    showError(err.message);
  }
}

/** ⌥⌘↑ / ⌥⌘↓ moves the focused row: the keyboard path for drag to reorder. */
function handleReorderKey(e, kind, id, siblingIds) {
  if (!e.altKey || !e.metaKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return false;
  e.preventDefault();
  const index = siblingIds.indexOf(id);
  if (e.key === 'ArrowUp' && index > 0) moveSidebarItem(kind, id, siblingIds[index - 1], siblingIds);
  if (e.key === 'ArrowDown' && index < siblingIds.length - 1) {
    moveSidebarItem(kind, id, siblingIds[index + 2] ?? null, siblingIds);
  }
  return true;
}

/**
 * Let `handle` drag `target` (a project group or a session row) among the rows
 * of the same `group`. A drop on the top half of a row lands before it; on the
 * bottom half, after it.
 */
function enableReorder(handle, target, kind, id, group, siblingIds) {
  handle.draggable = true;
  handle.addEventListener('dragstart', (e) => {
    e.stopPropagation();
    sidebarDrag = { kind, id, group };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(`application/x-clihanger-${kind}`, id);
    hideIdentityDetail();
    requestAnimationFrame(() => target.classList.add('dragging'));
  });
  handle.addEventListener('dragend', () => {
    sidebarDrag = null;
    target.classList.remove('dragging');
    clearDropMarks();
    if (renderAfterDrag) render();
  });
  const accepts = () => sidebarDrag?.kind === kind && sidebarDrag.group === group;
  const dropsAfter = (e) => {
    const rect = target.getBoundingClientRect();
    return e.clientY > rect.top + rect.height / 2;
  };
  target.addEventListener('dragover', (e) => {
    if (!accepts()) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    const after = dropsAfter(e);
    if (target.classList.contains(after ? 'drop-after' : 'drop-before')) return;
    clearDropMarks();
    if (sidebarDrag.id !== id) target.classList.add(after ? 'drop-after' : 'drop-before');
  });
  target.addEventListener('dragleave', (e) => {
    if (!target.contains(e.relatedTarget)) target.classList.remove('drop-before', 'drop-after');
  });
  target.addEventListener('drop', (e) => {
    if (!accepts()) return;
    e.preventDefault();
    e.stopPropagation();
    clearDropMarks();
    const beforeId = dropsAfter(e) ? siblingIds[siblingIds.indexOf(id) + 1] ?? null : id;
    moveSidebarItem(kind, sidebarDrag.id, beforeId, siblingIds);
  });
}

/* ---------- Rendering Tree & Affordances ---------- */

function render() {
  if (sidebarDrag) {
    renderAfterDrag = true;
    return;
  }
  renderAfterDrag = false;
  if (!state.projects.some((project) => project.id === roomProjectId)) roomProjectId = null;
  teamRoom.sync(state.projects);
  const tree = $('#tree');
  const treeScrollTop = $('.sidebar-scroll').scrollTop;
  const focused = tree.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = focused?.dataset.sidebarFocus;
  const focusProject = focused?.closest('.project')?.dataset.projectId;
  hideIdentityDetail();
  tree.innerHTML = '';

  const groups = [
    ...state.projects.map((p) => ({
      project: p,
      sessions: state.sessions.filter((s) => s.projectId === p.id),
    })),
  ];

  const orphans = state.sessions.filter((s) => !s.projectId);
  if (orphans.length) {
    groups.push({ project: { id: null, name: 'Unassigned' }, sessions: orphans });
  }

  const projectIds = state.projects.map((p) => p.id);
  const activeSession = state.sessions.find((s) => s.id === activeId);
  // A Room agent's terminal has no row of its own, so its Team Room row shows as active.
  const activeRoomId = roomProjectId
    || (!portsView && activeSession && isRoomMember(activeSession) ? activeSession.projectId : null);
  for (const g of groups) {
    const members = g.sessions.filter(isRoomMember);
    const listed = g.sessions.filter((s) => !isRoomMember(s));
    const isCollapsed = g.project.id && collapsedProjects.has(g.project.id);
    const wrap = document.createElement('div');
    wrap.className = 'project' + (isCollapsed ? ' collapsed' : '') + (!g.sessions.length ? ' empty-project' : '');
    wrap.dataset.projectId = g.project.id || 'unassigned';
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', g.project.name);

    const row = document.createElement('div');
    row.className = 'project-row';
    const toggle = document.createElement(g.project.id ? 'button' : 'div');
    toggle.className = 'project-toggle';
    toggle.dataset.sidebarFocus = `project:${g.project.id}`;
    setFullContext(toggle, [g.project.name, g.project.path].filter(Boolean).join('\n'));
    if (g.project.id) {
      toggle.innerHTML = iconSvg('chevronDown', 'icon-sm project-chevron');
      toggle.setAttribute('aria-expanded', String(!isCollapsed));
      toggle.onclick = (e) => {
        e.stopPropagation();
        if (collapsedProjects.has(g.project.id)) collapsedProjects.delete(g.project.id);
        else collapsedProjects.add(g.project.id);
        try { localStorage.setItem('hangar.collapsedProjects', JSON.stringify([...collapsedProjects])); } catch {}
        render();
      };
      toggle.onkeydown = (e) => {
        if (handleReorderKey(e, 'project', g.project.id, projectIds)) return;
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        if ((e.key === 'ArrowRight') === !!isCollapsed) toggle.click();
      };
    }
    toggle.insertAdjacentHTML('beforeend', iconSvg('folder', 'project-folder'));

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = g.project.name;
    if (g.project.id) {
      row.oncontextmenu = async (e) => {
        e.preventDefault();
        const { confirmed } = await showModal({
          title: 'Remove Project',
          message: `Remove "${g.project.name}" from CliHanger? Active sessions will become unassigned.`,
          confirmText: 'Remove',
          isDanger: true,
        });
        if (!confirmed) return;
        try {
          state = await window.hangar.removeProject(g.project.id);
          render();
        } catch (err) {
          showError(err.message);
        }
      };
    }
    toggle.appendChild(name);
    if (listed.length) {
      const count = document.createElement('span');
      count.className = 'project-count';
      count.textContent = listed.length;
      count.setAttribute('aria-hidden', 'true');
      toggle.appendChild(count);
      toggle.setAttribute('aria-label', `${toggle.getAttribute('aria-label')}\n${listed.length} session${listed.length === 1 ? '' : 's'}`);
    }
    row.appendChild(toggle);

    if (g.project.id) {
      const actions = document.createElement('div');
      actions.className = 'project-actions';

      const launchBtn = document.createElement('button');
      launchBtn.className = 'project-launch-btn';
      launchBtn.title = `New terminal or agent in ${g.project.name}`;
      launchBtn.dataset.sidebarFocus = `launch:${g.project.id}`;
      launchBtn.setAttribute('aria-label', `New session in ${g.project.name}`);
      launchBtn.setAttribute('aria-expanded', String(openLauncherProjectId === g.project.id));
      launchBtn.innerHTML = iconSvg('plus');
      launchBtn.onclick = (e) => {
        e.stopPropagation();
        if (openLauncherProjectId !== g.project.id) delete projectPresetsCache[g.project.id];
        openLauncherProjectId = openLauncherProjectId === g.project.id ? null : g.project.id;
        collapsedProjects.delete(g.project.id);
        try { localStorage.setItem('hangar.collapsedProjects', JSON.stringify([...collapsedProjects])); } catch {}
        render();
      };
      actions.appendChild(launchBtn);

      const closeAllBtn = document.createElement('button');
      closeAllBtn.className = 'project-close-btn';
      closeAllBtn.title = `Close all sessions in ${g.project.name}`;
      closeAllBtn.setAttribute('aria-label', closeAllBtn.title);
      closeAllBtn.dataset.sidebarFocus = `close-all:${g.project.id}`;
      closeAllBtn.disabled = !g.sessions.length || closingProjects.has(g.project.id);
      closeAllBtn.innerHTML = iconSvg('close', 'icon-sm');
      closeAllBtn.onclick = (e) => {
        e.stopPropagation();
        confirmCloseProjectSessions(g.project.id);
      };
      actions.appendChild(closeAllBtn);

      row.appendChild(actions);
      enableReorder(row, wrap, 'project', g.project.id, 'projects', projectIds);
    }
    wrap.appendChild(row);

    if (g.project.id && !isCollapsed) {
      wrap.append(teamRoom.sidebarRow(g.project.id, members, activeRoomId === g.project.id,
        () => showProjectRoom(g.project.id)));
    }

    if (g.project.id && openLauncherProjectId === g.project.id) {
      const launcher = document.createElement('div');
      launcher.className = 'project-launcher';

      const heading = document.createElement('div');
      heading.className = 'launcher-heading';
      heading.innerHTML = '<span>Start Session</span><small>⇧ click for worktree</small>';
      launcher.appendChild(heading);

      for (const [agentId, agent] of Object.entries(state.agents)) {
        const btn = document.createElement('button');
        btn.className = 'launcher-option';
        btn.dataset.sidebarFocus = `option:${g.project.id}:${agentId}`;
        btn.title = `Start ${agent.label} (⇧-click for git worktree)`;
        btn.setAttribute('aria-label', `Start ${agent.label}`);
        const launcherIcon = document.createElement('span');
        launcherIcon.className = 'launcher-icon';
        launcherIcon.style.setProperty('--launcher-color', agent.color);
        launcherIcon.innerHTML = agent.kind === 'shell'
          ? iconSvg('terminal')
          : '<span class="launcher-dot"></span>';

        const copy = document.createElement('span');
        copy.className = 'launcher-copy';
        const label = document.createElement('strong');
        label.textContent = agent.label;
        const kind = document.createElement('small');
        kind.textContent = agent.kind === 'shell' ? 'Regular shell' : 'Agent CLI';
        copy.append(label, kind);

        const arrow = document.createElement('span');
        arrow.innerHTML = iconSvg('chevronDown', 'launcher-arrow');
        btn.append(launcherIcon, copy, arrow);
        btn.onclick = async (e) => {
          e.stopPropagation();
          let branch = undefined;
          if (e.altKey || e.shiftKey) {
            const { confirmed, value } = await showModal({
              title: `Create Git Worktree (${agent.label})`,
              message: 'Enter a branch name for an isolated worktree:',
              inputPlaceholder: 'feature-branch',
              confirmText: 'Create Worktree',
            });
            if (!confirmed || !value) return;
            branch = value;
          }
          try {
            state = await window.hangar.createSession(g.project.id, agentId, branch);
            openLauncherProjectId = null;
            selectSession(state.lastActiveSessionId);
          } catch (err) {
            showError(err.message);
          }
        };
        launcher.appendChild(btn);
      }

      // Project Presets (F3)
      if (projectPresetsCache[g.project.id] === undefined) {
        projectPresetsCache[g.project.id] = null;
        window.hangar.listPresets(g.project.id).then((res) => {
          projectPresetsCache[g.project.id] = res;
          if (openLauncherProjectId === g.project.id) render();
        }).catch(() => {});
      }

      const presetsData = projectPresetsCache[g.project.id];
      if (presetsData?.error) {
        const error = document.createElement('div');
        error.className = 'launcher-heading';
        error.textContent = presetsData.error;
        launcher.appendChild(error);
      }
      const presetEntries = Object.entries(presetsData?.presets || {});
      if (presetEntries.length > 0) {
        const divider = document.createElement('div');
        divider.className = 'launcher-preset-divider';
        launcher.appendChild(divider);

        const presetHeading = document.createElement('div');
        presetHeading.className = 'launcher-heading';
        presetHeading.innerHTML = '<span>Presets</span><small>launch multiple</small>';
        launcher.appendChild(presetHeading);

        for (const [pName, pSessions] of presetEntries) {
          const pBtn = document.createElement('button');
          pBtn.className = 'launcher-option launcher-preset';
          pBtn.dataset.sidebarFocus = `preset:${g.project.id}:${pName}`;
          const sessionCount = Array.isArray(pSessions) ? pSessions.length : 0;
          pBtn.setAttribute('aria-label', `Preset ${pName}`);

          const pIcon = document.createElement('span');
          pIcon.className = 'launcher-icon';
          pIcon.innerHTML = iconSvg('package');

          const pCopy = document.createElement('span');
          pCopy.className = 'launcher-copy';
          const pLabel = document.createElement('strong');
          pLabel.textContent = pName;
          const pKind = document.createElement('small');
          pKind.textContent = `${sessionCount} session${sessionCount === 1 ? '' : 's'}`;
          pCopy.append(pLabel, pKind);

          const pArrow = document.createElement('span');
          pArrow.innerHTML = iconSvg('chevronDown', 'launcher-arrow');
          pBtn.append(pIcon, pCopy, pArrow);

          pBtn.onclick = (e) => {
            e.stopPropagation();
            openLauncherProjectId = null;
            render();
            openPresetModal(g.project.id, pName);
          };
          launcher.appendChild(pBtn);
        }
      }

      wrap.appendChild(launcher);
    }

    const sessionsContainer = document.createElement('div');
    sessionsContainer.className = 'project-sessions';

    const sessionIds = listed.map((s) => s.id);
    const sessionGroup = `sessions:${g.project.id}`;
    for (const s of listed) {
      const agent = state.agents[s.agentId] || { label: s.agentId, color: '#7b7b7c' };
      const el = document.createElement('div');
      el.setAttribute('data-session-id', s.id);
      el.dataset.sidebarFocus = `session:${s.id}`;
      el.tabIndex = 0;
      el.setAttribute('role', 'button');
      const st = s.pending ? 'exited' : (statuses[s.id] || 'unknown');
      const meta = statusMetadata[s.id] || {};
      const dotMeta = s.pending ? {} : meta;

      const dot = document.createElement('span');
      dot.className = statusDotClass(st, dotMeta);
      dot.setAttribute('aria-label', `Status: ${lifecycleLabel(s) || readableStatus(st, dotMeta)}`);
      dot.setAttribute('role', 'status');
      dot.setAttribute('data-session-id', s.id);
      dot.tabIndex = 0;
      dot.dataset.sidebarFocus = `status:${s.id}`;
      const waitingLabel = document.createElement('span');
      waitingLabel.className = 'waiting-duration';
      waitingLabel.dataset.waitingSession = s.id;

      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = sessionDisplayName(s);
      label.ondblclick = (e) => {
        e.stopPropagation();
        promptRenameSession(s.id);
      };
      const copy = document.createElement('div');
      copy.className = 'session-copy';
      copy.appendChild(label);
      const secondary = document.createElement('span');
      secondary.className = 'session-secondary';
      // An untitled row already contains the agent label. Custom titles need it
      // as secondary context; a saved note is always useful for recognition.
      secondary.textContent = [lifecycleLabel(s), agent.label, s.note?.replace(/\s+/g, ' ')]
        .filter(Boolean).join(' · ');
      if (secondary.textContent) copy.appendChild(secondary);
      setFullContext(el, sessionContext(s));

      el.className = 'session'
        + (!portsView && !roomProjectId && s.id === activeId ? ' active' : '')
        + (s.pending ? ' pending' : '')
        + (!s.pending && isWaitingStatus(s.id) ? ' attention' : '');

      // Closing a session is a per-row affordance, revealed on hover, rather
      // than a button in the topbar that only ever acted on the active one.
      const closeBtn = document.createElement('button');
      closeBtn.className = 'session-close';
      closeBtn.dataset.sidebarFocus = `close:${s.id}`;
      closeBtn.title = 'Close session';
      closeBtn.setAttribute('aria-label', `Close session ${sessionDisplayName(s)}`);
      closeBtn.innerHTML = iconSvg('close', 'icon-sm');
      closeBtn.onclick = (ce) => {
        ce.stopPropagation();
        confirmKillSession(s.id);
      };

      const stateLabel = document.createElement('span');
      stateLabel.className = 'session-state';
      stateLabel.textContent = lifecycleLabel(s) || '';
      const diffLabel = document.createElement('span');
      diffLabel.className = 'session-diff';
      diffLabel.dataset.sessionId = s.id;
      fillSessionDiff(diffLabel, s.id);
      el.append(agentIcon(agent), copy, stateLabel, diffLabel, dot, waitingLabel, closeBtn);
      dot.hidden = !!s.pending;
      el.onclick = () => selectSession(s.id);
      el.onkeydown = (ke) => {
        if (ke.target !== el) return;
        if (handleReorderKey(ke, 'session', s.id, sessionIds)) return;
        if (ke.key === 'Enter' || ke.key === ' ') {
          ke.preventDefault();
          selectSession(s.id);
        } else if (ke.key === 'ContextMenu' || (ke.key === 'F10' && ke.shiftKey)) {
          ke.preventDefault();
          showContextMenuFor(el, s.id);
        }
      };

      // Right-click context menu (Finding 4.9)
      el.oncontextmenu = (ce) => {
        ce.preventDefault();
        showContextMenuFor(el, s.id, ce);
      };

      enableReorder(el, el, 'session', s.id, sessionGroup, sessionIds);
      sessionsContainer.appendChild(el);
    }

    wrap.appendChild(sessionsContainer);
    tree.appendChild(wrap);
  }
  $('.sidebar-scroll').scrollTop = treeScrollTop;

  if (focusKey) {
    const candidates = [...tree.querySelectorAll('[data-sidebar-focus]')];
    const target = candidates.find((el) => el.dataset.sidebarFocus === focusKey && el.getClientRects().length)
      || candidates.find((el) => el.dataset.sidebarFocus === `launch:${focusProject}` && el.getClientRects().length);
    target?.focus({ preventScroll: true });
  }

  const active = state.sessions.find((s) => s.id === activeId);
  const activeAgent = active ? (state.agents[active.agentId]?.label ?? active.agentId) : '';
  const activeDisplay = active
    ? sessionDisplayName(active)
    : 'No session selected';
  $('#current-title').textContent = activeDisplay;
  setFullContext($('#current-title'), active ? sessionContext(active) : activeDisplay);
  $('#topbar-rename').classList.toggle('hidden', !active);
  const activeProject = active ? state.projects.find((p) => p.id === active.projectId) : null;
  let subtitleText = 'Choose a project and start a terminal or agent';
  if (active) {
    const projName = activeProject?.name || 'Unassigned';
    if (active.worktreePath) {
      const wtName = active.worktreePath.split('/').pop();
      subtitleText = `${projName} · worktree: ${wtName}`;
    } else if (activeProject?.path) {
      subtitleText = `${projName} · ${activeProject.path}`;
    } else {
      subtitleText = projName;
    }
  }
  $('#current-subtitle').textContent = active
    ? `${activeProject?.name || 'Unassigned'} — ${activeAgent}${isRoomMember(active) ? ' · Team Room' : ''}` : subtitleText;
  setFullContext($('#current-subtitle'), active
    ? [...new Set([activeAgent, activeProject?.name || 'Unassigned', activeProject?.path,
      active.worktreePath, active.launchPath].filter(Boolean))].join('\n')
    : subtitleText);

  // Breadcrumb pill (F1)
  const breadcrumbPill = $('#breadcrumb-pill');
  if (active && breadcrumbPill) {
    breadcrumbPill.classList.remove('hidden');
    const note = active.note;
    if (note) {
      $('#breadcrumb-text').textContent = 'Edit Note';
      breadcrumbPill.classList.remove('empty-pill');
      setFullContext(breadcrumbPill, `Edit task note: ${note}`);
    } else {
      $('#breadcrumb-text').textContent = 'Add Note';
      breadcrumbPill.classList.add('empty-pill');
      setFullContext(breadcrumbPill, 'Add a task note to this session');
    }
  } else if (breadcrumbPill) {
    breadcrumbPill.classList.add('hidden');
    closeBreadcrumbEditor();
  }

  // Topbar handoff button (F5)
  const topbarHandoff = $('#topbar-handoff');
  if (topbarHandoff) {
    if (active) {
      topbarHandoff.classList.remove('hidden');
      topbarHandoff.onclick = () => openHandoffModal(active.id);
    } else {
      topbarHandoff.classList.add('hidden');
    }
  }

  const isParked = !!(active && (active.pending || parkedStarts.has(active.id)));
  for (const [id, { el, term }] of terms) {
    const visible = !portsView && !roomProjectId && !!active && !isParked && id === active.id;
    if (!visible && el.contains(document.activeElement)) term.blur();
    el.classList.toggle('active', visible);
  }
  const starting = !!active && parkedStarts.has(active.id);
  $('#session-opening').classList.toggle('hidden', !starting);
  $('#session-opening').textContent = starting
    ? (parkedStarts.get(active.id) ? 'Resuming conversation…' : 'Opening terminal…') : '';

  const noTmuxBanner = $('#no-tmux-banner');
  if (noTmuxBanner) noTmuxBanner.hidden = !state.noTmux;

  const emptyEl = $('#empty');
  if (!active) {
    emptyEl.classList.remove('hidden');
    const emptyTitle = emptyEl.querySelector('.empty-title');
    const emptyDesc = emptyEl.querySelector('.empty-desc');
    const emptyBtn = emptyEl.querySelector('#empty-add-project');
    const emptyTermBtn = emptyEl.querySelector('#empty-open-terminal');
    if (state.projects.length === 0 && state.sessions.length === 0) {
      if (emptyTitle) emptyTitle.textContent = 'CliHanger';
      if (emptyDesc) emptyDesc.textContent = 'Run your coding agents side by side, see which one is waiting for you, and keep track of the ports your sessions use.';
      if (emptyBtn) emptyBtn.hidden = false;
      if (emptyTermBtn) emptyTermBtn.hidden = false;
    } else if (state.sessions.length === 0) {
      if (emptyTitle) emptyTitle.textContent = 'Start your first session';
      if (emptyDesc) emptyDesc.textContent = 'Click + beside a project, or open a plain terminal in ~.';
      if (emptyBtn) emptyBtn.hidden = true;
      if (emptyTermBtn) emptyTermBtn.hidden = false;
    } else {
      if (emptyTitle) emptyTitle.textContent = 'Open a session';
      if (emptyDesc) emptyDesc.textContent = 'Select a session in the sidebar to continue.';
      if (emptyBtn) emptyBtn.hidden = true;
      if (emptyTermBtn) emptyTermBtn.hidden = true;
    }
  } else {
    emptyEl.classList.toggle('hidden', !!active);
  }
  refreshWorkspaceChrome();
  refreshAttention();
  reportViewing();
  renderStoppedSession(active);
  refreshSessionInspector();
}

async function offerResumeRetry(sessionId, resume, message) {
  if (resumePrompts.has(sessionId) || activeId !== sessionId) return;
  resumePrompts.add(sessionId);
  const { confirmed } = await showModal({
    title: resume ? 'Could not resume conversation' : 'Could not open terminal',
    message, confirmText: 'Retry', cancelText: 'Close',
  });
  resumePrompts.delete(sessionId);
  if (activeId !== sessionId) return;
  if (confirmed) showTerm(sessionId, resume);
  else { render(); $('#stopped-resume').focus(); }
}

function openStoppedSession(sessionId) {
  if (resumePrompts.has(sessionId) || openingTerms.has(sessionId)) return;
  const session = state.sessions.find((row) => row.id === sessionId);
  if (!session?.pending) return;
  showTerm(sessionId, startCapability(session).resume);
}

function selectSession(id, { focusTerminal = true } = {}) {
  portsView = false;
  roomProjectId = null;
  if (activeId !== id && resumePrompts.size && modalResolve) modalResolve(false);
  if (activeId !== id) {
    closeBreadcrumbEditor();
    closeTermSearch();
  }
  activeId = id;
  render();
  updateCopyModeBadge(id, terminalScrollStates.get(id));
  const session = state.sessions.find((s) => s.id === id);
  if (session && !session.pending) {
    showTerm(id, false, focusTerminal);
    refreshTerminalScrollState(id);
  } else if (session && focusTerminal) {
    $('#stopped-resume').focus();
  } else {
    $('#current-title').focus();
  }
}

function showProjectRoom(projectId) {
  if (!state.projects.some((project) => project.id === projectId)) return;
  closeBreadcrumbEditor();
  closeTermSearch();
  portsView = false;
  roomProjectId = lastRoomProjectId = projectId;
  render();
  teamRoom.focus();
}

function isRoomShortcut(event) {
  return event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'r';
}

function toggleRoomShortcut() {
  const session = state.sessions.find((row) => row.id === activeId);
  if (hasActiveTerminal() && session.projectId) {
    const showing = inspectorView === 'room' && !document.body.classList.contains('inspector-hidden');
    inspectorView = showing ? 'details' : 'room';
    setInspectorVisible(true);
    if (showing) terms.get(activeId)?.term.focus();
    else teamRoom.focus();
  } else if (roomProjectId) {
    const projectId = roomProjectId;
    if (session) selectSession(session.id);
    else {
      roomProjectId = null;
      render();
      [...$('#tree').querySelectorAll('.room-nav')]
        .find((row) => row.dataset.sidebarFocus === 'room:' + projectId)?.focus();
    }
  } else {
    const project = state.projects.find((row) => row.id === (session?.projectId || lastRoomProjectId)) || state.projects[0];
    if (project) showProjectRoom(project.id);
  }
}

function roomSession(projectId, sessionId) {
  return state.sessions.find((row) => row.id === sessionId && row.projectId === projectId);
}

function openRoomSession(projectId, sessionId, view = 'room') {
  const session = roomSession(projectId, sessionId);
  if (!session) {
    showToast('This session is no longer available in the project.');
    return null;
  }
  inspectorView = view;
  selectSession(sessionId, { focusTerminal: view === 'room' });
  setInspectorVisible(true);
  return session;
}

teamRoom.configure({
  agents: () => state.agents,
  diff: (id) => sessionDiffText(id),
  canResume: (projectId, id) => {
    const session = roomSession(projectId, id);
    return !!session && startCapability(session).resume;
  },
  openSession: openRoomSession,
  openChanges(projectId, id, scope, path) {
    if (openRoomSession(projectId, id, 'changes')) {
      gitChanges.showScope(scope);
      if (path) gitChanges.showFile(path);
      else $('#git-changes-refresh').focus();
    }
  },
  openFile(projectId, id, path) {
    const session = openRoomSession(projectId, id, 'files');
    if (!session) return;
    const project = state.projects.find((row) => row.id === projectId);
    const root = session.worktreePath || project.path;
    const workingDirectory = session.worktreePath || session.launchPath || project.path;
    const prefix = root.replace(/\/$/, '') + '/';
    if (workingDirectory !== root && !workingDirectory.startsWith(prefix)) {
      showToast('This file is outside the session’s Files root.');
      return;
    }
    projectFiles.showFile(workingDirectory === root ? path : workingDirectory.slice(prefix.length) + '/' + path);
  },
  needsApproval: (id) => isWaitingStatus(id) && statusMetadata[id]?.promptKind !== 'reply',
  independentSessions: (projectId) => state.sessions
    .filter((s) => s.projectId === projectId && !isRoomMember(s)
      && state.agents[s.agentId] && state.agents[s.agentId].kind !== 'shell')
    .map((s) => ({ id: s.id, agentLabel: state.agents[s.agentId].label, name: sessionDisplayName(s) })),
  addMember: (sessionId) => setRoomMember(sessionId, true),
  sessionMenu: showContextMenuFor,
  openPreset: (projectId, name) => openPresetModal(projectId, name, true),
  async startSession(projectId, agentId, branch) {
    const next = await window.hangar.createSession(projectId, agentId, branch, true);
    return next.lastActiveSessionId;
  },
  async worktreeBranch(agentLabel) {
    const { confirmed, value } = await showModal({
      title: `Create Git Worktree (${agentLabel})`,
      message: 'Enter a branch name for an isolated worktree.',
      inputPlaceholder: 'feature-branch', confirmText: 'Create Worktree',
    });
    return confirmed ? value : null;
  },
  async confirmClear(projectName) {
    const { confirmed } = await showModal({
      title: 'Clear Team Room?',
      message: `Delete the Room transcript and pending deliveries for “${projectName}”?`,
      confirmText: 'Clear Room', isDanger: true,
    });
    return confirmed;
  },
});

/* ---------- Ports Panel (Finding 2.4, 4.11) ---------- */

async function refreshPorts() {
  const request = ++portsRequest;
  try {
    const rows = await window.hangar.listPorts();
    if (request !== portsRequest) return;
    portRows = rows.sort((a, b) => a.port - b.port || a.pid - b.pid);
    portsError = null;
    portsCheckedAt = Date.now();
  } catch (err) {
    if (request !== portsRequest) return;
    portsError = err.message;
    // Retain the last successful observation; an unavailable scan is not zero.
  }
  renderPorts();
  refreshWorkspaceChrome();
  refreshSessionInspector();
}

function portKey(row) { return `${row.pid}:${row.port}`; }

function showPorts() {
  closeBreadcrumbEditor();
  closeTermSearch();
  portsView = true;
  roomProjectId = null;
  render();
  renderPorts();
  $('#sidebar-ports').focus();
}

function renderPorts() {
  const body = $('#ports-body');
  const focusedRow = body.contains(document.activeElement) ? document.activeElement.closest('.port-row') : null;
  const focusedKey = focusedRow?.dataset.portKey;
  const focusedStop = document.activeElement.matches('.port-stop');
  const scrollTop = body.scrollTop;
  body.replaceChildren();
  const query = $('#ports-filter').value.trim().toLowerCase();
  const rows = portRows.filter((r) => {
    const session = state.sessions.find((s) => s.id === r.sessionId);
    return [r.port, r.pid, r.command, r.address, r.projectName, session && sessionDisplayName(session)]
      .filter((value) => value != null).join(' ').toLowerCase().includes(query);
  });
  if (!portRows.some((r) => portKey(r) === selectedPortKey)) selectedPortKey = null;
  const groups = new Map();
  for (const row of rows) {
    const group = portsGrouped ? (row.sessionId || 'unattributed') : 'all';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(row);
  }
  // The session you came from leads; unattributed listeners stay last.
  const groupRank = (id) => id === activeId ? 0 : id === 'unattributed' ? 2 : 1;
  for (const [id, entries] of [...groups].sort(([a], [b]) => groupRank(a) - groupRank(b))) {
    if (portsGrouped) {
      const heading = document.createElement('div');
      heading.className = 'port-group-heading' + (id === activeId ? ' current' : '');
      const session = state.sessions.find((s) => s.id === id);
      if (session) heading.append(agentIcon(state.agents[session.agentId] || {}));
      const name = document.createElement('span');
      name.textContent = session ? sessionDisplayName(session) : 'Unknown ownership';
      const project = document.createElement('small');
      project.textContent = session ? (entries[0].projectName || 'Unassigned') : 'Could not attribute to a session';
      heading.append(name, project);
      if (id === activeId) { const tag = document.createElement('span'); tag.className = 'port-current-tag'; tag.textContent = 'Current session'; heading.append(tag); }
      body.append(heading);
    }
    for (const r of entries) {
      const row = document.createElement('div');
      row.className = 'port-row' + (portKey(r) === selectedPortKey ? ' selected' : '') + (activeId && r.sessionId === activeId ? ' current-session' : '');
      row.tabIndex = 0;
      row.setAttribute('role', 'listitem');
      row.dataset.portKey = portKey(r);
      row.setAttribute('aria-label', `Port ${r.port}, ${r.command}, process ${r.pid}, ${r.address}${activeId && r.sessionId === activeId ? ', current session' : ''}`);
      for (const [value, cls] of [[r.port, 'num'], [r.command, 'cmd'], [r.pid, 'pid'], [r.address, 'address']]) {
        const span = document.createElement('span');
        span.className = cls;
        span.textContent = value;
        if (cls === 'cmd' || cls === 'address') span.title = String(value);
        row.append(span);
      }
      // Every listener can be stopped from its row, so stopping never depends
      // on the inspector being open or on the port being attributed.
      const stop = document.createElement('button');
      stop.className = 'port-stop';
      stop.disabled = !!portsError;
      stop.setAttribute('aria-label', `Stop ${r.command}, process ${r.pid}, port ${r.port}`);
      stop.innerHTML = iconSvg('stop', 'icon-sm');
      stop.onclick = (event) => { event.stopPropagation(); stopPortProcess(r); };
      row.append(stop);
      row.onclick = () => { selectedPortKey = portKey(r); renderPorts(); refreshSessionInspector(); };
      row.onkeydown = (event) => {
        if (event.target !== row) return;
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); row.click(); }
        if ((event.key === 'Backspace' || event.key === 'Delete') && !portsError) { event.preventDefault(); stopPortProcess(r); }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const items = [...body.querySelectorAll('.port-row')];
          items[items.indexOf(row) + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
        }
      };
      body.append(row);
    }
  }
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.id = 'ports-empty';
    empty.textContent = portsError ? 'Listening ports are unavailable. Check again to retry.'
      : query ? 'No ports match your search.' : 'No local TCP listeners found.';
    body.append(empty);
  }
  body.scrollTop = scrollTop;
  if (focusedKey) {
    const row = [...body.querySelectorAll('.port-row')].find((r) => r.dataset.portKey === focusedKey);
    const stop = focusedStop && row?.querySelector('.port-stop:not(:disabled)');
    (stop || row)?.focus({ preventScroll: true });
  }
  const scanMessage = $('#ports-scan-message');
  scanMessage.hidden = !portsError;
  scanMessage.textContent = portsError ? `Could not inspect ports: ${portsError}.${portsCheckedAt ? ' Showing the last successful scan; it may be out of date.' : ' Listening ports could not be determined.'}` : '';
  $('#ports-footer').textContent = portsError ? 'Scan unavailable · Check again to retry'
    : `${rows.length} of ${portRows.length} listening ports · Ownership follows the session’s process chain`;
  $('#ports-group-session').setAttribute('aria-pressed', String(portsGrouped));
  $('#ports-group-all').setAttribute('aria-pressed', String(!portsGrouped));
}

/** What stopping a listener's process actually does: the whole process, not the one port. */
function stopPortMessage(row) {
  const others = [...new Set(portRows.filter((r) => r.pid === row.pid && r.port !== row.port).map((r) => r.port))];
  const owner = state.sessions.find((s) => s.id === row.sessionId);
  return [
    `This stops the whole process (PID ${row.pid}), not just port ${row.port}.`
      + (others.length ? ` It also closes port${others.length === 1 ? '' : 's'} ${others.join(', ')}.` : ''),
    'CliHanger asks it to quit, and force-stops it if it is still running after 2 seconds. Unsaved work in that process is lost.',
    owner ? `The session “${sessionDisplayName(owner)}” stays open; only this process stops.`
      : 'This process is not connected to a CliHanger session. Make sure you recognize it before stopping it.',
  ].join('\n\n');
}

async function stopPortProcess(row) {
  const { confirmed } = await showModal({
    title: `Stop ${row.command} on port ${row.port}?`,
    message: stopPortMessage(row),
    confirmText: 'Stop Process', isDanger: true,
  });
  if (!confirmed) return;
  try {
    const result = await window.hangar.killPort(row.pid);
    if (!result.ok) showError(result.message);
    await refreshPorts();
  } catch (err) { showError(err.message); }
}

$('#ports-refresh').onclick = refreshPorts;
$('#sidebar-ports').onclick = showPorts;
$('#ports-filter').oninput = renderPorts;
$('#ports-group-session').onclick = () => { portsGrouped = true; renderPorts(); };
$('#ports-group-all').onclick = () => { portsGrouped = false; renderPorts(); };
$('#inspector-all-ports').onclick = showPorts;

/* ---------- Session Lifecycle & Termination ---------- */

const closingProjects = new Set();
const closingSessions = new Set();

async function confirmCloseProjectSessions(projectId) {
  if (modalResolve || closingProjects.has(projectId)) return;
  const project = state.projects.find((p) => p.id === projectId);
  const sessions = state.sessions.filter((s) => s.projectId === projectId);
  if (!project || !sessions.length) return;
  const roomCount = sessions.filter(isRoomMember).length;
  closingProjects.add(projectId);
  try {
    const { confirmed } = await showModal({
      title: 'Close All Sessions',
      message: `Close all ${sessions.length} session${sessions.length === 1 ? '' : 's'} in "${project.name}"${roomCount ? `, including ${roomCount} in its Team Room` : ''}? Running processes will stop and stopped sessions will be removed. Unsaved work may be lost. The project will stay in the sidebar.`,
      confirmText: 'Close All Sessions',
      isDanger: true,
    });
    if (!confirmed) return;
    render();
    const failures = [];
    // Use the confirmed snapshot, serially: each kill reconciles and saves state.
    // Sessions added later or moved to another project are left alone.
    for (const session of sessions) {
      if (!state.sessions.some((s) => s.id === session.id && s.projectId === projectId)) continue;
      try { await terminateSession(session.id); }
      catch (err) { failures.push(`${sessionDisplayName(session)}: ${err.message}`); }
    }
    if (failures.length) showError(`Could not close ${failures.length} session${failures.length === 1 ? '' : 's'}: ${failures.join('; ')}`);
  } finally {
    closingProjects.delete(projectId);
    render();
    const projectRow = [...$('#tree').querySelectorAll('.project')]
      .find((el) => el.dataset.projectId === projectId);
    const closeButton = projectRow?.querySelector('.project-close-btn:not(:disabled)');
    (closeButton || projectRow?.querySelector('.project-toggle'))?.focus();
  }
}

async function terminateSession(dyingId) {
  const dying = state.sessions.find((s) => s.id === dyingId);
  const returnRoomId = dying && isRoomMember(dying) ? dying.projectId : null;
  closingSessions.add(dyingId);
  terms.get(dyingId)?.stopSelectionGesture();
  try {
    try {
      await window.hangar.termClose(dyingId);
    } catch {}
    terms.get(dyingId)?.term.dispose();
    terms.get(dyingId)?.el.remove();
    terms.delete(dyingId);
    wheelRemainders.delete(dyingId);
    terminalScrollStates.delete(dyingId);
    pendingScrollStateChecks.delete(dyingId);
    clearTimeout(scrollStateRefreshTimers.get(dyingId));
    scrollStateRefreshTimers.delete(dyingId);
    hoveredTerminalLinks.delete(dyingId);

    state = await window.hangar.killSession(dyingId);
    if (state.lastWarning) {
      showError(state.lastWarning);
    }

    // Closing a session selects nothing. Promoting a neighbour attaches a
    // terminal the user did not ask for, and on a row they may not even have been
    // looking at — closing a background session used to yank the view sideways.
    // Only the session that was on screen loses its selection.
    // A Room agent's terminal was opened from its Room, so that is where it returns.
    if (activeId === dyingId) {
      activeId = null;
      if (returnRoomId && !portsView) roomProjectId = returnRoomId;
    }

    render();
  } finally {
    closingSessions.delete(dyingId);
  }
}

/** Confirm, then kill. The one path to killing a session from the sidebar. */
async function confirmKillSession(sessionId) {
  const session = state.sessions.find((s) => s.id === sessionId);
  const name = session ? sessionDisplayName(session) : 'session';
  const sidebarReturnKey = document.activeElement?.dataset.sidebarFocus;
  const restoreCloseFocus = () => {
    const target = [...$('#tree').querySelectorAll('[data-sidebar-focus]')]
      .find((el) => el.dataset.sidebarFocus === sidebarReturnKey);
    if (target?.getClientRects().length) target.focus();
  };

  const { confirmed } = await showModal({
    title: 'Close Session',
    message: `Close "${name}"? Any background processes and uncommitted work in isolated worktrees may be lost.`,
    confirmText: 'Close Session',
    isDanger: true,
  });
  if (!confirmed) { restoreCloseFocus(); return; }

  try {
    await terminateSession(sessionId);
  } catch (err) {
    showError(err.message);
    restoreCloseFocus();
  }
}

/* ---------- Keyboard & Shortcuts ---------- */

function orderedSessions() {
  const out = [];
  for (const p of state.projects) {
    out.push(...state.sessions.filter((s) => s.projectId === p.id));
  }
  out.push(...state.sessions.filter((s) => !s.projectId));
  return out;
}

window.addEventListener('keydown', (e) => {
  if ($('#settings-dialog').open || modalResolve || !$('#breadcrumb-editor').classList.contains('hidden')) return;

  if (isRoomShortcut(e)) {
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!e.repeat && !$('#room-mcp-dialog').open && !$('#help-dialog').open) toggleRoomShortcut();
    return;
  }

  // ⌘1..9 — jump to Nth session
  if (e.metaKey && !e.shiftKey && /^[1-9]$/.test(e.key)) {
    const target = orderedSessions().filter((s) => !isRoomMember(s))[Number(e.key) - 1];
    if (target) { e.preventDefault(); selectSession(target.id); }
    return;
  }

  // ⌘+ / ⌘= — zoom in (font size)
  if (e.metaKey && (e.key === '+' || e.key === '=')) {
    e.preventDefault();
    setFontSize(currentFontSize + 1);
    return;
  }

  // ⌘- — zoom out (font size)
  if (e.metaKey && !e.shiftKey && e.key === '-') {
    e.preventDefault();
    setFontSize(currentFontSize - 1);
    return;
  }

  // ⌘0 — actual size (font size default)
  if (e.metaKey && !e.shiftKey && e.key === '0') {
    e.preventDefault();
    setFontSize(DEFAULT_FONT_SIZE);
    return;
  }

  // ⌘F — find in terminal
  if (e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
    if (e.target.closest?.('#inspector-room')) return;
    e.preventDefault();
    openTermSearch();
    return;
  }

  // ⌘K — clear active terminal scrollback & screen (macOS Terminal parity)
  if (e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
    if (e.target.closest?.('#inspector-room')) return;
    if (hasActiveTerminal()) {
      e.preventDefault();
      clearActiveTerminal();
      return;
    }
  }

  // ⌘P — quick switcher (toggle open/close)
  if (e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'p') {
    e.preventDefault();
    if (!$('#switcher').hidden) closeSwitcher();
    else openSwitcher();
    return;
  }

  // ⌘B — show/hide the sidebar
  if (e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'b') {
    e.preventDefault();
    toggleSidebar();
    return;
  }

  // ⌘T — new plain terminal in home directory (~) without a project
  if (e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey && e.key.toLowerCase() === 't') {
    e.preventDefault();
    createHomeTerminalSession();
    return;
  }

  // ⌘⇧N — new session in the current project with its default agent
  if (e.metaKey && e.shiftKey && e.key.toLowerCase() === 'n') {
    e.preventDefault();
    createNewDefaultSession();
    return;
  }

  // ⌘⇧D — show or hide Changes in the inspector
  if (e.metaKey && e.shiftKey && e.key.toLowerCase() === 'd') {
    e.preventDefault();
    e.stopImmediatePropagation();
    const open = inspectorView === 'changes' && !document.body.classList.contains('inspector-hidden')
      && !$('#git-changes').hidden;
    if (open) {
      inspectorView = 'details';
      refreshSessionInspector();
    } else showChangesView();
    return;
  }

  // ⌘⇧J — jump to next waiting session (F2)
  if (e.metaKey && e.shiftKey && e.key.toLowerCase() === 'j') {
    e.preventDefault();
    e.stopImmediatePropagation();
    jumpToNextWaitingSession();
    return;
  }

  // Fallback ⌘K when no terminal is active
  if (e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (!$('#switcher').hidden) closeSwitcher();
    else openSwitcher();
    return;
  }
}, { capture: true });

function jumpToNextWaitingSession() {
  const waitingSessions = waitingSessionsInOrder();
  if (waitingSessions.length === 0) { showToast('No sessions waiting for attention'); return; }

  // Find next session after activeId
  const currentIndex = waitingSessions.findIndex((s) => s.id === activeId);
  const nextSession = (currentIndex >= 0 && currentIndex < waitingSessions.length - 1)
    ? waitingSessions[currentIndex + 1]
    : waitingSessions[0];

  selectSession(nextSession.id);
  const durSec = Math.max(0, Math.floor((Date.now() - (statusMetadata[nextSession.id]?.waitingSince || Date.now())) / 1000));
  showToast(`Jumped to ${sessionDisplayName(nextSession)} (waiting ${formatDuration(durSec)})`);
}

function findShellAgentId() {
  const entry = Object.entries(state.agents || {}).find(([, agent]) => agent?.kind === 'shell');
  return entry ? entry[0] : null;
}

async function createHomeTerminalSession() {
  const shellAgentId = findShellAgentId();
  if (!shellAgentId) {
    showError('No shell terminal launcher is configured.');
    return;
  }
  try {
    state = await window.hangar.createSession(null, shellAgentId);
    selectSession(state.lastActiveSessionId);
  } catch (err) {
    showError(err.message);
  }
}

async function createNewDefaultSession() {
  const active = state.sessions.find((s) => s.id === activeId);
  const project = state.projects.find((p) => p.id === (roomProjectId || active?.projectId))
               ?? state.projects[0];
  if (!project) {
    await createHomeTerminalSession();
    return;
  }
  const defaultAgent = project.defaultAgent || Object.keys(state.agents)[0] || 'default';
  try {
    state = await window.hangar.createSession(project.id, defaultAgent, undefined, !!roomProjectId);
    selectSession(state.lastActiveSessionId);
  } catch (err) {
    showError(err.message);
  }
}

window.addEventListener('hangar:new-terminal', () => createHomeTerminalSession());
window.addEventListener('hangar:new-session', () => createNewDefaultSession());
window.addEventListener('hangar:quick-switcher', () => {
  if (!$('#switcher').hidden) closeSwitcher();
  else openSwitcher();
});
window.addEventListener('hangar:next-waiting', () => jumpToNextWaitingSession());
window.addEventListener('hangar:zoom-in', () => setFontSize(currentFontSize + 1));
window.addEventListener('hangar:zoom-out', () => setFontSize(currentFontSize - 1));
window.addEventListener('hangar:zoom-reset', () => setFontSize(DEFAULT_FONT_SIZE));
window.addEventListener('hangar:clear-terminal', () => clearActiveTerminal());
window.addEventListener('hangar:find-terminal', () => openTermSearch());
window.addEventListener('hangar:set-option-meta', (e) => setMacOptionIsMeta(Boolean(e.detail)));


/* ---------- Quick Switcher (Finding 2.6, 4.13, F2) ---------- */

let swItems = [];
let swIndex = 0;
let currentSearchToken = 0;
let searchDebounce = null;
let switcherFromSidebar = false;

function openSwitcher() {
  switcherFromSidebar = document.activeElement === $('#sidebar-search');
  $('#switcher').hidden = false;
  const input = $('#switcher-input');
  input.value = '';
  input.focus();
  updateSwitcher('');
}

function closeSwitcher() {
  clearTimeout(searchDebounce);
  currentSearchToken++;
  hideIdentityDetail();
  $('#switcher').hidden = true;
  if (switcherFromSidebar && !document.body.classList.contains('sidebar-collapsed')) {
    $('#sidebar-search').focus();
  } else if (hasActiveTerminal()) {
    terms.get(activeId).term.focus();
  } else {
    document.body.focus();
  }
}

function updateSwitcher(query, debounceScrollback = false) {
  clearTimeout(searchDebounce);
  const q = query.toLowerCase().trim();
  const token = ++currentSearchToken;

  swItems = orderedSessions().map((s) => {
    const project = state.projects.find((p) => p.id === s.projectId);
    const agent = state.agents[s.agentId] || { label: s.agentId, color: '#7b7b7c' };
    const meta = statusMetadata[s.id] || {};
    return {
      id: s.id,
      title: sessionDisplayName(s),
      fullContext: sessionContext(s),
      note: s.note || null,
      sub: (project?.name ?? 'unassigned') + (isRoomMember(s) ? ' · Team Room' : ''),
      snippet: null,
      color: agent.color,
      status: s.pending ? 'exited' : (statuses[s.id] || 'unknown'),
      lifecycle: lifecycleLabel(s),
      waitingSince: meta.waitingSince || null,
      snoozed: !!meta.snoozed,
      stale: !s.pending && !!meta.stale,
      waiting: !s.pending && isWaitingStatus(s.id),
      haystack: [sessionDisplayName(s), s.note, agent.label, project?.name,
        project?.path, s.launchPath, s.worktreePath, s.tmuxName].filter(Boolean).join(' ').toLowerCase(),
    };
  });

  if (q) swItems = swItems.filter((i) => i.haystack.includes(q));

  // Attention queue sorting (F2):
  // 1. Active waiting sessions (needs_input, not snoozed, not a seen reply), oldest waitingSince first
  // 2. Snoozed waiting sessions (needs_input && snoozed), oldest waitingSince first
  // 3. All other sessions in default order
  swItems.sort((a, b) => {
    const aWait = !!a.waiting;
    const bWait = !!b.waiting;
    if (aWait && bWait) {
      return (a.waitingSince || 0) - (b.waitingSince || 0);
    }
    if (aWait !== bWait) return bWait - aWait;

    const aSnooze = a.status === 'needs_input' && a.snoozed;
    const bSnooze = b.status === 'needs_input' && b.snoozed;
    if (aSnooze && bSnooze) {
      return (a.waitingSince || 0) - (b.waitingSince || 0);
    }
    if (aSnooze !== bSnooze) return bSnooze - aSnooze;

    return 0;
  });

  swIndex = 0;
  renderSwitcher();

  if (q.length >= 2) {
    const search = () => window.hangar.searchScrollback(q).then((searchResults) => {
      if (token !== currentSearchToken || $('#switcher').hidden) return;
      // Show snippet matches even for sessions whose name already matched (Finding 4.13)
      for (const res of searchResults) {
        if (!res.matches || res.matches.length === 0) continue;
        const existing = swItems.find((i) => i.id === res.sessionId);
        if (existing) {
          existing.snippet = res.matches[res.matches.length - 1].line;
        } else {
          const agent = state.agents[res.agentId] || { label: res.agentId, color: '#7b7b7c' };
          const meta = statusMetadata[res.sessionId] || {};
          swItems.push({
            id: res.sessionId,
            title: sessionDisplayName(state.sessions.find((s) => s.id === res.sessionId)
              || { id: res.sessionId, title: res.title, agentId: res.agentId }),
            fullContext: [res.title, agent.label, res.projectName].filter(Boolean).join('\n'),
            note: null,
            sub: res.projectName,
            snippet: res.matches[res.matches.length - 1].line,
            color: agent.color,
            status: statuses[res.sessionId] || 'unknown',
            waitingSince: meta.waitingSince || null,
            snoozed: !!meta.snoozed,
            stale: !!meta.stale,
            waiting: isWaitingStatus(res.sessionId),
          });
        }
      }
      renderSwitcher();
    }).catch(() => {});
    // Filter saved session details immediately; only terminal capture waits
    // for a pause in typing. Enter must target the query currently displayed.
    if (debounceScrollback) searchDebounce = setTimeout(search, 150);
    else search();
  }
}

function renderSwitcher() {
  const box = $('#switcher-results');
  box.innerHTML = '';
  const detailButton = $('#switcher-context');
  const selectedItem = swItems[swIndex];
  detailButton.disabled = !selectedItem;
  setFullContext(detailButton, selectedItem?.fullContext || selectedItem?.title || 'No selected session');

  if (swItems.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sw-empty';
    empty.textContent = 'No matching sessions or projects';
    box.appendChild(empty);
    return;
  }

  swItems.forEach((item, i) => {
    const el = document.createElement('div');
    el.className = 'sw-item' + (i === swIndex ? ' sel' : '') + (item.snoozed ? ' snoozed' : '');
    el.setAttribute('role', 'option');
    setFullContext(el, item.fullContext || item.title);

    const dot = document.createElement('span');
    dot.className = statusDotClass(item.status, item);

    const title = document.createElement('span');
    title.className = 'sw-title';
    title.textContent = item.title;

    el.append(dot, title);
    if (item.lifecycle) {
      const life = document.createElement('span');
      life.className = 'sw-sub';
      life.textContent = item.lifecycle;
      el.append(life);
      dot.setAttribute('aria-label', item.lifecycle);
    }

    if (item.waiting || (item.status === 'needs_input' && item.snoozed)) {
      const waitSpan = document.createElement('span');
      waitSpan.className = 'sw-waiting' + (item.snoozed ? ' snoozed' : '');
      if (item.waitingSince) {
        const sec = Math.max(0, Math.floor((Date.now() - item.waitingSince) / 1000));
        waitSpan.textContent = item.snoozed ? `snoozed (${formatDuration(sec)})` : `waiting ${formatDuration(sec)}`;
      } else {
        waitSpan.textContent = item.snoozed ? 'snoozed' : 'waiting';
      }
      el.append(waitSpan);
    }

    if (item.snippet) {
      const snip = document.createElement('span');
      snip.className = 'sw-snippet';
      snip.textContent = item.snippet;
      el.append(snip);
    } else if (item.note) {
      const snip = document.createElement('span');
      snip.className = 'sw-snippet';
      const pencilIcon = document.createElement('span');
      pencilIcon.innerHTML = iconSvg('pencil', 'icon-sm');
      const noteTxt = document.createTextNode(' ' + item.note);
      snip.append(pencilIcon, noteTxt);
      el.append(snip);
    }

    const sub = document.createElement('span');
    sub.className = 'sw-sub';
    sub.textContent = item.sub;
    el.append(sub);

    el.onclick = () => { closeSwitcher(); selectSession(item.id); };
    box.appendChild(el);

    if (i === swIndex) {
      requestAnimationFrame(() => el.scrollIntoView({ block: 'nearest' }));
    }
  });
}

$('#switcher-input').addEventListener('input', (e) => {
  updateSwitcher(e.target.value, true);
});

$('#switcher-input').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    swIndex = Math.max(0, Math.min(swIndex + 1, swItems.length - 1));
    renderSwitcher();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    swIndex = Math.max(swIndex - 1, 0);
    renderSwitcher();
  } else if (e.key === 'Enter') {
    const item = swItems[swIndex];
    if (item) { closeSwitcher(); selectSession(item.id); }
  }
});

$('#switcher-context').addEventListener('click', (e) => showIdentityDetail(e.currentTarget));
$('#switcher').addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const details = $('#switcher-context');
    (document.activeElement === $('#switcher-input') && !details.disabled
      ? details : $('#switcher-input')).focus();
  }
});

/* ---------- Preset Preview & Launch Modal (F3) ---------- */

let presetModalOpener = null;

async function openPresetModal(projectId, presetName, inRoom = false) {
  const modal = $('#preset-modal');
  if (!modal) return;

  const project = state.projects.find((p) => p.id === projectId);
  if (!project) return;

  $('#preset-modal-title').textContent = `Preset: ${presetName}`;
  $('#preset-modal-subtitle').textContent = `Loading configuration for ${project.name}…`;
  $('#preset-modal-source').textContent = '';
  $('#preset-modal-errors').classList.add('hidden');
  $('#preset-modal-entries').innerHTML = '<div style="padding: 20px; text-align: center; color: var(--muted); font-size: 12px;">Validating preset entries…</div>';
  $('#preset-modal-retry').classList.add('hidden');
  const launchBtn = $('#preset-modal-launch');
  launchBtn.disabled = true;
  launchBtn.textContent = 'Launch Preset';

  if (modal.hidden) presetModalOpener = document.activeElement;
  modal.hidden = false;
  $('#preset-modal-cancel').focus();
  const pendingModal = { projectId, presetName, isLaunching: false };
  activePresetModal = pendingModal;

  try {
    const preview = await window.hangar.previewPreset(projectId, presetName);
    if (activePresetModal !== pendingModal) return;
    activePresetModal = { projectId, presetName, inRoom, preview, isLaunching: false, results: null };
    renderPresetModal();
  } catch (err) {
    $('#preset-modal-subtitle').textContent = 'Error previewing preset';
    const errEl = $('#preset-modal-errors');
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
    $('#preset-modal-entries').innerHTML = '';
  }
}

function renderPresetModal() {
  if (!activePresetModal) return;
  const { projectId, presetName, preview, isLaunching, results } = activePresetModal;
  const project = state.projects.find((p) => p.id === projectId);

  $('#preset-modal-title').textContent = `Preset: ${presetName}`;
  $('#preset-modal-subtitle').textContent = `${preview.entries.length} session${preview.entries.length === 1 ? '' : 's'} in ${project?.name || 'project'}`;
  $('#preset-modal-source').textContent = preview.source ? (preview.source.includes('.hangar.json') ? '.hangar.json' : 'presets.json') : '';

  const errorsBanner = $('#preset-modal-errors');
  if (preview.errors && preview.errors.length > 0) {
    errorsBanner.innerHTML = '';
    preview.errors.forEach((e) => {
      const row = document.createElement('div');
      row.textContent = `• ${e}`;
      errorsBanner.appendChild(row);
    });
    errorsBanner.classList.remove('hidden');
  } else {
    errorsBanner.classList.add('hidden');
  }

  const entriesContainer = $('#preset-modal-entries');
  entriesContainer.innerHTML = '';

  preview.entries.forEach((entry) => {
    const card = document.createElement('div');
    card.className = 'preset-entry-card' + (entry.valid ? '' : ' has-error');

    // Check if result exists
    const launchSuccess = results?.successful?.find((s) => s.index === entry.index);
    const launchFail = results?.failed?.find((f) => f.index === entry.index);
    if (launchSuccess) card.classList.add('launched');
    if (launchFail) card.classList.add('has-error');

    const icon = document.createElement('div');
    icon.className = 'preset-entry-icon';
    icon.style.setProperty('--entry-color', entry.agentColor);
    icon.innerHTML = entry.agentKind === 'shell' ? iconSvg('terminal') : '<span class="launcher-dot"></span>';

    const info = document.createElement('div');
    info.className = 'preset-entry-info';

    const titleRow = document.createElement('div');
    titleRow.className = 'preset-entry-title-row';
    const name = document.createElement('span');
    name.className = 'preset-entry-name';
    name.textContent = entry.title;
    const agentBadge = document.createElement('span');
    agentBadge.className = 'preset-entry-agent';
    agentBadge.textContent = `(${entry.agentLabel})`;
    titleRow.append(name, agentBadge);

    const meta = document.createElement('div');
    meta.className = 'preset-entry-meta';
    const pathSpan = document.createElement('span');
    pathSpan.className = 'preset-entry-path' + (entry.pathExists ? '' : ' missing');
    const folderIcon = document.createElement('span');
    folderIcon.innerHTML = iconSvg('folder', 'icon-sm');
    const pathText = document.createTextNode(' ' + (entry.resolvedPath || entry.relativePath));
    pathSpan.append(folderIcon, pathText);
    if (!entry.pathExists) {
      pathSpan.title = `Missing directory: ${entry.resolvedPath}`;
    }
    meta.appendChild(pathSpan);

    if (entry.command) {
      const cmdSpan = document.createElement('span');
      cmdSpan.className = 'preset-entry-cmd';
      cmdSpan.textContent = `$ ${entry.command}`;
      meta.appendChild(cmdSpan);
    }

    if (entry.note) {
      const noteSpan = document.createElement('span');
      noteSpan.className = 'preset-entry-note';
      noteSpan.style.color = 'var(--text-soft)';
      const pencilIcon = document.createElement('span');
      pencilIcon.innerHTML = iconSvg('pencil', 'icon-sm');
      const noteText = document.createTextNode(' ' + entry.note);
      noteSpan.append(pencilIcon, noteText);
      meta.appendChild(noteSpan);
    }

    if (launchFail) {
      const errSpan = document.createElement('div');
      errSpan.style.color = 'var(--danger)';
      errSpan.style.fontSize = '11px';
      errSpan.style.marginTop = '4px';
      errSpan.textContent = `Failed: ${launchFail.error}`;
      info.append(titleRow, meta, errSpan);
    } else {
      info.append(titleRow, meta);
    }

    const statusEl = document.createElement('div');
    statusEl.className = 'preset-entry-status';
    if (launchSuccess) {
      statusEl.innerHTML = iconSvg('check');
      statusEl.title = 'Launched';
      statusEl.style.color = 'var(--success)';
    } else if (launchFail) {
      statusEl.innerHTML = iconSvg('warning');
      statusEl.title = launchFail.error;
      statusEl.style.color = 'var(--danger)';
    } else if (!entry.valid) {
      statusEl.innerHTML = iconSvg('close');
      statusEl.title = entry.errors.join('; ');
      statusEl.style.color = 'var(--danger)';
    } else {
      statusEl.innerHTML = '<span class="status-dot status-idle"></span>';
      statusEl.title = 'Ready';
    }

    card.append(icon, info, statusEl);
    entriesContainer.appendChild(card);
  });

  const launchBtn = $('#preset-modal-launch');
  const retryBtn = $('#preset-modal-retry');

  if (isLaunching) {
    launchBtn.disabled = true;
    launchBtn.textContent = 'Launching…';
    retryBtn.classList.add('hidden');
  } else if (results && results.failed.length > 0) {
    launchBtn.disabled = true;
    launchBtn.textContent = 'Launch Preset';
    retryBtn.classList.remove('hidden');
    retryBtn.textContent = `Retry Failed (${results.failed.length})`;
  } else if (!preview.valid) {
    launchBtn.disabled = true;
    launchBtn.textContent = 'Cannot Launch (Errors)';
    retryBtn.classList.add('hidden');
  } else {
    launchBtn.disabled = false;
    launchBtn.textContent = `Launch Preset (${preview.entries.length})`;
    retryBtn.classList.add('hidden');
  }

  // A button that turns disabled drops focus to the page; keep it in the
  // dialog on the action that can run next.
  const modal = $('#preset-modal');
  const focused = document.activeElement;
  if (!modal.contains(focused) || focused === $('#preset-modal-cancel')) {
    const next = [launchBtn, retryBtn].find((btn) => !btn.disabled && btn.getClientRects().length);
    (next || $('#preset-modal-cancel')).focus();
  }
}

async function doLaunchPreset(selectedIndices = null) {
  if (!activePresetModal || activePresetModal.isLaunching) return;
  activePresetModal.isLaunching = true;
  renderPresetModal();

  try {
    const res = await window.hangar.launchPreset(
      activePresetModal.projectId,
      activePresetModal.presetName,
      selectedIndices,
      activePresetModal.inRoom
    );
    activePresetModal.isLaunching = false;

    // Merge results if this was a retry
    if (activePresetModal.results) {
      const prevSuccess = activePresetModal.results.successful || [];
      const newSuccess = res.successful || [];
      activePresetModal.results = {
        successful: [...prevSuccess, ...newSuccess],
        failed: res.failed || [],
        state: res.state,
      };
    } else {
      activePresetModal.results = res;
    }

    if (res.state) {
      state = res.state;
      if (activePresetModal.inRoom) showProjectRoom(activePresetModal.projectId);
      else selectSession(state.lastActiveSessionId);
    }

    if (activePresetModal.results.failed.length === 0) {
      showToast(`Launched preset "${activePresetModal.presetName}" (${activePresetModal.results.successful.length} sessions)`);
      closePresetModal();
    } else {
      showToast(`Preset launched with ${activePresetModal.results.failed.length} error(s)`);
      renderPresetModal();
    }
  } catch (err) {
    activePresetModal.isLaunching = false;
    showError(err.message);
    renderPresetModal();
  }
}

function closePresetModal() {
  if (activePresetModal?.isLaunching) return;
  const modal = $('#preset-modal');
  if (modal) modal.hidden = true;
  activePresetModal = null;
  restoreFocusFrom(modal, presetModalOpener);
  presetModalOpener = null;
}

$('#preset-modal').addEventListener('keydown', (e) => {
  if (e.key === 'Tab') cycleFocus(e, $('#preset-modal'));
});

$('#preset-modal-cancel')?.addEventListener('click', closePresetModal);
$('#preset-modal-launch')?.addEventListener('click', () => doLaunchPreset());
$('#preset-modal-retry')?.addEventListener('click', () => {
  if (activePresetModal?.results?.failed) {
    const retryIndices = activePresetModal.results.failed.map((f) => f.index);
    doLaunchPreset(retryIndices);
  }
});

/* ---------- Session Handoff Modal (F5) ---------- */

let activeHandoffSessionId = null;
let currentHandoffRawData = null;

function formatHandoffText(data, includeScrollback) {
  const lines = [
    `### Session Context Handoff`,
    `- **Session:** ${data.title} (${data.agentLabel})`,
    `- **Project:** ${data.projectName}${data.projectPath ? ` (\`${data.projectPath}\`)` : ''}`,
    `- **Working Directory:** \`${data.launchPath || 'unknown'}\``,
  ];

  if (data.note) {
    lines.push(`- **Task Note:** ${data.note}`);
  }

  lines.push(`- **Status:** ${data.status} (captured at ${data.captureTime})`);

  if (data.conversationId) lines.push(`- **Conversation ID:** ${data.conversationId}`);

  if (!includeScrollback && !data.isParked && data.scrollbackStatus !== 'error') {
    return lines.join('\n');
  }

  if (data.isParked) {
    lines.push('', `*(Live terminal output unavailable: session is parked)*`);
  } else if (data.scrollbackStatus === 'error') {
    lines.push('', `*(Failed to capture terminal output: ${data.scrollbackError || 'unknown error'})*`);
  } else if (data.scrollbackStatus === 'empty' || !data.scrollback) {
    lines.push('', `*(Terminal scrollback is empty)*`);
  } else {
    lines.push('', `#### Terminal Output:`, '```text');
    if (data.scrollbackTruncated) {
      lines.push(`[... earlier output omitted; showing the last ${data.scrollbackLines} lines ...]`);
    }
    lines.push(data.scrollback);
    lines.push('```');
  }

  return lines.join('\n');
}

function updateHandoffInfo() {
  const textarea = $('#handoff-text');
  const infoEl = $('#handoff-info');
  if (textarea && infoEl) {
    const chars = textarea.value.length;
    const lines = textarea.value ? textarea.value.split('\n').length : 0;
    infoEl.textContent = `${lines} lines · ${chars} characters`;
  }
  if (currentHandoffRawData && textarea) {
    const edited = textarea.value !== handoffGeneratedText;
    const checkbox = $('#handoff-include-scrollback');
    checkbox.disabled = !handoffOutputAvailable || edited;
    if (handoffOutputAvailable && edited) checkbox.setAttribute('aria-describedby', 'handoff-edit-hint');
    else checkbox.removeAttribute('aria-describedby');
    $('#handoff-edit-hint').hidden = !handoffOutputAvailable || !edited;
  }
}

let handoffModalOpener = null;
let handoffRequest = 0;
let handoffGeneratedText = '';
let handoffOutputAvailable = false;
let handoffIncludesOutput = true;

async function openHandoffModal(sessionId) {
  const modal = $('#handoff-modal');
  if (!modal) return;

  const request = ++handoffRequest;
  activeHandoffSessionId = sessionId;
  currentHandoffRawData = null;
  handoffGeneratedText = '';
  handoffOutputAvailable = false;
  handoffIncludesOutput = true;
  $('#handoff-edit-hint').hidden = true;
  $('#handoff-include-scrollback').removeAttribute('aria-describedby');

  const badgeEl = $('#handoff-session-badge');
  const indicatorEl = $('#handoff-status-indicator');
  const checkbox = $('#handoff-include-scrollback');
  const textarea = $('#handoff-text');
  const copyBtn = $('#handoff-modal-copy');
  const infoEl = $('#handoff-info');

  if (badgeEl) badgeEl.textContent = '…';
  if (indicatorEl) indicatorEl.textContent = 'Capturing session context…';
  if (checkbox) {
    checkbox.checked = true;
    checkbox.disabled = true;
  }
  if (textarea) {
    textarea.value = 'Generating session context handoff…';
    textarea.disabled = true;
  }
  if (copyBtn) copyBtn.disabled = true;
  if (infoEl) infoEl.textContent = '';

  if (modal.hidden) handoffModalOpener = document.activeElement;
  modal.hidden = false;
  $('#handoff-modal-cancel').focus();

  try {
    const data = await window.hangar.getSessionHandoff(sessionId);
    if (request !== handoffRequest || activeHandoffSessionId !== sessionId) return;

    currentHandoffRawData = data;

    if (badgeEl) badgeEl.textContent = data.agentLabel;
    if (checkbox) {
      if (data.isParked) {
        checkbox.checked = false;
        checkbox.disabled = true;
        if (indicatorEl) indicatorEl.textContent = 'Parked session (no live terminal)';
      } else if (data.scrollbackStatus === 'error') {
        checkbox.checked = false;
        checkbox.disabled = true;
        if (indicatorEl) indicatorEl.textContent = `Capture error: ${data.scrollbackError || 'unknown'}`;
      } else if (data.scrollbackStatus === 'empty') {
        checkbox.checked = true;
        checkbox.disabled = false;
        if (indicatorEl) indicatorEl.textContent = 'Terminal scrollback empty';
      } else {
        checkbox.checked = true;
        checkbox.disabled = false;
        if (indicatorEl) {
          indicatorEl.textContent = `${data.scrollbackLines} lines captured (full scrollback)`;
        }
      }
    }

    if (textarea) {
      textarea.value = formatHandoffText(data, checkbox ? checkbox.checked : true);
      handoffGeneratedText = textarea.value;
      textarea.disabled = false;
      textarea.focus();
    }
    handoffOutputAvailable = !!checkbox && !checkbox.disabled;
    handoffIncludesOutput = !!checkbox?.checked;
    if (copyBtn) copyBtn.disabled = false;
    updateHandoffInfo();
  } catch (err) {
    if (request !== handoffRequest || activeHandoffSessionId !== sessionId) return;
    if (indicatorEl) indicatorEl.textContent = `Failed to generate handoff: ${err.message}`;
    if (textarea) {
      textarea.value = `Error generating handoff: ${err.message}`;
      textarea.disabled = true;
    }
    if (copyBtn) copyBtn.disabled = true;
  }
}

function closeHandoffModal() {
  handoffRequest++;
  const modal = $('#handoff-modal');
  if (modal) modal.hidden = true;
  activeHandoffSessionId = null;
  currentHandoffRawData = null;
  restoreFocusFrom(modal, handoffModalOpener);
  handoffModalOpener = null;
}

$('#handoff-modal').addEventListener('keydown', (e) => {
  if (e.key === 'Tab') cycleFocus(e, $('#handoff-modal'));
});

$('#handoff-modal-cancel')?.addEventListener('click', closeHandoffModal);

$('#handoff-include-scrollback')?.addEventListener('change', (e) => {
  if (!currentHandoffRawData) return;
  const textarea = $('#handoff-text');
  if (textarea) {
    if (!handoffOutputAvailable || textarea.value !== handoffGeneratedText) {
      e.target.checked = handoffIncludesOutput;
      return;
    }
    textarea.value = formatHandoffText(currentHandoffRawData, e.target.checked);
    handoffGeneratedText = textarea.value;
    handoffIncludesOutput = e.target.checked;
    updateHandoffInfo();
  }
});

$('#handoff-text')?.addEventListener('input', updateHandoffInfo);

$('#handoff-modal-copy')?.addEventListener('click', () => {
  const textarea = $('#handoff-text');
  if (!textarea || !textarea.value) return;
  try {
    window.hangar.copyText(textarea.value);
    showToast('Session handoff copied to clipboard');
    closeHandoffModal();
  } catch (err) {
    showError(`Failed to copy to clipboard: ${err.message}`);
  }
});

/* ---------- Project Actions ---------- */

const addProjectHandler = async () => {
  try {
    state = await window.hangar.addProject();
    render();
  } catch (err) {
    showError(err.message);
  }
};

$('#add-project').onclick = addProjectHandler;
$('#empty-add-project').onclick = addProjectHandler;
$('#new-terminal').onclick = createHomeTerminalSession;
$('#empty-open-terminal').onclick = createHomeTerminalSession;

/* ---------- Global State Listeners & Boot ---------- */

window.hangar.onStateChanged((s) => {
  applyAppearance(s.appearance);
  state = s;
  applyScreenReader();
  // Only an explicit `focusSession` moves the selection. Following
  // `lastActiveSessionId` instead meant every broadcast that happened to carry a
  // different one — a reconcile after a session died, say — silently switched
  // the user to another terminal.
  if (s.focusSession && (s.focusSession !== activeId || roomProjectId || portsView)) {
    selectSession(s.focusSession);
  } else {
    render();
  }
});

(async () => {
  mountStaticIcons();
  if (document.fonts) {
    try { await document.fonts.ready; } catch {}
  }
  try {
    setSidebarCollapsed(localStorage.getItem(SIDEBAR_KEY) === '1');
  } catch {
    setSidebarCollapsed(false);
  }

  setInspectorVisible(localStorage.getItem('hangar.inspectorHidden') !== '1');

  try {
    state = await window.hangar.getState();
    applyAppearance(state.appearance);
  } catch (err) {
    showError(`Failed to load state: ${err.message}`);
  }
  await Promise.all(state.sessions.filter((s) => !s.pending).map(async (session) => {
    const previous = statusMetadata[session.id];
    try {
      const details = await window.hangar.getStatusDetails(session.id);
      if (details && statusMetadata[session.id] === previous) {
        statuses[session.id] = details.status;
        statusMetadata[session.id] = details;
      }
    } catch {}
  }));
  activeId = state.lastActiveSessionId ?? state.sessions[0]?.id ?? null;
  render();
  // A stopped selection displays saved context; app launch starts no CLI.
  const activeSession = state.sessions.find((s) => s.id === activeId);
  if (activeSession?.pending) { render(); }
  else if (activeSession) showTerm(activeId);
  refreshPorts();
  setInterval(refreshPorts, 5000);
})();
