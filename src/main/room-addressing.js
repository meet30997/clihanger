'use strict';

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** The handles members had before ADR-129: numbered by list order, renumbered on every change. */
function legacyHandles(rows) {
  const counts = new Map();
  for (const row of rows) {
    const key = row.agentId.toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const used = new Set(counts.keys());
  const indexes = new Map();
  return rows.map((row) => {
    const key = row.agentId.toLowerCase();
    if (counts.get(key) === 1) return key;
    let index = indexes.get(key) || 1;
    while (used.has(key + '-' + index)) index++;
    indexes.set(key, index + 1);
    used.add(key + '-' + index);
    return key + '-' + index;
  });
}

/**
 * Give each Room member without one a handle it keeps (ADR-129). A handle is
 * never renumbered and never reused in its project: the first of an agent is
 * `@agent`, later ones `@agent-2`, `@agent-3`, counted by `roomHandleCounts`.
 * Members from before stored handles keep the handle they were shown.
 * Mutates `state`; returns true when anything changed.
 */
function assignRoomHandles(state) {
  let changed = false;
  for (const project of state.projects) {
    const sessions = state.sessions.filter((s) => s.projectId === project.id);
    const fresh = sessions.filter((s) => s.inRoom && !s.roomHandle && typeof s.agentId === 'string');
    if (!fresh.length) continue;
    changed = true;
    const counts = project.roomHandleCounts || (project.roomHandleCounts = {});
    const taken = new Set(sessions.map((s) => s.roomHandle).filter(Boolean));
    if (!taken.size && !Object.keys(counts).length) {
      legacyHandles(fresh).forEach((handle, i) => {
        const key = fresh[i].agentId.toLowerCase();
        const n = handle === key ? 1 : Number(handle.slice(key.length + 1));
        counts[key] = Math.max(counts[key] || 0, n);
        fresh[i].roomHandle = handle;
      });
      continue;
    }
    for (const session of fresh) {
      const key = session.agentId.toLowerCase();
      let n = counts[key] || 0;
      let handle;
      do { n++; handle = n === 1 ? key : key + '-' + n; } while (taken.has(handle));
      counts[key] = n;
      taken.add(handle);
      session.roomHandle = handle;
    }
  }
  return changed;
}

function getParticipants(project, sessions, agents, getStatus) {
  const rows = sessions.filter((session) => session.inRoom && session.projectId === project.id
    && Object.hasOwn(agents, session.agentId) && agents[session.agentId].kind !== 'shell');
  const fallback = legacyHandles(rows);
  return rows.map((session, i) => {
    const { id, agentId, title, note, worktreePath, launchPath } = session;
    const key = agentId.toLowerCase();
    const handle = session.roomHandle || fallback[i];
    const alias = title && slug(title);
    const details = getStatus(id);
    return {
      sessionId: id, agentId, handle, label: agents[agentId].label,
      title: title || null, note: note || null, workingDirectory: worktreePath || launchPath || project.path,
      worktreePath: worktreePath || null, status: session.pending ? 'parked' : details?.status || 'unknown',
      promptKind: session.pending ? null : details?.promptKind || null, stale: !!details?.stale,
      aliases: [...new Set([key, agents[agentId].label.toLowerCase().trim(),
        agents[agentId].label.toLowerCase().trim().split(/\s+/)[0], alias && key + '-' + alias].filter(Boolean))],
    };
  });
}

function resolveAddresses(participants, body, targetIds, contextIds) {
  const target = new Set(targetIds || []);
  const context = new Set(contextIds || []);
  const ambiguity = [];
  const unresolved = [];
  const lookup = new Map();
  for (const participant of participants) {
    for (const name of new Set([participant.handle, ...participant.aliases])) {
      if (!lookup.has(name)) lookup.set(name, []);
      lookup.get(name).push(participant);
    }
  }
  // A member's own handle outranks another member's alias: with @claude and
  // @claude-2 in the Room, "@claude" means the one shown as @claude.
  const byHandle = new Map(participants.map((participant) => [participant.handle, participant]));
  const matchesFor = (name) => (byHandle.has(name) ? [byHandle.get(name)] : lookup.get(name) || []);

  // Longer aliases take precedence for a greeting or a context reference.
  function contextualLookup(text, contextReference) {
    const normalized = text.toLowerCase();
    return [...lookup.keys()].sort((a, b) => b.length - a.length).find((name) => {
      if (!normalized.startsWith(name)) return false;
      const tail = normalized.slice(name.length);
      return contextReference ? !/^[\p{L}\p{N}-]/u.test(tail) : /^\s*(?:[,:—]|-(?=\s))/.test(tail);
    });
  }

  function resolve(name, kind) {
    const matches = matchesFor(name);
    const ids = kind === 'target' ? target : context;
    if (matches.length === 1) ids.add(matches[0].sessionId);
    if (matches.length > 1) {
      if (!ambiguity.some((item) => item.token === name && item.kind === kind)) {
        ambiguity.push({ token: name, kind, options: matches.map(toMention) });
      }
    }
  }

  // An explicit choice from the disambiguation UI is authoritative for that role.
  if (targetIds === undefined) {
    const leading = body.trimStart();
    const greeting = leading.replace(/^(?:hey|hi|ok|okay|yo)\s+/i, '');
    const name = contextualLookup(greeting, false) || contextualLookup(leading, false);
    if (name) resolve(name, 'target');
  }
  // A typed mention that reaches nobody, or that an explicit list leaves out,
  // is reported so the sender can fix it or confirm it as plain text.
  const flag = (token, kind, reason) => {
    if (!unresolved.some((item) => item.token === token && item.kind === kind)) unresolved.push({ token, kind, reason });
  };
  for (const match of body.matchAll(/(?<![\p{L}\p{N}_.@-])@([\p{L}\p{N}-]+)/gu)) {
    const isContext = /\b(?:by|from)\s+$/i.test(body.slice(0, match.index));
    const kind = isContext ? 'context' : 'target';
    const token = match[1].toLowerCase();
    const matches = matchesFor(token);
    if (!matches.length) { flag(token, kind, 'unknown'); continue; }
    const explicit = isContext ? contextIds : targetIds;
    if (explicit !== undefined) {
      if (!matches.some((p) => explicit.includes(p.sessionId))) flag(token, kind, 'not_selected');
      continue;
    }
    resolve(token, kind);
  }
  if (contextIds === undefined) {
    for (const match of body.matchAll(/\b(?:by|from)\s+(?!@)/gi)) {
      const name = contextualLookup(body.slice(match.index + match[0].length), true);
      if (name) resolve(name, 'context');
    }
    for (const id of target) context.delete(id);
  }

  const byId = new Map(participants.map((participant) => [participant.sessionId, participant]));
  const targets = [...target].map((id) => byId.get(id));
  const references = [...context].map((id) => byId.get(id));
  if ([...targets, ...references].includes(undefined)) throw new Error('unknown_participant');
  return { targets, references, ambiguity, unresolved };
}

function toMention(participant) {
  return { handle: participant.handle, sessionId: participant.sessionId };
}

module.exports = { getParticipants, assignRoomHandles, resolveAddresses, toMention };
