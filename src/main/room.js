'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { createRoomLog, isProjectId, FINAL_STATES } = require('./room-log');
const { getParticipants, resolveAddresses, toMention } = require('./room-addressing');

const MAX_AUTO_HOPS = 3;
const FLUSH_DELAY_MS = 400;
const MAX_BODY_LENGTH = 8000;
// CLIs replace a longer paste with a placeholder, which the draft check cannot verify.
const PROMPT_REPLY_BUDGET = 700;
const MIN_REPLY_LENGTH = 120;
const COLLISION_POLICIES = new Set(['ask', 'queue', 'anyway']);
const CONTEXT_SCOPES = new Set(['session', 'uncommitted', 'turn', 'branch']);
const AGENT_KINDS = new Set(['update', 'review', 'question', 'blocker']);
// Failures where Enter may or may not have reached the agent. The user settles them.
const NEEDS_REVIEW = new Set(['draft_review', 'delivery_outcome_unknown']);
const CONTROL_CHARACTERS = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/gu;

const isReady = (details) => details && !details.stale &&
  (details.status === 'idle' || (details.status === 'needs_input' && details.promptKind === 'reply'));
const metaRecord = (meta) => ({ type: 'meta', meta });
const deliveryRecord = (message, delivery, patch) => ({
  type: 'delivery', messageId: message.id, sessionId: delivery.sessionId, patch,
});

function publicMessage(message) {
  return { ...message, deliveries: message.deliveries.map(({ collisionPolicy, approved, structuredReply, review, ...delivery }) => delivery) };
}

function unreadCount(room) {
  let count = 0;
  for (const { author, seq } of room.messages.values()) {
    if (author.kind !== 'user' && seq > room.meta.lastReadSeq) count++;
  }
  return count;
}

function validateSend(request) {
  if (typeof request.body !== 'string') throw new Error('invalid_body');
  const body = request.body.replace(/\r\n/g, '\n').trim();
  // Newlines are sent inside bracketed paste. Never feed terminal control bytes.
  if (!body || body.length > MAX_BODY_LENGTH || /[\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(body)) {
    throw new Error('invalid_body');
  }
  for (const ids of [request.targetSessionIds, request.contextSessionIds]) {
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > 256 ||
        ids.some((id) => typeof id !== 'string' || id.length > 128))) {
      throw new Error('invalid_participants');
    }
  }
  if (request.contextScope !== undefined && !CONTEXT_SCOPES.has(request.contextScope)) throw new Error('invalid_scope');
  if (request.collisionPolicy !== undefined && !COLLISION_POLICIES.has(request.collisionPolicy)) throw new Error('invalid_collision_policy');
  if (request.preview !== undefined && typeof request.preview !== 'boolean') throw new Error('invalid_preview');
  if (request.acceptUnresolved !== undefined && typeof request.acceptUnresolved !== 'boolean') throw new Error('invalid_unresolved');
  return body;
}

const inline = (value, limit) => value.replace(CONTROL_CHARACTERS, '').replace(/\s+/gu, ' ').slice(0, limit);
const diffCounts = ({ files, added, removed }) => `${files} files, +${added} −${removed}`;

/** Other agents' latest replies that this target has not been given yet. */
/**
 * Up to three teammates' latest replies for a user prompt. Only current Room
 * members are quoted: a departed session's reply is stale and cannot be
 * followed up, and it would spend the shared prompt budget.
 */
function repliesFor(room, message, sessionId, members) {
  if (message.author.kind !== 'user') return [];
  const refs = new Set(message.contextRefs.map((ref) => ref.sessionId));
  const earlier = [...room.messages.values()].filter((m) => m.seq < message.seq);
  const seen = earlier.findLast((m) => m.deliveries.some((d) =>
    d.sessionId === sessionId && (d.state === 'delivered' || d.state === 'completed')))?.seq ?? -1;
  const replies = new Map();
  for (const m of earlier.reverse()) {
    const completion = m.messageKind === 'completion';
    const author = completion ? m.replyTo?.sessionId : m.author.kind === 'agent' ? m.author.sessionId : null;
    const text = completion ? m.completion?.tailExcerpt : m.body;
    if (!author || !text || author === sessionId || replies.has(author) || !members.has(author)) continue;
    if (refs.size ? !refs.has(author) : m.seq < seen) continue;
    const prompt = completion && room.messages.get(m.replyTo.messageId);
    const handle = completion ? prompt?.deliveries.find((d) => d.sessionId === author)?.handle : m.author.handle;
    replies.set(author, { name: handle ? '@' + handle : 'a teammate', text, completion });
    if (replies.size === 3) break;
  }
  return [...replies.values()];
}

function replyLine(replies, budget) {
  const limit = Math.floor(budget / replies.length) - 60;
  if (!replies.length || limit < MIN_REPLY_LENGTH) return { line: null, quotes: [] };
  const quotes = [];
  const line = replies.map(({ name, text, completion }) => {
    const flat = [...inline(text.replace(/[\u200b-\u200f\u2060\ufe00-\ufe0f\u2500-\u259f]/gu, ''), Infinity).trim()
      .replace(/^…\s*/u, '')];
    const shortened = flat.length > limit;
    quotes.push({ name, source: completion ? 'terminal' : 'reply', shortened });
    if (!shortened) return `Latest reply from ${name}: "${flat.join('')}"`;
    // A terminal excerpt ends with the conclusion; a posted reply starts with it.
    const cut = completion ? '…' + flat.slice(-limit).join('').replace(/^\S*\s/u, '') : flat.slice(0, limit).join('').trimEnd() + '…';
    return `${completion ? 'End of the latest' : 'Latest'} reply from ${name}: "${cut}"`;
  }).join(' ');
  return { line, quotes };
}

/**
 * The prompt one recipient is sent, and what went into it. Delivery uses `text`;
 * a preview shows the rest so the user can see what reaches each agent (audit F8).
 */
function assemblePrompt(message, delivery, mcpConnected, replies = []) {
  const lines = [`[Team Room #${message.seq} from ${inline(message.author.label, 120)} → @${delivery.handle}] ${message.body}`];
  const refs = message.contextRefs;
  if (mcpConnected) {
    const context = refs.map((ref) => `@${ref.handle}`).join(', ');
    const attached = context ? ` Context attached from ${context} in this Room.` : '';
    lines.push(`Use room_read to read the Room, room_context for teammate changes, and room_post to reply.${attached}`);
  } else {
    for (const ref of refs.slice(0, 8)) {
      const directory = inline(ref.workingDirectory || 'unavailable', 300);
      const stats = ref.summary ? diffCounts(ref.summary) : 'changes unavailable';
      const names = ref.files?.map((file) => `${inline(file.path, 160)} [${file.status}]`).join(', ');
      lines.push(`Context from @${ref.handle} (${directory}, ${ref.scope} comparison): ${stats}${names ? ` — ${names}` : ''}.`);
    }
    if (refs.length > 8) lines.push(`+${refs.length - 8} more Room context references.`);
  }
  const { line, quotes } = replyLine(replies, PROMPT_REPLY_BUDGET - lines.join('\n').length);
  if (line) lines.push(line);
  const text = lines.join('\n');
  return {
    text,
    // 'mcp': the agent is told to fetch live changes itself; 'summary': only counts and file names are in the prompt.
    context: refs.length ? (mcpConnected ? 'mcp' : 'summary') : 'none',
    omittedContext: mcpConnected ? 0 : Math.max(0, refs.length - 8),
    omittedFiles: mcpConnected ? 0 : refs.slice(0, 8).reduce((sum, ref) =>
      sum + Math.max(0, (ref.summary?.files ?? 0) - (ref.files?.length ?? 0)), 0),
    quotes,
    omittedQuotes: replies.length - quotes.length,
    // The CLI may collapse a longer paste into a placeholder, and the draft check then holds it (ADR-125).
    mayCollapse: text.length > PROMPT_REPLY_BUDGET,
  };
}

const promptText = (...args) => assemblePrompt(...args).text;

function createRoom({
  directory, getState, getAgents, getStatus, startSession, inspectPrompt, pastePrompt,
  openTerminal, emitUpdate, onSubmit, onError, getContext, beforeSubmit, getTurnSummary,
  getTurnExcerpt = () => null, refreshStatus = () => {},
}) {
  const log = createRoomLog(directory);
  const locks = new Map();
  const loaded = new Set();
  const active = new Set();
  const timers = new Map();
  const observations = new Map();
  const injecting = new Map();
  const continuations = new Set();
  const removing = new Set();
  const clearing = new Map();
  const mcpSeen = new Map();
  // Start of the latest status poll that saw an active-turn footer in each session.
  const turnSeen = new Map();
  let quitting = false;

  function projectState(projectId) {
    if (!isProjectId(projectId)) throw new Error('unknown_project');
    const state = getState();
    const project = state.projects.find((row) => row.id === projectId);
    if (!project) throw new Error('unknown_project');
    return { state, project };
  }

  function serialize(projectId, work) {
    const result = (locks.get(projectId) || Promise.resolve()).then(work);
    const settled = result.catch(() => {});
    locks.set(projectId, settled);
    settled.then(() => {
      if (locks.get(projectId) === settled) locks.delete(projectId);
    });
    return result;
  }

  function load(projectId) {
    const room = log.load(projectId);
    loaded.add(projectId);
    return room;
  }

  function publish(projectId, reason, room, extra = {}) {
    emitUpdate({ projectId, reason, unreadCount: unreadCount(room), ...extra });
  }

  function updateActivity(projectId, room) {
    const any = [...room.messages.values()].some((m) => m.deliveries.some((d) => !FINAL_STATES.has(d.state)));
    if (any) active.add(projectId);
    else active.delete(projectId);
  }

  function mutate(projectId, room, message, delivery, patch, meta) {
    if (!meta && Object.entries(patch).every(([key, value]) => delivery[key] === value)) return room;
    const records = [deliveryRecord(message, delivery, patch)];
    if (meta) records.push(metaRecord(meta));
    const next = log.commit(projectId, room, records, { preserveId: message.id });
    updateActivity(projectId, next);
    publish(projectId, 'delivery', next, { message: publicMessage(next.messages.get(message.id)) });
    return next;
  }

  function participantsFor(project, state) {
    const launches = new Map(state.sessions.map((session) => [session.id, session]));
    return getParticipants(project, state.sessions, getAgents(), getStatus).map((participant) => ({
      ...participant, mcpConnected: ['parked', 'gone', 'exited'].includes(participant.status) ? false :
        sameLaunch(launches.get(participant.sessionId), mcpSeen.get(participant.sessionId)),
    }));
  }

  function sameLaunch(session, identity) {
    return !!(session?.tmuxName && !session.pending && identity && session.id === identity.sessionId &&
      session.tmuxName === identity.tmuxName && session.createdAt === identity.launchTime);
  }

  function findCaller(state, projectId, identity) {
    return state.sessions.find((row) => row.projectId === projectId && sameLaunch(row, identity));
  }

  function readAgent(projectId, identity, includeMessages) {
    return serialize(projectId, () => {
      const { project, state } = projectState(projectId);
      if (quitting || removing.has(projectId) || !findCaller(state, projectId, identity)) return null;
      const participants = participantsFor(project, state);
      const actor = participants.find((p) => p.sessionId === identity.sessionId);
      if (!actor) return { notMember: true };
      if (['parked', 'gone', 'exited'].includes(actor.status)) return null;
      return {
        projectName: project.name, selfHandle: actor.handle, participants,
        messages: includeMessages ? [...load(projectId).messages.values()].map(publicMessage) : [],
      };
    });
  }

  function markMcpSeen(projectId, identity) {
    return serialize(projectId, () => {
      const { project, state } = projectState(projectId);
      const session = findCaller(state, projectId, identity);
      if (quitting || removing.has(projectId) || !session) return false;
      if (!sameLaunch(session, mcpSeen.get(session.id))) {
        mcpSeen.set(session.id, identity);
        publish(projectId, 'participants', load(projectId), { participants: participantsFor(project, state) });
      }
      return true;
    });
  }

  function resolvedDirectory(directoryPath) {
    if (!directoryPath) return null;
    try { return fs.realpathSync.native(directoryPath); }
    catch { return path.resolve(directoryPath); }
  }

  function collisionsFor(target, participants, room) {
    const directoryPath = resolvedDirectory(target.workingDirectory);
    if (!directoryPath) return [];
    const working = new Set();
    for (const message of room.messages.values()) {
      for (const delivery of message.deliveries) {
        if (delivery.state === 'delivered') working.add(delivery.sessionId);
      }
    }
    return participants.filter((other) => other.sessionId !== target.sessionId
      && (other.status === 'working' || working.has(other.sessionId) || (other.stale && other.status !== 'parked'))
      && resolvedDirectory(other.workingDirectory) === directoryPath);
  }

  function eligibility(target, details) {
    if (!target) return { state: 'failed', reason: 'target_gone' };
    if (target.status === 'parked') return { state: 'parked_target', reason: 'target_parked' };
    if (details?.status === 'gone') return { state: 'failed', reason: 'target_gone' };
    if (details?.status === 'exited' && !details.stale) return { state: 'failed', reason: 'exited_target' };
    if (!details?.stale && details?.status === 'needs_input' && details.promptKind !== 'reply') {
      return { state: 'blocked_approval', reason: 'approval' };
    }
    if (!isReady(details)) return { state: 'queued', reason: details?.stale ? 'observation_unavailable' : 'target_busy' };
    return null;
  }

  async function dispatch(projectId, room, message, delivery, target, participants) {
    const agentHandoff = message.author.kind === 'agent';
    if (agentHandoff && room.meta.routingMode === 'human' && !delivery.approved) {
      return mutate(projectId, room, message, delivery, { state: 'pending_approval', reason: 'human_gate' });
    }
    const atLimit = agentHandoff && room.meta.routingMode === 'auto' && room.meta.autoHopCount >= MAX_AUTO_HOPS;
    if (atLimit && !continuations.has(projectId)) {
      return mutate(projectId, room, message, delivery, { state: 'pending_approval', reason: 'hop_limit' });
    }
    const issue = eligibility(target, getStatus(delivery.sessionId));
    if (issue) {
      // Until it can take a prompt, a session woken for this message is starting.
      if (issue.reason === 'target_busy' && delivery.reason === 'target_starting') return room;
      return mutate(projectId, room, message, delivery, issue);
    }
    if (delivery.collisionPolicy !== 'anyway' && collisionsFor(target, participants, room).length) {
      return mutate(projectId, room, message, delivery, {
        state: 'queued', reason: 'shared_directory',
      });
    }
    const { state } = projectState(projectId);
    const session = state.sessions.find((row) => row.id === delivery.sessionId);
    if (!session?.tmuxName) return mutate(projectId, room, message, delivery, { state: 'failed', reason: 'target_gone' });

    const precheck = await inspectPrompt(session).catch(() => ({ state: 'unknown' }));
    // A shell in the pane can be a launch that has not finished. The status poll
    // decides when the agent has exited, and eligibility() fails it then.
    if (precheck.state === 'approval') return mutate(projectId, room, message, delivery, { state: 'blocked_approval', reason: 'approval' });
    if (precheck.state !== 'ready' && precheck.state !== 'copy_mode') {
      return mutate(projectId, room, message, delivery, { state: 'queued', reason: 'composer_unverified' });
    }

    // Persist the intent before sending any input. The project lock reserves
    // both the target slot and the handoff allowance during the settle window.
    room = mutate(projectId, room, message, delivery, { state: 'injecting', reason: null });
    delivery = room.messages.get(message.id).deliveries.find((d) => d.sessionId === delivery.sessionId);
    const interaction = { changed: false };
    injecting.set(session.id, interaction);
    let refused = null;
    const refuse = (cause) => { refused = cause; return false; };
    // After the paste, our own draft can read as new output, so a status of
    // 'working' proves nothing. The draft check then inspects the screen itself.
    const isEligible = (pasted = false) => {
      if (quitting || removing.has(projectId)) return false;
      if (interaction.changed) return refuse('user_input');
      const details = getStatus(session.id);
      if (!isReady(details) && !(pasted && details?.status === 'working' && !details.stale)) return refuse(`status_${details?.stale ? 'stale' : details?.status}`);
      const fresh = projectState(projectId);
      const live = fresh.state.sessions.find((row) => row.id === session.id && row.projectId === projectId);
      if (!live || live.pending || live.tmuxName !== session.tmuxName || live.agentId !== session.agentId) return refuse('session_changed');
      const peers = participantsFor(fresh.project, fresh.state);
      const recipient = peers.find((p) => p.sessionId === session.id);
      return recipient && (delivery.collisionPolicy === 'anyway' || !collisionsFor(recipient, peers, room).length);
    };
    let result;
    try {
      await beforeSubmit(session, target);
      result = await pastePrompt(session, promptText(message, delivery, target.mcpConnected,
        repliesFor(room, message, session.id, new Set(participants.map((p) => p.sessionId)))), isEligible);
    } catch (err) {
      onError(err);
      result = { state: 'failed', reason: 'delivery_outcome_unknown' };
    } finally {
      injecting.delete(session.id);
    }
    if (result.state === 'submitted') {
      // Hold the target slot through an observation that started after Enter.
      const meta = agentHandoff ? { autoHopCount: room.meta.autoHopCount + 1 } : null;
      if (atLimit) continuations.delete(projectId);
      const next = mutate(projectId, room, message, delivery, {
        state: 'delivered', reason: null, deliveredAt: Date.now(),
      }, meta);
      onSubmit(session);
      return next;
    }
    if (result.state === 'held') {
      if (quitting || removing.has(projectId)) {
        return mutate(projectId, room, message, delivery, {
          state: 'cancelled', reason: quitting ? 'app_quit' : 'project_removed',
        });
      }
      const fresh = projectState(projectId);
      const peers = participantsFor(fresh.project, fresh.state);
      const recipient = peers.find((p) => p.sessionId === session.id);
      const currentIssue = eligibility(recipient, getStatus(session.id));
      const collision = recipient && delivery.collisionPolicy !== 'anyway' && collisionsFor(recipient, peers, room).length;
      return mutate(projectId, room, message, delivery, currentIssue || {
        state: result.reason === 'approval' ? 'blocked_approval' : 'queued',
        reason: collision ? 'shared_directory' : result.reason,
      });
    }
    // Kept in the private log only: which check stopped the submission.
    const review = result.review
      ? { review: result.review.cause === 'ineligible' && refused ? { cause: refused } : result.review } : {};
    return mutate(projectId, room, message, delivery, { state: 'failed', reason: result.reason, ...review });
  }

  /**
   * A return to the prompt completes a turn only with evidence that the turn ran:
   * a linked reply, an active-turn footer seen after Enter, changed files, or
   * output below this prompt. A bare screen change is not evidence: submitting
   * the prompt alone causes one. Without any, the delivery stays open as `reply_unconfirmed`
   * and keeps holding this recipient's later prompts until the user reviews it.
   */
  async function complete(projectId, room, message, delivery, participant, session) {
    const patch = { state: 'completed', reason: null };
    if (delivery.structuredReply) return mutate(projectId, room, message, delivery, patch);

    const [summary, captured] = await Promise.all([
      getTurnSummary(participant),
      Promise.resolve(getTurnExcerpt(session, message.seq)).catch(() => null),
    ]);
    if (quitting || removing.has(projectId) || clearing.has(projectId)) return room;
    const excerpt = typeof captured === 'string' && captured.trim() ? captured : null;
    if (!excerpt && !summary?.files && !(turnSeen.get(delivery.sessionId) > delivery.deliveredAt)) {
      return mutate(projectId, room, message, delivery, { reason: 'reply_unconfirmed' });
    }
    const body = `${participant.label} finished turn`;
    const replyTo = { messageId: message.id, sessionId: delivery.sessionId };
    const actionKinds = summary?.files ? ['open-terminal', 'open-changes'] : ['open-terminal'];
    const card = {
      id: 'm_' + randomUUID(), seq: room.meta.nextSeq, projectId, createdAt: Date.now(),
      author: { kind: 'system', handle: 'room', label: 'Team Room', sessionId: null, agentId: null },
      body, messageKind: 'completion', mentions: [], contextRefs: [], autoHop: 0, deliveries: [], replyTo,
      completion: {
        summary, tailExcerpt: excerpt,
        actions: actionKinds.map((kind) => ({ kind, sessionId: delivery.sessionId })),
      },
    };
    const next = log.commit(projectId, room, [deliveryRecord(message, delivery, patch), { type: 'message', message: card }], {
      preserveId: card.id,
    });
    updateActivity(projectId, next);
    const updated = next.messages.get(message.id);
    if (updated) publish(projectId, 'delivery', next, { message: publicMessage(updated) });
    publish(projectId, 'message', next, { message: publicMessage(card) });
    return next;
  }

  async function flush(projectId, onlySessions) {
    let room = load(projectId);
    const attempted = new Set();
    // An older human-gated handoff may have been approved while a later
    // delivery is running. Release all established slots before walking FIFO.
    for (const original of room.messages.values()) {
      for (const delivery of original.deliveries) {
        const { sessionId } = delivery;
        if (quitting || removing.has(projectId) || clearing.has(projectId)) return room;
        if (delivery.state !== 'delivered') continue;
        const { project, state } = projectState(projectId);
        const participant = participantsFor(project, state).find((p) => p.sessionId === sessionId);
        const issue = eligibility(participant, getStatus(sessionId));
        if (issue?.state === 'failed') {
          room = mutate(projectId, room, original, delivery, issue);
          continue;
        }
        const recheck = delivery.reason !== 'reply_unconfirmed' || turnSeen.get(sessionId) > delivery.deliveredAt;
        if (!issue && recheck && observations.get(sessionId) > delivery.deliveredAt) {
          const session = state.sessions.find((s) => s.id === sessionId);
          const live = await inspectPrompt(session).catch(() => ({ state: 'unknown' }));
          if (live.state === 'ready' && isReady(getStatus(sessionId))) {
            room = await complete(projectId, room, original, delivery, participant, session);
            const after = room.messages.get(original.id)?.deliveries.find((d) => d.sessionId === sessionId);
            if (after?.state !== 'delivered') continue;
          }
        }
        attempted.add(sessionId);
      }
    }
    for (const original of room.messages.values()) {
      for (const { sessionId } of original.deliveries) {
        if (quitting || removing.has(projectId) || clearing.has(projectId)) return room;
        if (attempted.has(sessionId) || (onlySessions && !onlySessions.has(sessionId))) continue;
        const message = room.messages.get(original.id);
        const delivery = message?.deliveries.find((d) => d.sessionId === sessionId);
        if (!delivery || FINAL_STATES.has(delivery.state)) continue;
        // Unapproved handoffs do not hold up later human prompts.
        if (delivery.state === 'pending_approval' && message.author.kind === 'agent'
            && ((room.meta.routingMode === 'human' && !delivery.approved) ||
                (room.meta.routingMode === 'auto' && room.meta.autoHopCount >= MAX_AUTO_HOPS && !continuations.has(projectId)))) {
          continue;
        }

        const { project, state } = projectState(projectId);
        const participants = participantsFor(project, state);
        const target = participants.find((p) => p.sessionId === sessionId);
        if (delivery.state !== 'injecting') {
          room = await dispatch(projectId, room, message, delivery, target, participants);
        }
        const current = room.messages.get(message.id)?.deliveries.find((d) => d.sessionId === sessionId);
        if (current && !FINAL_STATES.has(current.state) && current.state !== 'pending_approval') attempted.add(sessionId);
      }
    }
    return room;
  }

  function schedule(projectId) {
    if (quitting || removing.has(projectId) || timers.has(projectId) || !active.has(projectId)) return;
    timers.set(projectId, setTimeout(() => {
      timers.delete(projectId);
      serialize(projectId, () => {
        if (!quitting && !removing.has(projectId) && active.has(projectId)) return flush(projectId);
      }).catch(onError);
    }, FLUSH_DELAY_MS));
  }

  function get({ projectId, limit = 200 }) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000) throw new Error('invalid_limit');
    return serialize(projectId, () => {
      const { project, state } = projectState(projectId);
      const room = load(projectId);
      return {
        projectId, routingMode: room.meta.routingMode, autoHopCount: room.meta.autoHopCount, maxAutoHops: MAX_AUTO_HOPS,
        participants: participantsFor(project, state), messages: [...room.messages.values()].slice(-limit).map(publicMessage),
        unreadCount: unreadCount(room),
      };
    });
  }

  function send(request, identity, messageKind = 'prompt', relatedFiles = []) {
    const { projectId } = request;
    return serialize(projectId, async () => {
      if (quitting || removing.has(projectId)) throw new Error('room_unavailable');
      const body = validateSend(request);
      const { project, state } = projectState(projectId);
      const participants = participantsFor(project, state);
      const actor = identity && participants.find((p) => p.sessionId === identity.sessionId);
      if (identity) {
        if (!findCaller(state, projectId, identity) || !actor || ['parked', 'exited', 'gone'].includes(actor.status)) {
          throw new Error('invalid_author');
        }
        if (!AGENT_KINDS.has(messageKind)) throw new Error('invalid_kind');
      }
      const { targets, references, ambiguity, unresolved } = resolveAddresses(participants, body, request.targetSessionIds, request.contextSessionIds);
      if (ambiguity.length) return { ok: false, ambiguity, ...(unresolved.length ? { unresolved } : {}) };
      if (actor && targets.some((p) => p.sessionId === actor.sessionId)) throw new Error('self_handoff');
      // A preview may use the cached active state, but does not create or repair a log.
      const room = request.preview && !loaded.has(projectId) ? { messages: new Map() } : load(projectId);
      const collision = targets.flatMap((p) => {
        const blockers = collisionsFor(p, participants, room);
        return blockers.length ? [{ sessionId: p.sessionId, blockers: blockers.map(toMention) }] : [];
      });
      const mentions = targets.map(toMention);
      const contextRefs = await Promise.all(references.map(async (p) => {
        const { scope, counts: summary, files } = await getContext(p, request.contextScope || 'session');
        return {
          ...toMention(p), label: p.label, workingDirectory: p.workingDirectory, worktreePath: p.worktreePath,
          note: p.note, scope, summary,
          files: files.slice(0, 8).map(({ path: file, status }) => ({ path: file, status })),
        };
      }));
      if (request.preview) {
        // Assembled now, exactly as dispatch would; dispatch assembles again, so a reply
        // posted or an MCP connection made in between still changes what is sent.
        const draft = { seq: room.meta?.nextSeq ?? 1, author: { kind: 'user', label: 'You' }, body, contextRefs };
        const members = new Set(participants.map((p) => p.sessionId));
        const prompts = targets.map((p) => {
          const { text, ...details } = assemblePrompt(draft, toMention(p), p.mcpConnected, repliesFor(room, draft, p.sessionId, members));
          return { sessionId: p.sessionId, handle: p.handle, text, length: text.length, mcpConnected: p.mcpConnected, ...details };
        });
        return { ok: true, preview: { mentions, contextRefs, prompts }, ...(collision.length ? { collision } : {}),
          ...(unresolved.length ? { unresolved } : {}) };
      }
      // Agents post through MCP; only the user is asked to confirm a stray mention.
      if (!actor && unresolved.length && !request.acceptUnresolved) return { ok: false, unresolved };
      if (!actor && !targets.length) return { ok: false, error: 'no_recipients' };
      const collisionPolicy = request.collisionPolicy || 'anyway';
      if (!actor && collision.length && collisionPolicy === 'ask') return { ok: false, collision };

      const now = Date.now();
      const message = {
        id: 'm_' + randomUUID(), seq: room.meta.nextSeq, projectId, createdAt: now,
        author: actor ? { kind: 'agent', ...toMention(actor), agentId: actor.agentId, label: actor.label }
          : { kind: 'user', sessionId: null, agentId: null, handle: 'you', label: 'You' },
        body, messageKind, mentions, contextRefs, autoHop: actor ? room.meta.autoHopCount : 0,
        deliveries: mentions.map((mention) => ({
          ...mention, state: 'queued', reason: null, queuedAt: now, deliveredAt: null, collisionPolicy,
        })),
      };
      const records = [{ type: 'message', message }];
      if (actor) {
        if (relatedFiles.length) message.relatedFiles = relatedFiles;
        for (const prompt of room.messages.values()) {
          const activeDelivery = prompt.deliveries.find((d) => d.sessionId === actor.sessionId && d.state === 'delivered');
          if (!activeDelivery) continue;
          message.replyTo = { messageId: prompt.id, sessionId: actor.sessionId };
          if (!activeDelivery.structuredReply) {
            records.push(deliveryRecord(prompt, activeDelivery, { structuredReply: true }));
          }
          break;
        }
      } else {
        records.push(metaRecord({ autoHopCount: 0 }));
      }
      let next = log.commit(projectId, room, records, { preserveId: message.id });
      if (!actor) continuations.delete(projectId);
      updateActivity(projectId, next);
      publish(projectId, 'message', next, { message: publicMessage(message) });
      if (!actor && targets.length) {
        await Promise.all(targets.map((p) => Promise.resolve(refreshStatus(p.sessionId)).catch(() => {})));
        next = await flush(projectId, new Set(mentions.map((m) => m.sessionId)));
      }
      // MCP returns once the post is stored. The same coordinator flush handles
      // its approved mentions, with the active turn and handoff gates in place.
      schedule(projectId);
      return { ok: true, message: publicMessage(next.messages.get(message.id) || message) };
    }).catch((err) => ({ ok: false, error: err.message }));
  }

  function deliveryAction({ projectId, messageId, sessionId, action }) {
    return serialize(projectId, async () => {
      if (quitting || removing.has(projectId)) throw new Error('room_unavailable');
      const { project, state } = projectState(projectId);
      let room = load(projectId);
      if (action === 'continue') {
        if (room.meta.routingMode !== 'auto' || room.meta.autoHopCount < MAX_AUTO_HOPS || continuations.has(projectId) ||
            ![...room.messages.values()].some((m) => m.author.kind === 'agent' && m.deliveries.some((d) =>
              !FINAL_STATES.has(d.state) && d.state !== 'delivered' && d.state !== 'injecting'))) {
          throw new Error('no_paused_handoff');
        }
        continuations.add(projectId);
        schedule(projectId);
        return { ok: true };
      }
      if (action === 'stop') {
        room = cancelPending(projectId, room, 'handoff_stopped', (m) => m.author.kind === 'agent', { routingMode: 'human' });
        continuations.delete(projectId);
        publish(projectId, 'mode', room);
        return { ok: true };
      }
      const message = room.messages.get(messageId);
      const delivery = message?.deliveries.find((d) => d.sessionId === sessionId);
      if (!delivery) throw new Error('unknown_delivery');
      const reply = () => ({ ok: true, message: publicMessage(room.messages.get(messageId)) });
      if (action === 'open-terminal') {
        if (!participantsFor(project, state).some((p) => p.sessionId === sessionId)) throw new Error('target_gone');
        openTerminal(sessionId);
        return reply();
      }
      if (action === 'review') {
        if (delivery.state === 'delivered' && delivery.reason === 'reply_unconfirmed') {
          room = mutate(projectId, room, message, delivery, { state: 'completed', reason: 'reviewed' });
        } else if (delivery.state === 'failed' && NEEDS_REVIEW.has(delivery.reason) && !delivery.reviewed) {
          room = mutate(projectId, room, message, delivery, { reviewed: true });
        } else throw new Error('nothing_to_review');
        schedule(projectId);
        return reply();
      }
      if (action === 'retry') {
        // The same delivery is attempted again; other recipients are untouched.
        if (delivery.state !== 'failed' || !NEEDS_REVIEW.has(delivery.reason)) throw new Error('retry_unavailable');
        if (!participantsFor(project, state).some((p) => p.sessionId === sessionId)) throw new Error('target_gone');
        room = mutate(projectId, room, message, delivery, {
          state: 'queued', reason: null, deliveredAt: null, reviewed: false, review: null,
          attempts: (delivery.attempts || 1) + 1, queuedAt: Date.now(),
        });
        updateActivity(projectId, room);
        schedule(projectId);
        return reply();
      }
      if (FINAL_STATES.has(delivery.state) || delivery.state === 'delivered' || delivery.state === 'injecting') {
        throw new Error('delivery_inactive');
      }
      switch (action) {
        case 'cancel':
          room = mutate(projectId, room, message, delivery, { state: 'cancelled', reason: 'user_cancelled' });
          break;
        case 'approve':
          if (delivery.state !== 'pending_approval' || room.meta.routingMode !== 'human') throw new Error('approval_unavailable');
          room = mutate(projectId, room, message, delivery, { state: 'queued', reason: null, approved: true });
          break;
        case 'queue':
        case 'anyway':
          if (delivery.reason !== 'shared_directory') throw new Error('no_directory_collision');
          room = mutate(projectId, room, message, delivery, { collisionPolicy: action });
          break;
        case 'wake-resume':
        case 'wake-fresh':
          if (delivery.state !== 'parked_target') throw new Error('target_not_parked');
          if (!state.sessions.some((row) => row.id === sessionId && row.projectId === projectId)) throw new Error('target_gone');
          await startSession(sessionId, { resume: action === 'wake-resume' });
          room = mutate(projectId, room, message, delivery, { state: 'queued', reason: 'target_starting' });
          break;
        default:
          throw new Error('unknown_action');
      }
      schedule(projectId);
      return reply();
    }).catch((err) => ({ ok: false, error: err.message }));
  }

  /** Add or remove a Room member. Leaving settles every delivery still open for it. */
  function setMember({ projectId, sessionId, member }, save) {
    return serialize(projectId, () => {
      if (quitting || removing.has(projectId)) throw new Error('room_unavailable');
      const { state } = projectState(projectId);
      const session = state.sessions.find((row) => row.id === sessionId && row.projectId === projectId);
      if (!session) throw new Error('This session is no longer in the project.');
      const agent = getAgents()[session.agentId];
      if (member && (!agent || agent.kind === 'shell')) throw new Error('Only agent sessions can join the Team Room.');
      if (!!session.inRoom === member) return;
      const room = load(projectId);
      save(sessionId, member);
      const records = [];
      if (!member) {
        for (const message of room.messages.values()) {
          for (const delivery of message.deliveries) {
            if (delivery.sessionId !== sessionId || FINAL_STATES.has(delivery.state)) continue;
            records.push(deliveryRecord(message, delivery, { state: 'cancelled', reason: 'left_room' }));
          }
        }
      }
      if (records.length) {
        const next = log.commit(projectId, room, records);
        updateActivity(projectId, next);
        publish(projectId, 'delivery', next);
      }
      const fresh = projectState(projectId);
      publish(projectId, 'participants', load(projectId), { participants: participantsFor(fresh.project, fresh.state) });
      schedule(projectId);
    });
  }

  function setMode({ projectId, routingMode, markReadSeq }) {
    return serialize(projectId, () => {
      projectState(projectId);
      let room = load(projectId);
      const meta = {};
      if (routingMode !== undefined) {
        if (routingMode !== 'human' && routingMode !== 'auto') throw new Error('invalid_mode');
        meta.routingMode = routingMode;
      }
      if (markReadSeq !== undefined) {
        if (!Number.isSafeInteger(markReadSeq) || markReadSeq < 0) throw new Error('invalid_sequence');
        meta.lastReadSeq = Math.max(room.meta.lastReadSeq, Math.min(markReadSeq, room.meta.nextSeq - 1));
      }
      if (Object.keys(meta).length) {
        if (quitting || removing.has(projectId)) throw new Error('room_unavailable');
        room = log.commit(projectId, room, [metaRecord(meta)]);
        if (routingMode === 'human') continuations.delete(projectId);
        publish(projectId, 'mode', room);
        if (routingMode) schedule(projectId);
      }
      return { ok: true, routingMode: room.meta.routingMode, unreadCount: unreadCount(room) };
    });
  }

  function cancelPending(projectId, room, reason, filter, meta) {
    const records = meta ? [metaRecord(meta)] : [];
    for (const message of room.messages.values()) {
      if (!filter(message)) continue;
      for (const delivery of message.deliveries) {
        if (FINAL_STATES.has(delivery.state)) continue;
        if (delivery.state === 'injecting' || delivery.state === 'delivered') {
          if (reason === 'app_quit') records.push(deliveryRecord(message, delivery, { state: 'failed', reason: 'delivery_outcome_unknown' }));
          continue;
        }
        records.push(deliveryRecord(message, delivery, { state: 'cancelled', reason }));
      }
    }
    const next = log.commit(projectId, room, records);
    updateActivity(projectId, next);
    return next;
  }

  function stopTimer(projectId) {
    clearTimeout(timers.get(projectId));
    timers.delete(projectId);
    active.delete(projectId);
    continuations.delete(projectId);
  }

  async function clear(projectId) {
    const token = {};
    clearing.set(projectId, token);
    try {
      return await serialize(projectId, () => {
        if (quitting || removing.has(projectId)) throw new Error('room_unavailable');
        projectState(projectId);
        const { meta } = load(projectId);
        const room = log.clear(projectId, { routingMode: meta.routingMode, nextSeq: meta.nextSeq });
        stopTimer(projectId);
        publish(projectId, 'cleared', room);
        return { ok: true };
      });
    } finally {
      if (clearing.get(projectId) === token) clearing.delete(projectId);
    }
  }

  async function remove(projectId, removeProject) {
    if (!isProjectId(projectId)) return removeProject();
    removing.add(projectId);
    try {
      return await serialize(projectId, () => {
        const state = removeProject();
        stopTimer(projectId);
        loaded.delete(projectId);
        log.remove(projectId);
        return state;
      });
    } finally {
      removing.delete(projectId);
    }
  }

  function onParticipantsChanged(projectId) {
    if (!loaded.has(projectId) || quitting || removing.has(projectId)) return;
    serialize(projectId, () => {
      if (!loaded.has(projectId) || quitting || removing.has(projectId)) return;
      const { project, state } = projectState(projectId);
      for (const [sessionId, identity] of mcpSeen) {
        const session = state.sessions.find((row) => row.id === sessionId);
        if (!sameLaunch(session, identity) || ['gone', 'exited'].includes(getStatus(sessionId)?.status)) mcpSeen.delete(sessionId);
      }
      publish(projectId, 'participants', load(projectId), { participants: participantsFor(project, state) });
      schedule(projectId);
    }).catch(onError);
  }

  function observe(sessionId, startedAt, projectId) {
    if (!active.has(projectId)) return;
    observations.set(sessionId, startedAt);
    const details = getStatus(sessionId);
    if (details?.activeTurn && !details.stale) turnSeen.set(sessionId, startedAt);
    schedule(projectId);
  }

  function noteInteraction(sessionId) {
    const injection = injecting.get(sessionId);
    if (injection) injection.changed = true;
  }

  async function quit() {
    quitting = true;
    for (const projectId of loaded) stopTimer(projectId);
    await Promise.all([...loaded].map((projectId) => serialize(projectId, () => {
      if (loaded.has(projectId)) cancelPending(projectId, load(projectId), 'app_quit', () => true);
    }).catch(onError)));
  }

  return {
    get, send: (request) => send(request), postAgent: send, readAgent, markMcpSeen, deliveryAction, setMode, setMember, clear, remove,
    onParticipantsChanged, observe, noteInteraction, quit,
  };
}

module.exports = { createRoom };
