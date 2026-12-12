'use strict';

const { clipboard, contextBridge, ipcRenderer, webUtils } = require('electron');
const {
  validateInvokeRequest,
  validateInvokeResponse,
  validateEvent,
} = require('./ipc-contract');

function invokeChecked(channel, payload) {
  validateInvokeRequest(channel, payload);
  return ipcRenderer.invoke(channel, payload).then((result) => {
    validateInvokeResponse(channel, result);
    return result;
  });
}

contextBridge.exposeInMainWorld('hangar', {
  // State agent data may include a bundled icon descriptor (file, monochrome).
  getState:      ()               => invokeChecked('state:get'),
  getAgentConfiguration: ()       => invokeChecked('agents:get'),
  previewAgentConfiguration: (json) => invokeChecked('agents:preview', { json }),
  saveAgentConfiguration: (json, revision) => invokeChecked('agents:save', { json, revision }),
  addProject:    ()               => invokeChecked('project:add'),
  removeProject: (projectId)      => invokeChecked('project:remove', { projectId }),
  moveProject:   (projectId, beforeProjectId) =>
                                     invokeChecked('project:move', { projectId, beforeProjectId }),
  getRoom: (projectId, limit) => invokeChecked('room:get', { projectId, limit }),
  sendRoomMessage: (request) => invokeChecked('room:send', request),
  actOnRoomDelivery: (request) => invokeChecked('room:delivery-action', request),
  setRoomMode: (request) => invokeChecked('room:set-mode', request),
  setRoomMember: (projectId, sessionId, member) =>
                                     invokeChecked('room:set-member', { projectId, sessionId, member }),
  clearRoom: (projectId) => invokeChecked('room:clear', { projectId }),
  getRoomMcpSnippet: () => invokeChecked('room:mcp-snippet'),
  moveSession:   (sessionId, beforeSessionId) =>
                                     invokeChecked('session:move', { sessionId, beforeSessionId }),
  createSession: (projectId, agentId, branch, inRoom) =>
                                     invokeChecked('session:create', { projectId, agentId, branch, ...(inRoom && { inRoom }) }),
  renameSession: (sessionId, title) =>
                                     invokeChecked('session:rename', { sessionId, title }),
  listSessionHistory: (sessionId) => invokeChecked('session:history', { sessionId }),
  linkSessionHistory: (sessionId, conversationId) =>
                                     invokeChecked('session:link-history', { sessionId, conversationId }),
  setSessionNote: (sessionId, note) =>
                                     invokeChecked('session:note', { sessionId, note }),
  setSessionConversation: (sessionId, conversationId) =>
                                     invokeChecked('session:conversation', { sessionId, conversationId }),
  setViewing:   (sessionId)      => invokeChecked('session:viewing', { sessionId }),
  snoozeStatus: (sessionId, snoozed) =>
                                     invokeChecked('status:snooze', { sessionId, snoozed }),
  getStatusDetails: (sessionId) =>
                                     invokeChecked('status:details', { sessionId }),
  searchScrollback: (query)       => invokeChecked('session:search', { query }),
  killSession:   (sessionId)      => invokeChecked('session:kill', { sessionId }),
  getSessionHandoff: (sessionId, lines) =>
                                     invokeChecked('session:handoff', { sessionId, lines }),
  getGitReview: (sessionId, projectId, scope, path, { patch = false, refresh = false } = {}) =>
                                     invokeChecked('git:review', { sessionId, projectId, scope, path, patch, refresh }),
  getGitSummary: (sessionIds) =>     invokeChecked('git:summary', { sessionIds }),
  openProjectPath: (sessionId, projectId, base, relativePath, action) =>
                                     invokeChecked('files:open', { sessionId, projectId, base, relativePath, action }),
  listProjectFiles: (sessionId, relativePath, offset) =>
                                     invokeChecked('files:list', { sessionId, relativePath, offset }),
  // Media previews return an opaque, main-owned URL alongside the text field.
  previewProjectFile: (sessionId, relativePath) =>
                                     invokeChecked('files:preview', { sessionId, relativePath }),

  // presets — Phase 2 (F3)
  listPresets:   (projectId)      => invokeChecked('preset:list', { projectId }),
  previewPreset: (projectId, presetName) =>
                                     invokeChecked('preset:preview', { projectId, presetName }),
  launchPreset:  (projectId, presetName, selectedIndices, inRoom) =>
                                     invokeChecked('preset:launch', { projectId, presetName, selectedIndices, ...(inRoom && { inRoom }) }),

  // terminal — wired up in Phase 3
  termOpen:   (sessionId, cols, rows, resume) =>
                                     invokeChecked('term:open', { sessionId, cols, rows, resume }),
  termInput:  (sessionId, data, chatTitle) => invokeChecked('term:input', { sessionId, data, chatTitle }),
  termResize: (sessionId, cols, rows) => invokeChecked('term:resize', { sessionId, cols, rows }),
  termClose:  (sessionId)             => invokeChecked('term:close', { sessionId }),
  copyTerminalSelection: (sessionId)  => invokeChecked('term:copy-selection', { sessionId }),
  clearTerminal: (sessionId)          => invokeChecked('term:clear', { sessionId }),
  moveTerminalCursor: (sessionId, fromCol, fromRow, toRow, chars) =>
                                     invokeChecked('term:move-cursor', { sessionId, fromCol, fromRow, toRow, chars }),
  searchTerminal: (sessionId, query, direction) =>
                                     invokeChecked('term:search', { sessionId, query, direction }),
  getTerminalScrollState: (sessionId) => invokeChecked('term:scroll-state', { sessionId }),
  scrollTerminalToBottom: (sessionId) => invokeChecked('term:scroll-bottom', { sessionId }),
  showTerminalContextMenu: (sessionId, hasSelection, linkUrl) =>
                                     invokeChecked('term:context-menu', { sessionId, hasSelection, linkUrl }),
  copyText:   (text)                  => {
    if (typeof text === 'string' && text.length > 0) clipboard.writeText(text);
  },
  readClipboardText: ()               => clipboard.readText(),
  // File.path is gone since Electron 32; a dropped File's path comes from here.
  pathForFile: (file)                 => webUtils.getPathForFile(file),

  // ports — Phase 4
  listPorts: ()    => invokeChecked('ports:list'),
  killPort:  (pid) => invokeChecked('ports:kill', { pid }),
  openUrl:   (url) => invokeChecked('url:open', { url }),

  // State rows carry autoTitle and its optional autoTitleConversationId source
  // alongside the explicit title. Preserve these during live metadata updates.
  // events from main
  onStateChanged:  (cb) => ipcRenderer.on('state:changed',  (_e, s) => cb(validateEvent('state:changed', s))),
  onTermData:      (cb) => ipcRenderer.on('term:data',      (_e, p) => cb(validateEvent('term:data', p))),
  onStatusChanged: (cb) => ipcRenderer.on('status:changed', (_e, p) => cb(validateEvent('status:changed', p))),
  onRoomUpdated: (cb) => {
    const listener = (_e, payload) => cb(validateEvent('room:updated', payload));
    ipcRenderer.on('room:updated', listener);
    return () => ipcRenderer.removeListener('room:updated', listener);
  },
  onTermContextAction: (cb) => ipcRenderer.on('term:context-action', (_e, p) => cb(validateEvent('term:context-action', p))),
});
