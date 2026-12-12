'use strict';

const {
  app, BrowserWindow, ipcMain, dialog, Notification, Menu, shell, Tray, nativeImage,
  nativeTheme, protocol, systemPreferences,
} = require('electron');
const path = require('path');
const os = require('os');
const sessions = require('./sessions');
const ptyman = require('./ptyman');
const store = require('./store');
const ports = require('./ports');
const status = require('./status');
const agents = require('./agents');
const { applyLaunchOptions, roomLaunchCommand } = require('./agent-options');
const tmux = require('./tmux');
const presets = require('./presets');
const chatTitles = require('./chat-titles');
const gitChanges = require('./git-changes');
const projectFiles = require('./project-files');
const { createRoom } = require('./room');
const { createHookServer, PORT } = require('./hook-server');
const { createRoomToolHandler, reviewForRoom } = require('./room-context');
const { createMcpConfig } = require('./room-mcp-config');
const {
  validateInvokeRequest,
  validateInvokeResponse,
  validateEvent,
} = require('./ipc-contract');
const { FALLBACK: FALLBACK_APPEARANCE, observeAppearance } = require('./appearance');

protocol.registerSchemesAsPrivileged([{
  scheme: projectFiles.MEDIA_SCHEME,
  privileges: { standard: true, secure: true, stream: true },
}]);

let win = null;
let hookServer = null;
let tray = null;
let hasTmux = true;
let quitCleanupStarted = false;
let quitPromptVisible = false;
let quitConfirmed = false;
let quitCleanupComplete = false;
let currentAppearance = { ...FALLBACK_APPEARANCE };
let appearanceObserver = null;

const room = createRoom({
  directory: path.join(tmux.HANGAR_DIR, 'rooms'),
  getState: store.load,
  getAgents: agents.loadAgents,
  getStatus: (sessionId) => {
    const details = status.getDetails(sessionId);
    return details && { ...details, activeTurn: status.hasActiveTurn(sessionId) };
  },
  refreshStatus: (sessionId) => status.pollIfFresh(sessionId),
  startSession: launchParkedSession,
  inspectPrompt: (session) => tmux.inspectPrompt(session.tmuxName, roomComposer(session)),
  pastePrompt: (session, text, isEligible) => tmux.pastePrompt(session.tmuxName, text, {
    inspect: roomComposer(session), isEligible,
  }),
  onSubmit: ({ id }) => {
    status.noteUserTurn(id);
    acknowledgeNotification(id);
    chatTitles.schedule(id);
  },
  getContext: (participant, scope) => reviewForRoom(gitChanges.review, participant, {
    scope, includePatch: false, counts: true,
  }),
  beforeSubmit: (session, participant) => gitChanges.markTurn(session.id, participant.workingDirectory),
  getTurnSummary: async (participant) => {
    const { files, added, removed, error } = await gitChanges.summary(participant.workingDirectory, participant.sessionId, {
      scope: 'turn', refresh: true,
    });
    return error ? null : { files, added, removed };
  },
  getTurnExcerpt: async (session, seq) => {
    if (!session?.tmuxName) return null;
    const screen = await tmux.capturePane(session.tmuxName, 80);
    return status.extractTurnExcerpt(screen, agents.loadAgents()[session.agentId], seq);
  },
  openTerminal: showSession,
  emitUpdate: (payload) => broadcast('room:updated', payload),
  onError: (err) => console.error('Team Room:', err.message),
});

const mcpConfig = createMcpConfig(tmux.HANGAR_DIR, PORT, () => tmux.tmuxEnv().PATH);
const handleRoomTool = createRoomToolHandler({
  room, review: gitChanges.review, summary: gitChanges.summary,
  resolveCaller: (pid, ppid, peer) => ports.resolveRoomCaller(pid, ppid, peer, (name) => {
    const state = store.load();
    const session = state.sessions.find((row) => row.tmuxName === name && row.projectId);
    const mark = session && sessions.roomLaunchOf(session);
    return mark && { mark, session };
  }),
});

function roomComposer(session) {
  const agent = agents.loadAgents()[session.agentId];
  return (pane, draft) => status.inspectRoomComposer(pane, agent, draft);
}

app.setName('CliHanger');

function createTray() {
  if (tray) return;

  // The sidebar's brand mark doubles as the menu-bar glyph. A template image is
  // drawn from its alpha alone, so the white artwork follows the menu bar's
  // light/dark tint. 18pt is the standard menu-bar icon height.
  const mark = nativeImage.createFromPath(path.join(__dirname, '..', 'renderer', 'brand-mark.png'));
  const icon = nativeImage.createEmpty();
  for (const scaleFactor of [1, 2]) {
    const size = 18 * scaleFactor;
    icon.addRepresentation({
      scaleFactor,
      buffer: mark.resize({ width: size, height: size, quality: 'best' }).toPNG(),
    });
  }
  icon.setTemplateImage(true);

  tray = new Tray(icon);
  tray.setToolTip('CliHanger — CLI Session Workspace');
  updateTray();
}

/** Same set and order as the renderer's "Waiting for you": oldest first, then sidebar order. */
function getWaitingSessions() {
  const state = store.load();
  const projectOrder = new Map(state.projects.map((p, i) => [p.id, i]));
  const rank = (s) => projectOrder.has(s.projectId) ? projectOrder.get(s.projectId) : state.projects.length;
  return state.sessions
    .filter((s) => !s.pending && s.tmuxName && status.isWaiting(status.getDetails(s.id)))
    .map((s, index) => ({ s, index, since: status.getDetails(s.id).waitingSince || 0 }))
    .sort((a, b) => a.since - b.since || rank(a.s) - rank(b.s) || a.index - b.index)
    .map(({ s }) => s);
}

function updateTray() {
  if (!tray) return;
  const state = store.load();
  const waiting = getWaitingSessions();

  if (waiting.length > 0) {
    tray.setTitle(` ${waiting.length}`);
  } else {
    tray.setTitle('');
  }

  const loadedAgents = agents.loadAgents();
  const menuItems = [
    {
      label: 'Show CliHanger',
      click: () => {
        if (!win || win.isDestroyed()) createWindow();
        else { win.show(); win.focus(); }
      },
    },
    { type: 'separator' },
  ];

  if (waiting.length > 0) {
    menuItems.push({ label: 'Needs Attention:', enabled: false });
    for (const s of waiting) {
      const proj = state.projects.find((p) => p.id === s.projectId);
      const agent = loadedAgents[s.agentId];
      const title = s.title || s.autoTitle || agent?.label || s.agentId;
      menuItems.push({
        label: `  🟡 ${title} (${proj?.name ?? 'unassigned'})`,
        click: () => showSession(s.id),
      });
    }
    menuItems.push({ type: 'separator' });
  } else {
    menuItems.push({ label: 'No agents waiting', enabled: false });
    menuItems.push({ type: 'separator' });
  }

  menuItems.push(
    {
      label: 'Open Config Folder',
      click: () => shell.openPath(path.join(os.homedir(), '.hangar')),
    },
    { type: 'separator' },
    { role: 'quit', label: 'Quit CliHanger' }
  );

  tray.setContextMenu(Menu.buildFromTemplate(menuItems));
}

function showSession(sessionId) {
  if (!win || win.isDestroyed()) createWindow();
  else { win.show(); win.focus(); }
  // `focusSession` is the only thing that moves the renderer's selection, and
  // only a deliberate act like a tray or notification click sets it.
  broadcast('state:changed', { ...getStateWithTmux(), focusSession: sessionId });
}

// One desktop notification per wait: sessionId → { notification, kind }. Held
// so the click handler is not collected, and so the next one replaces it.
const notified = new Map();

/** You looked at or answered the session: its notification is done with. */
function acknowledgeNotification(sessionId) {
  const entry = notified.get(sessionId);
  if (!entry) return;
  notified.delete(sessionId);
  try { entry.notification.close(); } catch {}
}

const NOTIFICATION_TITLES = {
  approval: 'Agent needs approval',
  reply: 'Agent is waiting for your reply',
};

function handleStatusChange({ sessionId, status: s, prev, waitingSince, snoozed, promptKind, seen, stale, baseline, reason, tailExcerpt }) {
  // 'gone' is internal only and must not be broadcast to renderer
  if (!status.VALID_STATUSES.has(s)) return;

  broadcast('status:changed', { sessionId, status: s, waitingSince, snoozed, promptKind, seen, stale, reason, tailExcerpt });
  room.onParticipantsChanged(store.load().sessions.find((row) => row.id === sessionId)?.projectId);

  const waiting = getWaitingSessions().length;
  if (app.dock) app.dock.setBadge(waiting ? String(waiting) : '');
  updateTray();

  // Only notify on meaningful transitions: not the first look at a session's
  // screen, and not the settle that follows it before any output (ADR-082).
  if (!prev || prev === s || baseline) return;
  if (snoozed || seen) return;
  if (s === 'needs_input') {
    if (promptKind === 'reply' && notified.has(sessionId)) return;
  } else if (s === 'idle' && prev === 'working') {
    if (notified.has(sessionId)) return;
  } else {
    return;
  }
  // A question may follow an unanswered reply; nothing repeats a question.
  if (notified.get(sessionId)?.kind === 'approval') return;

  const state = store.load();
  const session = state.sessions.find((x) => x.id === sessionId);
  if (!session) return;

  // The same "on screen" the status module uses to mark a session seen.
  if (viewingSessionId === sessionId && windowFocused()) return;

  const project = state.projects.find((p) => p.id === session.projectId);
  const agent = agents.loadAgents()[session.agentId];
  const where = `${agent?.label ?? session.agentId} · ${project?.name ?? 'unassigned'}`;

  let notification;
  if (s === 'needs_input') {
    notification = new Notification({ title: NOTIFICATION_TITLES[promptKind] || 'Agent needs input', body: where });
  } else {
    // Idle only means the screen stopped changing without a prompt; it is not
    // evidence that the agent completed anything.
    notification = new Notification({ title: 'Agent output stopped', body: `${where} · no prompt detected` });
  }
  acknowledgeNotification(sessionId);
  notification.on('click', () => {
    acknowledgeNotification(sessionId);
    showSession(sessionId);
  });
  notified.set(sessionId, { notification, kind: s === 'needs_input' ? (promptKind || 'approval') : 'idle' });
  notification.show();
}

async function handleGoneSession(sessionId) {
  acknowledgeNotification(sessionId);
  const projectId = store.load().sessions.find((row) => row.id === sessionId)?.projectId;
  try {
    await sessions.reconcile();
    broadcast('state:changed', getStateWithTmux());
    room.onParticipantsChanged(projectId);
  } catch {}
}

function startHookServer() {
  if (hookServer) return;
  hookServer = createHookServer({
    getToken: agents.getHookToken,
    setStatus: ({ session, event }) => typeof session === 'string' &&
      status.setStatus(session, event, handleStatusChange),
    handleRoom: handleRoomTool,
  });
  hookServer.on('error', (err) => {
    console.error('Hook server error:', err.message);
  });
  hookServer.listen(PORT, '127.0.0.1');
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    titleBarStyle: 'hidden',
    // Center native controls in the 52px toolbar.
    trafficLightPosition: { x: 20, y: 20 },
    backgroundColor: currentAppearance.effectiveAppearance === 'light' ? '#ffffff' : '#181818',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,   // required so preload can use require()
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Keep the window available for Cancel / Show Waiting during a close request.
  win.on('close', (event) => {
    if (quitCleanupComplete) return;
    event.preventDefault();
    app.quit();
  });
  win.webContents.on('did-finish-load', syncOptionMetaMenu);
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) projectFiles.clearPreview();
  });
  win.webContents.on('destroyed', projectFiles.clearPreview);
  // Never open web content in an Electron window: send http(s) links to the
  // default browser and block in-app navigation away from the renderer.
  const openInBrowser = (url) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
  };
  win.webContents.setWindowOpenHandler(({ url }) => {
    openInBrowser(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url === win.webContents.getURL()) return;
    event.preventDefault();
    openInBrowser(url);
  });
  win.on('focus', syncViewer);
  win.on('blur', syncViewer);
  win.on('hide', syncViewer);
  win.on('closed', syncViewer);

  // Wire fullscreen body class for traffic-light clearance (D1)
  win.on('enter-full-screen', () => {
    win?.webContents.executeJavaScript("document.body.classList.add('fullscreen')").catch(() => {});
  });
  win.on('leave-full-screen', () => {
    win?.webContents.executeJavaScript("document.body.classList.remove('fullscreen')").catch(() => {});
  });
}

// The session whose terminal the renderer shows; it counts as seen only while
// the window is focused.
let viewingSessionId = null;
function windowFocused() {
  return !!win && !win.isDestroyed() && win.isFocused() && win.isVisible();
}
function syncViewer() {
  const focused = windowFocused();
  if (focused && viewingSessionId) acknowledgeNotification(viewingSessionId);
  status.setViewer(focused ? viewingSessionId : null, handleStatusChange);
}

function broadcast(channel, payload) {
  validateEvent(channel, payload);
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function handleChecked(channel, handler) {
  ipcMain.handle(channel, async (event, payload) => {
    validateInvokeRequest(channel, payload);
    const result = await handler(event, payload);
    validateInvokeResponse(channel, result);
    return result;
  });
}

function getStateWithTmux(source = sessions.fullState()) {
  const full = { ...source, appearance: currentAppearance };
  if (!hasTmux) full.noTmux = true;
  // VoiceOver or another assistive technology is running (ADR-073).
  if (app.accessibilitySupportEnabled) full.screenReader = true;
  return full;
}

function updateAppearance(next, shouldBroadcast) {
  currentAppearance = next;
  if (win && !win.isDestroyed()) {
    win.setBackgroundColor(next.effectiveAppearance === 'light' ? '#ffffff' : '#181818');
  }
  try {
    tmux.configureSelectionStyle(next.selectionBackground, next.selectionForeground);
    const hasLiveSession = store.load().sessions.some((session) => !session.pending && session.tmuxName);
    if (hasLiveSession) {
      tmux.applySelectionStyle(next.selectionBackground, next.selectionForeground)
        .catch((err) => console.error('Failed to update live tmux selection colours:', err.message));
    }
  } catch (err) {
    console.error('Failed to configure selection colours:', err.message);
  }
  if (shouldBroadcast && !quitCleanupStarted) {
    broadcast('state:changed', getStateWithTmux());
  }
}

async function syncOptionMetaMenu() {
  if (!win || win.isDestroyed()) return;
  try {
    const checked = await win.webContents.executeJavaScript(
      "localStorage.getItem('hangar:mac-option-is-meta') === 'true'"
    );
    const item = Menu.getApplicationMenu()?.getMenuItemById('terminal-option-meta');
    if (item) item.checked = !!checked;
  } catch {}
}

function terminalEditMenuItem(label, key, action) {
  return {
    label,
    accelerator: `CmdOrCtrl+${key}`,
    click: () => {
      if (!win || win.isDestroyed()) return;
      const contents = win.webContents;
      // Terminal selections are outside the browser's editable text range.
      const event = JSON.stringify(`hangar:${action}`);
      contents.executeJavaScript(`window.dispatchEvent(new CustomEvent(${event}, { cancelable: true }))`)
        .then((unhandled) => { if (unhandled && !contents.isDestroyed()) contents[action](); })
        .catch((err) => console.error(`Failed to route ${label}:`, err.message));
    },
  };
}

function buildMenu() {
  const template = [
    {
      label: 'CliHanger',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: 'Settings…',
          accelerator: 'CmdOrCtrl+,',
          click: () => {
            if (!win || win.isDestroyed()) createWindow();
            win.show();
            win.focus();
            win.webContents.executeJavaScript('window.dispatchEvent(new CustomEvent("hangar:settings"))').catch(() => {});
          },
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        {
          label: 'New Terminal',
          accelerator: 'CmdOrCtrl+T',
          registerAccelerator: false,
          click: () => {
            if (win && !win.isDestroyed()) {
              win.webContents.executeJavaScript('window.dispatchEvent(new CustomEvent("hangar:new-terminal"))').catch(() => {});
            }
          },
        },
        {
          label: 'New Session',
          accelerator: 'CmdOrCtrl+Shift+N',
          registerAccelerator: false,
          click: () => {
            if (win && !win.isDestroyed()) {
              win.webContents.executeJavaScript('window.dispatchEvent(new CustomEvent("hangar:new-session"))').catch(() => {});
            }
          },
        },
        {
          label: 'Add Project…',
          accelerator: 'CmdOrCtrl+O',
          click: async () => {
            if (!win || win.isDestroyed()) createWindow();
            const res = await dialog.showOpenDialog(win, {
              title: 'Choose a project folder',
              properties: ['openDirectory', 'createDirectory'],
            });
            if (res.canceled || !res.filePaths[0]) return;
            sessions.addProject(res.filePaths[0]);
            broadcast('state:changed', getStateWithTmux());
          },
        },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        terminalEditMenuItem('Copy', 'C', 'copy'),
        terminalEditMenuItem('Paste', 'V', 'paste'),
        terminalEditMenuItem('Select All', 'A', 'selectAll'),
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Toggle Sidebar',
          accelerator: 'CmdOrCtrl+B',
          registerAccelerator: false,
          click: () => {
            if (win && !win.isDestroyed()) {
              win.webContents.executeJavaScript('window.dispatchEvent(new CustomEvent("hangar:toggle-sidebar"))').catch(() => {});
            }
          },
        },
        { type: 'separator' },
        {
          label: 'Make Text Bigger',
          accelerator: 'CmdOrCtrl+Plus',
          registerAccelerator: false,
          click: () => {
            if (win && !win.isDestroyed()) {
              win.webContents.executeJavaScript('window.dispatchEvent(new CustomEvent("hangar:zoom-in"))').catch(() => {});
            }
          },
        },
        {
          label: 'Make Text Smaller',
          accelerator: 'CmdOrCtrl+-',
          registerAccelerator: false,
          click: () => {
            if (win && !win.isDestroyed()) {
              win.webContents.executeJavaScript('window.dispatchEvent(new CustomEvent("hangar:zoom-out"))').catch(() => {});
            }
          },
        },
        {
          label: 'Actual Size',
          accelerator: 'CmdOrCtrl+0',
          registerAccelerator: false,
          click: () => {
            if (win && !win.isDestroyed()) {
              win.webContents.executeJavaScript('window.dispatchEvent(new CustomEvent("hangar:zoom-reset"))').catch(() => {});
            }
          },
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Terminal',
      submenu: [
        {
          label: 'Clear Screen',
          accelerator: 'CmdOrCtrl+K',
          registerAccelerator: false,
          click: () => {
            if (win && !win.isDestroyed()) {
              win.webContents.executeJavaScript('window.dispatchEvent(new CustomEvent("hangar:clear-terminal"))').catch(() => {});
            }
          },
        },
        {
          label: 'Find…',
          accelerator: 'CmdOrCtrl+F',
          registerAccelerator: false,
          click: () => {
            if (win && !win.isDestroyed()) {
              win.webContents.executeJavaScript('window.dispatchEvent(new CustomEvent("hangar:find-terminal"))').catch(() => {});
            }
          },
        },
        { type: 'separator' },
        {
          id: 'terminal-option-meta',
          label: 'Use Option as Meta Key',
          type: 'checkbox',
          checked: false,
          click: (menuItem) => {
            if (win && !win.isDestroyed()) {
              win.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent("hangar:set-option-meta", { detail: ${menuItem.checked} }))`).catch(() => {});
            }
          },
        },
      ],
    },
    {
      label: 'Go',
      submenu: [
        {
          label: 'Quick Switcher',
          accelerator: 'CmdOrCtrl+P',
          registerAccelerator: false,
          click: () => {
            if (win && !win.isDestroyed()) {
              win.webContents.executeJavaScript('window.dispatchEvent(new CustomEvent("hangar:quick-switcher"))').catch(() => {});
            }
          },
        },
        {
          label: 'Next Waiting Session',
          accelerator: 'CmdOrCtrl+Shift+J',
          registerAccelerator: false,
          click: () => {
            if (win && !win.isDestroyed()) {
              win.webContents.executeJavaScript('window.dispatchEvent(new CustomEvent("hangar:next-waiting"))').catch(() => {});
            }
          },
        },
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        {
          label: 'CliHanger Help & Shortcuts',
          accelerator: 'CmdOrCtrl+/',
          registerAccelerator: false,
          click: () => {
            if (win && !win.isDestroyed()) {
              win.webContents.executeJavaScript('window.dispatchEvent(new CustomEvent("hangar:help"))').catch(() => {});
            }
          },
        },
        { type: 'separator' },
        {
          label: 'Open Config Folder',
          click: () => shell.openPath(path.join(os.homedir(), '.hangar')),
        },
        {
          label: 'Restart tmux Server',
          click: async () => {
            const t = require('./tmux');
            try { await t.tmux(['kill-server']); } catch {}
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  syncOptionMetaMenu();
}

// xterm's screen-reader mode follows assistive technology, so tell the renderer.
app.on('accessibility-support-changed', () => broadcast('state:changed', getStateWithTmux()));

app.whenReady().then(async () => {
  protocol.handle(projectFiles.MEDIA_SCHEME, (request) => projectFiles.serveMedia(request, filesRoot));
  // Follow macOS; this also drives prefers-color-scheme in the renderer.
  nativeTheme.themeSource = 'system';
  appearanceObserver = observeAppearance({
    systemPreferences,
    nativeTheme,
    onChange: (next) => updateAppearance(next, true),
  });
  updateAppearance(appearanceObserver.current(), false);
  createWindow();
  buildMenu();
  createTray();

  try {
    await sessions.reconcile();
    hasTmux = true;
  } catch (err) {
    if (err.noTmux) hasTmux = false;
    console.error('Initial session reconciliation error:', err.message);
  }

  status.start(handleStatusChange, handleGoneSession, (session, startedAt) => {
    room.observe(session.id, startedAt, session.projectId);
  });
  chatTitles.start(() => {
    broadcast('state:changed', getStateWithTmux());
    updateTray();
  });
  try { mcpConfig.provision(); }
  catch { console.error('Could not provision the Team Room MCP script.'); }
  startHookServer();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Closing the last window means closing CliHanger. The guarded quit path below
// destroys the private tmux server before Electron exits.
app.on('window-all-closed', () => {
  app.quit();
});

async function confirmQuitWithRunningSessions() {
  if (quitPromptVisible) return;
  const running = store.load().sessions.filter((session) => !session.pending && session.tmuxName);
  if (!running.length || !win || win.isDestroyed()) { quitConfirmed = true; app.quit(); return; }
  quitPromptVisible = true;
  const waiting = getWaitingSessions();
  const working = running.filter((session) => status.getDetails(session.id)?.status === 'working');
  const buttons = ['Cancel', 'Quit and Stop All'];
  if (waiting.length) buttons.push('Show Waiting');
  try {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning', title: 'Quit CliHanger',
      message: `Quit CliHanger and stop ${running.length} session${running.length === 1 ? '' : 's'}?`,
      detail: `${waiting.length} waiting for you · ${working.length} working\n\nEvery terminal and agent started from CliHanger will stop. Titles, notes, and linked conversations are kept so you can resume them later. Session child processes may stop too.\n\nTo keep them running, hide CliHanger instead (⌘H).`,
      buttons, defaultId: 0, cancelId: 0, noLink: true,
    });
    if (response === 1) { quitConfirmed = true; app.quit(); }
    else if (response === 2) {
      win?.show(); win?.focus();
      win?.webContents.executeJavaScript('window.dispatchEvent(new CustomEvent("hangar:next-waiting"))').catch(() => {});
    }
  } catch (err) { console.error('Could not show quit confirmation:', err.message); }
  finally { quitPromptVisible = false; }
}

app.on('before-quit', (event) => {
  if (quitCleanupComplete) return;
  event.preventDefault();
  if (quitCleanupStarted) return;
  if (!quitConfirmed) { confirmQuitWithRunningSessions(); return; }
  quitCleanupStarted = true;

  status.stop();
  chatTitles.stop();
  appearanceObserver?.stop();
  appearanceObserver = null;
  if (hookServer) {
    try { hookServer.close(); } catch {}
  }
  room.quit().then(() => {
    // Park the open sessions before the tmux server is destroyed.
    try {
      sessions.parkSessions();
    } catch (err) {
      console.error('Failed to record open sessions for the next launch:', err.message);
    }
    ptyman.closeAll();
    return tmux.killServer();
  })
    .catch((err) => console.error('Failed to kill CliHanger sessions during quit:', err.message))
    .finally(() => {
      quitCleanupComplete = true;
      app.quit();
    });
});

/* ---------------- IPC ---------------- */

function previewAgentConfiguration(json) {
  const configured = agents.mergeDefaults(agents.parseConfiguration(json));
  const previews = Object.fromEntries(Object.entries(configured).map(([id, agent]) => {
    const fresh = applyLaunchOptions(agent);
    const resume = agent.resumeCommand ? sessions.buildResumeCommand(agent, 'CONVERSATION_ID') : null;
    const picker = agent.resumePickerCommand ? sessions.buildResumePickerCommand(agent) : null;
    return [id, { fresh: roomLaunchCommand(agent, fresh) ?? fresh,
      resume: roomLaunchCommand(agent, resume) ?? resume, picker: roomLaunchCommand(agent, picker) ?? picker }];
  }));
  return { valid: true, agents: configured, previews };
}

handleChecked('agents:get', () => agents.getConfiguration());
handleChecked('agents:preview', (_e, { json }) => {
  try { return previewAgentConfiguration(json); }
  catch (err) { return { valid: false, agents: {}, previews: {}, error: err.message }; }
});
handleChecked('agents:save', (_e, { json, revision }) => {
  try {
    previewAgentConfiguration(json);
    const configuration = agents.saveConfiguration(json, revision);
    const state = getStateWithTmux();
    broadcast('state:changed', state);
    for (const project of state.projects) room.onParticipantsChanged(project.id);
    updateTray();
    return { ok: true, configuration };
  } catch (err) { return { ok: false, error: err.message }; }
});

handleChecked('state:get', async () => {
  try {
    await sessions.reconcile();
    hasTmux = true;
  } catch (err) {
    if (err.noTmux) hasTmux = false;
    console.error('state:get reconciliation error:', err.message);
  }
  await chatTitles.backfillHistory();
  return getStateWithTmux();
});

handleChecked('session:history', async (_e, { sessionId }) => chatTitles.listHistory(sessionId));
handleChecked('session:link-history', async (_e, { sessionId, conversationId }) => {
  await chatTitles.linkHistory(sessionId, conversationId);
  const state = getStateWithTmux();
  broadcast('state:changed', state);
  return state;
});

handleChecked('project:add', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Choose a project folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths[0]) return getStateWithTmux();
  sessions.addProject(res.filePaths[0]);
  const state = getStateWithTmux();
  broadcast('state:changed', state);
  return state;
});

handleChecked('project:remove', async (_e, { projectId }) => {
  await room.remove(projectId, () => sessions.removeProject(projectId));
  const state = getStateWithTmux();
  broadcast('state:changed', state);
  return state;
});

handleChecked('room:get', (_e, request) => room.get(request));
handleChecked('room:send', (_e, request) => room.send(request));
handleChecked('room:delivery-action', (_e, request) => room.deliveryAction(request));
handleChecked('room:set-mode', (_e, request) => room.setMode(request));
handleChecked('room:set-member', async (_e, request) => {
  await room.setMember(request, sessions.setRoomMember);
  const state = getStateWithTmux();
  broadcast('state:changed', state);
  return state;
});
handleChecked('room:clear', (_e, { projectId }) => room.clear(projectId));
handleChecked('room:mcp-snippet', () => mcpConfig.snippet());

handleChecked('project:move', async (_e, { projectId, beforeProjectId }) => {
  const state = getStateWithTmux(sessions.moveProject(projectId, beforeProjectId));
  broadcast('state:changed', state);
  return state;
});

handleChecked('session:move', async (_e, { sessionId, beforeSessionId }) => {
  const state = getStateWithTmux(sessions.moveSession(sessionId, beforeSessionId));
  broadcast('state:changed', state);
  room.onParticipantsChanged(state.sessions.find((row) => row.id === sessionId)?.projectId);
  return state;
});

handleChecked('session:create', async (_e, { projectId, agentId, branch, inRoom }) => {
  const { createdSessionId } = await sessions.createSession({ projectId, agentId, branch, inRoom });
  status.noteFresh(createdSessionId);
  gitChanges.markSessionStart(createdSessionId,
    sessionGitRoot(store.load().sessions.find((row) => row.id === createdSessionId)));
  const state = getStateWithTmux();
  broadcast('state:changed', state);
  room.onParticipantsChanged(projectId);
  return state;
});

handleChecked('session:rename', async (_e, { sessionId, title }) => {
  const state = getStateWithTmux(sessions.renameSession(sessionId, title));
  broadcast('state:changed', state);
  room.onParticipantsChanged(state.sessions.find((row) => row.id === sessionId)?.projectId);
  return state;
});

handleChecked('session:note', async (_e, { sessionId, note }) => {
  const state = getStateWithTmux(sessions.setSessionNote(sessionId, note));
  broadcast('state:changed', state);
  room.onParticipantsChanged(state.sessions.find((row) => row.id === sessionId)?.projectId);
  return state;
});

handleChecked('session:conversation', async (_e, { sessionId, conversationId }) => {
  const state = getStateWithTmux(sessions.setSessionConversation(sessionId, conversationId));
  broadcast('state:changed', state);
  return state;
});

handleChecked('status:snooze', async (_e, { sessionId, snoozed }) => {
  const ok = status.snooze(sessionId, snoozed, handleStatusChange);
  if (snoozed) acknowledgeNotification(sessionId);
  const waiting = getWaitingSessions().length;
  if (app.dock) app.dock.setBadge(waiting ? String(waiting) : '');
  updateTray();
  return { ok, snoozed: !!snoozed };
});

handleChecked('status:details', async (_e, { sessionId }) => {
  return status.getDetails(sessionId);
});

handleChecked('session:search', async (_e, { query }) => {
  return sessions.searchScrollback(query);
});

handleChecked('session:handoff', async (_e, { sessionId, lines }) => {
  return sessions.getHandoffData(sessionId, { lines });
});

function filesRoot(sessionId) {
  const { sessions: rows, projects } = store.load();
  const session = rows.find((row) => row.id === sessionId);
  if (!session) return null;
  const project = projects.find((row) => row.id === session.projectId);
  return session.worktreePath || project?.path || session.launchPath;
}

function gitRoot(sessionId, projectId) {
  const { sessions: rows, projects } = store.load();
  if (sessionId !== null) {
    const session = rows.find((row) => row.id === sessionId);
    const project = projects.find((row) => row.id === session?.projectId);
    return session?.worktreePath || session?.launchPath || project?.path;
  }
  return projects.find((row) => row.id === projectId)?.path;
}

function sessionGitRoot(session) {
  if (!session || session.pending || !session.tmuxName) return null;
  const project = store.load().projects.find((row) => row.id === session.projectId);
  return session.worktreePath || session.launchPath || project?.path || null;
}

handleChecked('git:review', (_e, { sessionId, projectId, scope, path: file, patch, refresh }) => {
  return gitChanges.review(gitRoot(sessionId, projectId), {
    scope, sessionId, path: file, patch: patch === true, refresh: refresh === true,
  });
});

handleChecked('git:summary', async (_e, { sessionIds }) => {
  const rows = store.load().sessions;
  const summaries = {};
  for (const sessionId of Array.isArray(sessionIds) ? sessionIds.slice(0, 100) : []) {
    const session = rows.find((row) => row.id === sessionId);
    const root = sessionGitRoot(session);
    if (!root) {
      // A parked or closed session starts a new baseline when it runs again.
      gitChanges.forgetSession(sessionId);
      continue;
    }
    gitChanges.markSessionStart(sessionId, root);
    summaries[sessionId] = await gitChanges.summary(root, sessionId);
  }
  return { summaries };
});

// Open or reveal a path below a session or project folder. `base: 'repo'`
// paths are relative to that folder's Git top level (Changes); `base: 'files'`
// paths are relative to the Files root.
const LAUNCHABLE = /\.(app|command|tool|terminal|term|sh|zsh|bash|csh|pkg|mpkg|dmg|sparseimage|sparsebundle|iso|xip|mobileconfig|workflow|scpt|scptd|applescript|osa|action|jar|webloc|inetloc|fileloc|url|prefPane|kext|plugin|bundle|framework|shortcut)$/i;

handleChecked('files:open', async (_e, { sessionId, projectId, base, relativePath, action }) => {
  if (base !== 'files' && base !== 'repo') return { ok: false, error: 'Invalid base.' };
  const folder = base === 'files' ? filesRoot(sessionId) : await gitChanges.repoTop(gitRoot(sessionId, projectId));
  if (!folder) return { ok: false, error: 'Folder unavailable.' };
  const located = await projectFiles.locate(folder, relativePath);
  if (located.error) return { ok: false, error: located.error };
  if (action === 'reveal') {
    shell.showItemInFolder(located.target);
    return { ok: true };
  }
  if (action !== 'open') return { ok: false, error: 'Unknown action.' };
  // Opening must never run anything: refuse folders, executables, and the
  // document types macOS launches or follows.
  if (!located.info.isFile() || (located.info.mode & 0o111) || LAUNCHABLE.test(located.target)) {
    return { ok: false, error: 'This file can only be revealed in Finder.' };
  }
  const error = await shell.openPath(located.target);
  return error ? { ok: false, error } : { ok: true };
});

handleChecked('files:list', (_e, { sessionId, relativePath, offset }) => {
  return projectFiles.list(filesRoot(sessionId), relativePath, offset);
});

handleChecked('files:preview', (_e, { sessionId, relativePath }) => {
  return projectFiles.preview(filesRoot(sessionId), relativePath, sessionId);
});

handleChecked('session:kill', async (_e, { sessionId }) => {
  const projectId = store.load().sessions.find((row) => row.id === sessionId)?.projectId;
  acknowledgeNotification(sessionId);
  gitChanges.forgetSession(sessionId);
  const state = getStateWithTmux(await sessions.killSession(sessionId));
  // Cleanup warnings belong only to this invocation's response, not state events.
  const eventState = { ...state };
  delete eventState.lastWarning;
  broadcast('state:changed', eventState);
  room.onParticipantsChanged(projectId);
  return state;
});

/* ---------------- Presets IPC (F3) ---------------- */

handleChecked('preset:list', async (_e, { projectId }) => {
  const state = store.load();
  const project = state.projects.find((p) => p.id === projectId);
  if (!project) return { presets: {}, source: null, error: 'Project not found' };
  return presets.loadProjectPresets(project.path, project.name);
});

handleChecked('preset:preview', async (_e, { projectId, presetName }) => {
  const state = store.load();
  const project = state.projects.find((p) => p.id === projectId);
  if (!project) return { presetName, valid: false, errors: ['Project not found'], entries: [], source: null };
  return presets.previewPreset(project.path, project.name, presetName);
});

handleChecked('preset:launch', async (_e, { projectId, presetName, selectedIndices, inRoom }) => {
  const result = await sessions.launchPreset({ projectId, presetName, selectedIndices, inRoom });
  const rows = store.load().sessions;
  for (const { sessionId } of result.successful || []) {
    status.noteFresh(sessionId);
    gitChanges.markSessionStart(sessionId, sessionGitRoot(rows.find((row) => row.id === sessionId)));
  }
  result.state = getStateWithTmux(result.state);
  const state = getStateWithTmux();
  broadcast('state:changed', state);
  room.onParticipantsChanged(projectId);
  return result;
});

/* ---------------- Terminal IPC ---------------- */

async function launchParkedSession(sessionId, { resume }) {
  const session = await sessions.startSession(sessionId, { resume });
  status.noteFresh(sessionId);
  gitChanges.markSessionStart(sessionId, sessionGitRoot(session));
  broadcast('state:changed', getStateWithTmux());
  room.onParticipantsChanged(session.projectId);
  return session;
}

handleChecked('term:open', async (_e, { sessionId, cols, rows, resume }) => {
  let state = store.load();
  let session = state.sessions.find((s) => s.id === sessionId);
  if (!session) return { ok: false, error: 'no such session' };

  // A session parked by the last quit has no tmux session until it is opened.
  // Starting it here is what makes the restore lazy.
  if (session.pending) {
    try {
      session = await launchParkedSession(sessionId, { resume: !!resume });
    } catch (err) {
      console.error('Failed to start parked session:', err.message);
      return { ok: false, error: err.message };
    }
    state = store.load();
  }

  status.noteUserActivity(sessionId);
  ptyman.open({
    sessionId,
    tmuxName: session.tmuxName,
    cols, rows,
    onData: (data) => {
      broadcast('term:data', { sessionId, data });
      chatTitles.schedule(sessionId);
    },
    onExit: () => broadcast('term:data', {
      sessionId,
      data: '\r\n\x1b[2m[detached]\x1b[0m\r\n',
    }),
  });

  // remember what we were looking at
  state.lastActiveSessionId = sessionId;
  store.save(state);

  return { ok: true };
});

handleChecked('session:viewing', (_e, { sessionId }) => {
  viewingSessionId = sessionId;
  syncViewer();
});

handleChecked('term:input', (_e, { sessionId, data, chatTitle }) => {
  if (!tmux.isTerminalReport(data)) room.noteInteraction(sessionId);
  // Strip bracketed-paste payloads before checking for Return so multiline
  // pastes (including Insert of review comments) do not look like a submitted turn.
  const outsidePaste = data.replace(/\x1b\[200~[\s\S]*?\x1b\[201~/g, '');
  const submitted = /[\r\n]/.test(outsidePaste);
  // Typing repaints the input line; Enter starts a turn, which is real work.
  if (!submitted) status.noteUserKeys(sessionId);
  else {
    status.noteUserTurn(sessionId);
    acknowledgeNotification(sessionId);
  }
  ptyman.write(sessionId, data);
  chatTitles.acceptInputTitle(sessionId, data, chatTitle);
  if (submitted) chatTitles.schedule(sessionId);
});
handleChecked('term:resize', (_e, { sessionId, cols, rows }) => {
  status.noteUserActivity(sessionId);
  ptyman.resize(sessionId, cols, rows);
});
handleChecked('term:close',  (_e, { sessionId })             => ptyman.close(sessionId));

function runningTerminalSession(sessionId) {
  const session = store.load().sessions.find((row) => row.id === sessionId);
  if (!session || session.pending || !session.tmuxName) {
    throw new Error('Session is not running');
  }
  return session;
}

handleChecked('term:clear', async (_e, { sessionId }) => {
  const session = runningTerminalSession(sessionId);
  room.noteInteraction(sessionId);
  await tmux.clearPane(session.tmuxName);
  return { ok: true };
});

handleChecked('term:move-cursor', async (_e, { sessionId, fromCol, fromRow, toRow, chars }) => {
  if (![fromCol, fromRow, toRow, chars].every(Number.isInteger) || Math.abs(chars) > 4096) {
    throw new TypeError('Invalid cursor move');
  }
  const session = runningTerminalSession(sessionId);
  room.noteInteraction(sessionId);
  return tmux.moveCursorInLine(session.tmuxName, fromCol, fromRow, toRow, chars);
});

handleChecked('term:search', async (_e, { sessionId, query, direction }) => {
  if (!['start', 'next', 'previous'].includes(direction)) {
    throw new TypeError('Invalid terminal search direction');
  }
  const session = runningTerminalSession(sessionId);
  return tmux.searchPane(session.tmuxName, query, direction);
});

handleChecked('term:scroll-state', async (_e, { sessionId }) => {
  const session = runningTerminalSession(sessionId);
  return tmux.paneScrollState(session.tmuxName);
});

handleChecked('term:scroll-bottom', async (_e, { sessionId }) => {
  const session = runningTerminalSession(sessionId);
  return tmux.scrollPaneToBottom(session.tmuxName);
});

handleChecked('term:copy-selection', async (_e, { sessionId }) => {
  const session = runningTerminalSession(sessionId);
  return tmux.copyPaneSelection(session.tmuxName);
});

handleChecked('term:context-menu', async (_e, { sessionId, hasSelection, linkUrl }) => {
  const session = runningTerminalSession(sessionId);
  const canCopy = hasSelection || await tmux.hasPaneSelection(session.tmuxName);
  const action = (name) => () => broadcast('term:context-action', {
    sessionId,
    action: name,
    ...(linkUrl ? { linkUrl } : {}),
  });
  const template = [
    { label: 'Copy', accelerator: 'Command+C', enabled: !!canCopy, click: action('copy') },
    { label: 'Paste', accelerator: 'Command+V', click: action('paste') },
    { label: 'Select All', accelerator: 'Command+A', click: action('select-all') },
    { type: 'separator' },
    { label: 'Clear Scrollback', accelerator: 'Command+K', click: action('clear') },
  ];
  if (linkUrl) {
    template.push(
      { type: 'separator' },
      { label: 'Open Link', click: action('open-link') },
      { label: 'Copy Link', click: action('copy-link') }
    );
  }
  Menu.buildFromTemplate(template).popup({ window: win });
});

/* ---------------- Ports IPC ---------------- */

handleChecked('ports:list', () => ports.list());
handleChecked('ports:kill', async (_e, { pid }) => ports.kill(pid));
handleChecked('url:open', async (_e, { url }) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url.trim())) {
    try { await shell.openExternal(url.trim()); } catch (err) { console.error('url:open failed:', err?.message || err); }
  }
  return { ok: true };
});

module.exports = { broadcast, getWindow: () => win };
