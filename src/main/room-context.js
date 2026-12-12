'use strict';

const PATCH_LIMIT = 256 * 1024;
const SCOPES = new Set(['session', 'uncommitted', 'turn', 'branch']);
const HANDLE = /^@?[a-z0-9-]{1,96}$/i;

function isRelativePath(file) {
  return typeof file === 'string' && file.length <= 4096 && !/[\x00-\x1f\x7f]/u.test(file)
    && file.split('/').every((segment) => segment && segment !== '.' && segment !== '..');
}

async function reviewForRoom(review, participant, {
  scope = 'session', path = null, includePatch = true, counts = false,
} = {}) {
  const options = { scope, sessionId: participant.sessionId, path, patch: includePatch, patchLimit: PATCH_LIMIT, counts };
  let diff = await review(participant.workingDirectory, { ...options, refresh: true });
  if (scope === 'session' && diff.top && diff.scopes.session === false) {
    scope = 'uncommitted';
    diff = await review(participant.workingDirectory, { ...options, scope });
  }
  return {
    handle: participant.handle, worktreePath: participant.workingDirectory, note: participant.note,
    scope, files: diff.files, total: diff.total, patch: diff.patch,
    truncated: diff.truncated || (includePatch && path === null && diff.files.length < diff.total),
    ...(diff.skipped.length ? { skipped: diff.skipped } : {}),
    ...(diff.error ? { error: diff.error } : {}),
    ...(counts ? { counts: diff.counts ?? null } : {}),
  };
}

const ok = (result) => ({ status: 200, result });
const fail = (status, error) => ({ status, result: { error } });
const validList = (items, isValid) => items === undefined ||
  (Array.isArray(items) && items.length <= 256 && items.every(isValid));
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);

function createRoomToolHandler({ room, resolveCaller, review, summary }) {
  return async (tool, { pid, ppid, session, args }, peer) => {
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || pid <= 1 || ppid <= 1
        || (session !== undefined && typeof session !== 'string') || !object(args)) return fail(400, 'invalid_request');
    const caller = await resolveCaller(pid, ppid, peer);
    if (!caller || (session !== undefined && session !== caller.id)) return fail(403, 'unverified_session');
    const { projectId } = caller;
    const identity = { sessionId: caller.id, launchTime: caller.createdAt, tmuxName: caller.tmuxName };
    const view = await room.readAgent(projectId, identity, tool === 'read');
    if (!view) return fail(403, 'unverified_session');
    if (view.notMember) return fail(403, 'not_in_room');
    const { participants, projectName, selfHandle, messages } = view;
    let result;
    if (tool === 'read') {
      const { limit = 15, sinceSeq } = args;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50
          || (sinceSeq !== undefined && (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0))) return fail(400, 'invalid_range');
      const selected = sinceSeq === undefined ? messages.slice(-limit) : messages.filter((m) => m.seq > sinceSeq).slice(0, limit);
      result = {
        projectName, selfHandle, messages: selected,
        participants: await Promise.all(participants.map(async (p) => {
          const stats = await summary(p.workingDirectory, p.sessionId, { branch: true });
          return { handle: p.handle, label: p.label, status: p.status, branch: stats.branch ?? null, changedFiles: stats.files ?? null };
        })),
      };
    } else if (tool === 'context') {
      const { targetHandle, scope = 'session', path = null, includePatch = true } = args;
      if (typeof targetHandle !== 'string' || !HANDLE.test(targetHandle) || !SCOPES.has(scope)
          || (path !== null && !isRelativePath(path)) || typeof includePatch !== 'boolean') return fail(400, 'invalid_context');
      const handle = targetHandle.toLowerCase().replace(/^@/, '');
      const target = participants.find((p) => p.handle === handle);
      if (!target) return fail(404, 'unknown_participant');
      result = await reviewForRoom(review, target, { scope, path, includePatch });
    } else {
      const { body, kind = 'update', mentions = [], relatedFiles = [] } = args;
      if (typeof body !== 'string' || body.length < 1 || body.length > 8000
          || !validList(mentions, (item) => typeof item === 'string' && HANDLE.test(item))
          || !validList(relatedFiles, isRelativePath)) return fail(400, 'invalid_post');
      const handles = [...new Set(mentions.map((item) => item.toLowerCase().replace(/^@/, '')))];
      const targets = handles.map((handle) => participants.find((p) => p.handle === handle));
      if (targets.includes(undefined)) return fail(404, 'unknown_participant');
      const post = await room.postAgent({
        projectId, body, targetSessionIds: targets.map((p) => p.sessionId), contextSessionIds: [],
      }, identity, kind, [...new Set(relatedFiles)]);
      if (!post.ok) return fail(post.error === 'invalid_author' ? 403 : 400, post.error || 'invalid_post');
      const { message } = post;
      result = { ok: true, messageId: message.id, seq: message.seq, queuedMentions: message.mentions };
    }
    if (!await room.markMcpSeen(projectId, identity)) return fail(403, 'unverified_session');
    return ok(result);
  };
}

module.exports = { createRoomToolHandler, reviewForRoom };
