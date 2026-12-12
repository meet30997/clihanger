'use strict';

const teamRoom = (() => {
  const api = window.hangar;
  const content = document.querySelector('#room-template').content.firstElementChild.cloneNode(true);
  const find = (selector) => content.querySelector(selector);
  const stream = find('.room-stream');
  const log = find('.room-log');
  const editor = find('textarea');
  const suggestions = find('#room-suggestions');
  const targetPicker = find('.room-target-picker');
  const diffPicker = find('.room-diff-picker');
  const pickerMenu = find('#room-participant-picker');
  const addTrigger = find('.room-add');
  const addMenu = find('#room-add-menu');
  const notice = find('.room-action-notice');
  const choices = find('.room-choices');
  const prompts = find('.room-prompts');
  const sendButton = find('.room-send');
  const filters = find('.room-filters');
  const searchBox = find('.room-search');
  const filterSelect = find('.room-filter');
  const filterCount = find('.room-filter-count');
  const noMatch = find('.room-no-match');
  const mode = find('.room-mode');
  const models = new Map();
  const retainedLimit = 2000;
  const formatTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const paused = new Set(['pending_approval', 'blocked_approval']);
  const cancellable = new Set(['pending_approval', 'blocked_approval', 'parked_target', 'queued']);
  // Failures where Enter may or may not have reached the agent. Mirrors main's NEEDS_REVIEW.
  const needsReview = new Set(['draft_review', 'delivery_outcome_unknown']);
  const deliveryLabels = {
    pending_approval: 'Awaiting handoff approval', blocked_approval: 'Held for terminal approval',
    parked_target: 'Session is stopped', queued: 'Queued', injecting: 'Submitting', delivered: 'Submitted',
    completed: 'Turn finished', cancelled: 'Cancelled', failed: 'Delivery failed',
  };
  const reasonLabels = {
    hop_limit: 'Automatic handoff limit reached.', shared_directory: 'Another agent is working in the same folder.',
    target_busy: 'Waiting for the agent to finish.', observation_unavailable: 'Waiting for a fresh terminal observation.',
    composer_unverified: 'Waiting for an empty agent prompt in the terminal.',
    draft_review: 'Enter was not sent. Open the terminal and clear or submit the draft yourself before retrying.',
    reply_unconfirmed: 'The agent is back at its prompt, but no reply or output was found for this message. '
      + 'Later messages to this agent wait until you review it.',
    delivery_outcome_unknown: 'Check the terminal to see whether the message was submitted or completed.',
    target_gone: 'The session is no longer available.', exited_target: 'The agent has exited.',
    target_starting: 'Waiting for the session to start.', handoff_stopped: 'Automatic handoffs were stopped.',
    left_room: 'The session left the Room.',
    app_restart: 'Cancelled when the app restarted.', app_quit: 'Cancelled when the app quit.',
  };
  const errorLabels = {
    invalid_body: 'Enter up to 8,000 characters without tabs or other terminal control characters.',
    no_recipients: 'Mention a participant with @ or choose a recipient in To before sending.',
    unknown_participant: 'A selected participant is no longer in this Room.',
    target_gone: 'This session is no longer available.',
    room_capacity: 'The Room is full. Finish or cancel pending deliveries before sending.',
    no_paused_handoff: 'There is no automatic handoff waiting to continue.',
    retry_unavailable: 'This delivery can no longer be retried.',
    nothing_to_review: 'This delivery no longer needs review.',
    delivery_inactive: 'This delivery has already moved on.',
  };
  let hooks;
  let current;
  let visible = false;
  let menu;
  let pickerTrigger;
  let dismissedMention;
  let previewTimer;
  let renderedParticipants;
  let renderedEmpty;
  let renderedFilterOptions;

  function element(tag, className, label) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (label !== undefined) node.textContent = label;
    return node;
  }

  function button(label, action, className = 'room-button') {
    const node = element('button', className, label);
    node.type = 'button';
    node.onclick = action;
    return node;
  }

  function dot(agentId) {
    const node = element('span', 'room-dot');
    node.setAttribute('aria-hidden', 'true');
    node.style.setProperty('--room-agent-color', hooks.agents()[agentId]?.color || 'var(--dim)');
    return node;
  }

  function participantStatus(p) {
    if (p.stale) return 'Status unknown';
    if (p.status === 'needs_input') return p.promptKind === 'reply' ? 'Ready' : 'Needs approval';
    return { idle: 'Ready', working: 'Working', parked: 'Stopped', gone: 'Disconnected', exited: 'Exited' }[p.status]
      || 'Status unknown';
  }

  function participant(model, id) {
    return model.snapshot?.participants.find((p) => p.sessionId === id);
  }

  function unstartedAgents(model) {
    const started = new Set((model.snapshot?.participants || []).map((p) => p.agentId));
    return Object.entries(hooks.agents())
      .filter(([id, agent]) => agent && agent.kind !== 'shell' && !started.has(id))
      .map(([id, agent]) => ({ startAgentId: id, handle: id.toLowerCase(), label: agent.label }));
  }

  function startMentionedAgent(model, agentId, kind, addExplicitChip) {
    if (!model.startingAgents) model.startingAgents = new Set();
    if (model.startingAgents.has(agentId)) return;
    model.startingAgents.add(agentId);
    const draft = model.draft;
    hooks.startSession(model.project.id, agentId).then((sessionId) => {
      if (!sessionId || model.draft !== draft) return;
      if (addExplicitChip || draft[kind]) changeChip(model, kind, sessionId, true);
    }).catch(() => {
      if (current === model && visible) {
        model.notice = 'Could not start the agent session.';
        renderComposer();
      }
    }).finally(() => {
      model.startingAgents?.delete(agentId);
    });
  }

  function participantIdentity(rows) {
    // Status and folder decide whether a recipient shares a folder with a busy member.
    return JSON.stringify(rows?.map(({ sessionId, handle, aliases, status, stale, workingDirectory }) =>
      [sessionId, handle, aliases, status, stale, workingDirectory]));
  }

  function names(p) {
    return [p.title || p.label, '@' + p.handle, participantStatus(p)].join(' · ');
  }

  /** A delivery the user has to act on: it holds work back or its outcome is unsettled. */
  function needsAttention(delivery) {
    return paused.has(delivery.state) || delivery.state === 'parked_target'
      || (delivery.state === 'failed' && needsReview.has(delivery.reason) && !delivery.reviewed)
      || (delivery.state === 'delivered' && delivery.reason === 'reply_unconfirmed');
  }

  function attention(model) {
    return (model.snapshot?.messages || []).flatMap((message) => message.deliveries
      .filter(needsAttention).map((delivery) => ({ messageId: message.id, sessionId: delivery.sessionId })));
  }

  function badge(model) {
    if (!model.badge?.isConnected) return;
    // Counted apart from unread: a failed send updates the user's own message.
    const open = attention(model).length;
    const blocked = open || model.snapshot?.participants.some((p) => hooks.needsApproval(p.sessionId));
    const count = model.unread;
    const pill = model.badge.querySelector('.room-unread');
    pill.hidden = !count && !blocked;
    pill.textContent = count ? String(count) : '•';
    pill.classList.toggle('room-blocked', !!blocked);
    model.badge.setAttribute('aria-label', [
      `Team Room, ${model.project.name}`, count && `${count} unread`,
      open ? `${open} need${open === 1 ? 's' : ''} attention` : blocked && 'approval needed',
    ].filter(Boolean).join(', '));
  }

  function newDraft() {
    return { body: '', revision: 0, target: undefined, context: undefined };
  }

  // Unsent drafts survive a reload or relaunch: renderer view state, kept in localStorage (ADR-022, ADR-134).
  const draftPrefix = 'hangar.roomDraft.';
  const ids = (value) => Array.isArray(value) && value.every((id) => typeof id === 'string') ? value : undefined;

  function loadDraft(projectId) {
    try {
      const saved = JSON.parse(localStorage.getItem(draftPrefix + projectId));
      if (typeof saved?.body !== 'string') return newDraft();
      return { ...newDraft(), body: saved.body.slice(0, 8000), target: ids(saved.target), context: ids(saved.context) };
    } catch {
      return newDraft();
    }
  }

  function saveDraft(model) {
    const { body, target, context } = model.draft;
    try {
      if (body.trim() || target?.length || context?.length) {
        localStorage.setItem(draftPrefix + model.project.id, JSON.stringify({ body, target, context }));
      } else localStorage.removeItem(draftPrefix + model.project.id);
    } catch {}
  }

  /** Transcript search and filter: query text, and '' (everyone), 'attention' or '@handle'. */
  function newFilter() {
    return { query: '', who: '' };
  }

  function sync(projects) {
    const ids = new Set(projects.map((project) => project.id));
    for (const id of models.keys()) {
      if (ids.has(id)) continue;
      models.delete(id);
      // A removed project's draft goes with it. Not swept by key: the first render runs with no projects yet.
      try { localStorage.removeItem(draftPrefix + id); } catch {}
    }
    for (const project of projects) {
      const existing = models.get(project.id);
      if (existing) existing.project = project;
      else {
        const model = { project, draft: loadDraft(project.id), filter: newFilter(), revision: 0, unread: 0, marked: 0 };
        models.set(project.id, model);
        refresh(model);
      }
    }
  }

  async function refresh(model) {
    if (model.loading) return;
    model.loading = true;
    const revision = model.revision;
    try {
      const snapshot = await api.getRoom(model.project.id, retainedLimit);
      if (models.get(model.project.id) !== model || model.revision !== revision || snapshot.projectId !== model.project.id) return;
      const changed = participantIdentity(model.snapshot?.participants) !== participantIdentity(snapshot.participants);
      model.snapshot = snapshot;
      model.unread = snapshot.unreadCount;
      model.error = '';
      badge(model);
      if (current === model && visible) {
        render();
        // A delivery that finishes can free a shared folder without any participant change.
        if ((changed || model.draft.collision) && model.draft.body.trim()) schedulePreview(model);
      }
    } catch (error) {
      if (models.get(model.project.id) === model && model.revision === revision) {
        model.error = 'Could not load the Room.';
        if (current === model && visible) render();
      }
    } finally {
      model.loading = false;
      if (models.get(model.project.id) === model && model.revision !== revision) refresh(model);
    }
  }

  api.onRoomUpdated(({ projectId, unreadCount, reason, participants }) => {
    const model = models.get(projectId);
    if (!model) return;
    model.unread = unreadCount;
    badge(model);
    // Main serializes reads with writes. A newer event invalidates only this project's pending snapshot.
    model.revision++;
    if (reason === 'participants' && participants && model.snapshot && !model.loading) {
      const changed = participantIdentity(participants) !== participantIdentity(model.snapshot.participants);
      model.snapshot.participants = participants;
      badge(model);
      if (current === model && visible) {
        render();
        if (changed && model.draft.body.trim()) schedulePreview(model);
      }
      return;
    }
    if (reason === 'cleared' && model.snapshot) {
      model.snapshot.messages = [];
      if (current === model && visible) render();
    }
    refresh(model);
  });

  function atBottom() {
    return stream.scrollHeight - stream.scrollTop - stream.clientHeight < 24;
  }

  function markRead() {
    const model = current;
    if (!visible || !model?.unread || document.hidden || !document.hasFocus() || !atBottom()) return;
    const seq = model.snapshot?.messages.at(-1)?.seq;
    if (!seq || seq <= model.marked) return;
    model.marked = seq;
    api.setRoomMode({ projectId: model.project.id, markReadSeq: seq }).catch(() => {
      if (model.marked === seq) model.marked = 0;
    });
  }

  stream.addEventListener('scroll', markRead);
  window.addEventListener('focus', markRead);
  document.addEventListener('visibilitychange', markRead);

  function show(host, projectId) {
    const next = models.get(projectId);
    if (!host || !next) {
      if (visible) {
        visible = false;
        closeSuggestions();
        closePicker();
      }
      return;
    }
    const changed = next !== current;
    const moved = content.parentNode !== host;
    if (!changed && !moved && visible) return;
    visible = true;
    if (moved) host.append(content);
    if (changed) {
      current = next;
      editor.value = next.draft.body;
      searchBox.value = next.filter.query;
      closeSuggestions();
      closePicker();
      log.replaceChildren();
      renderedParticipants = renderedEmpty = renderedFilterOptions = undefined;
    }
    render(changed);
    refresh(next);
    if (changed && next.draft.body.trim()) schedulePreview(next);
  }

  function renderParticipants(model, participants) {
    const container = find('.room-participants');
    const details = participants.map((p) => [p, hooks.agents()[p.agentId]?.color, hooks.diff(p.sessionId)]);
    const signature = JSON.stringify(details);
    if (signature === renderedParticipants) return;
    renderedParticipants = signature;
    const focused = container.contains(document.activeElement) && document.activeElement.dataset.sessionId;
    container.replaceChildren();
    for (const [p, , summary] of details) {
      const row = button('', () => hooks.openSession(model.project.id, p.sessionId), 'room-button room-participant');
      row.dataset.sessionId = p.sessionId;
      row.title = names(p);
      row.append(dot(p.agentId), element('strong', '', '@' + p.handle),
        element('span', 'room-muted', participantStatus(p)));
      if (summary?.files) row.append(diffStats(summary));
      if (p.mcpConnected) row.append(element('span', 'room-muted', 'MCP'));
      row.title = names(p) + (p.mcpConnected ? ' · used Room MCP in this launch' : '');
      const more = button('⋯', (event) => {
        event.stopPropagation();
        hooks.sessionMenu(more, p.sessionId);
      }, 'room-button room-more');
      more.setAttribute('aria-label', `More actions for @${p.handle}`);
      more.setAttribute('aria-haspopup', 'menu');
      row.oncontextmenu = (event) => {
        event.preventDefault();
        hooks.sessionMenu(row, p.sessionId, event);
      };
      const member = element('div', 'room-member');
      member.append(row, more);
      container.append(member);
      if (focused === p.sessionId) row.focus({ preventScroll: true });
    }
    diffPicker.disabled = !participants.length;
    targetPicker.disabled = !participants.length && !unstartedAgents(model).length;
    if (container.contains(document.activeElement) || document.activeElement === editor) updateSuggestions();
  }

  function renderEmpty(model, hasMessages) {
    const empty = find('.room-empty');
    empty.hidden = hasMessages;
    if (hasMessages) { renderedEmpty = undefined; return; }
    const agents = Object.entries(hooks.agents()).filter(([, agent]) => agent.kind !== 'shell');
    const presets = model.presets || [];
    const signature = JSON.stringify([model.error, !!model.snapshot, agents, presets]);
    if (signature === renderedEmpty) return;
    renderedEmpty = signature;
    empty.replaceChildren();
    if (model.error || !model.snapshot) {
      empty.append(element('p', 'room-muted', model.error || 'Loading Room…'));
      if (model.error) empty.append(button('Retry', () => refresh(model)));
      return;
    }
    empty.append(element('h3', '', 'Start a conversation'),
      element('p', 'room-muted', 'Agents you start here live in this Room. Sessions in the sidebar stay separate.'));
    const starts = element('div', 'room-tools');
    for (const [id, agent] of agents) {
      starts.append(button('Start ' + agent.label, () => launch(model, id)));
    }
    for (const name of presets) starts.append(button(name, () => hooks.openPreset(model.project.id, name)));
    empty.append(starts);
    if (!model.presetsRequested) {
      model.presetsRequested = true;
      api.listPresets(model.project.id).then((result) => {
        model.presets = Object.keys(result.presets || {});
        if (current === model && visible) renderEmpty(model, !!model.snapshot?.messages.length);
      }).catch(() => {});
    }
  }

  function diffStats(summary) {
    const stats = element('span', 'room-stats room-muted');
    stats.append(document.createTextNode(`${summary.files} file${summary.files === 1 ? '' : 's'} · `),
      element('span', 'room-added', '+' + summary.added), document.createTextNode(' '),
      element('span', 'room-removed', '−' + summary.removed));
    return stats;
  }

  function deliveryLabel(delivery, reply) {
    const { state, reason } = delivery;
    if (state === 'delivered' && reason === 'reply_unconfirmed') return 'Ready · reply unconfirmed';
    if (state === 'completed' && reply) return 'Agent replied';
    if (state === 'completed' && reason === 'reviewed') return 'Reviewed';
    if (state === 'failed' && reason === 'draft_review') return 'Draft needs review';
    if (state === 'failed' && reason === 'delivery_outcome_unknown') return 'Outcome unknown';
    return deliveryLabels[state];
  }

  function jumpTo(messageId) {
    const card = [...log.children].find((node) => node.dataset.messageId === messageId);
    if (!card) return false;
    if (card.hidden) clearFilter(current);
    card.scrollIntoView({ block: 'nearest' });
    card.classList.remove('room-flash');
    void card.offsetWidth;
    card.classList.add('room-flash');
    return card;
  }

  function actions(model, message, delivery, reply) {
    const row = element('div', 'room-delivery');
    row.classList.toggle('room-held', needsAttention(delivery));
    row.dataset.sessionId = delivery.sessionId;
    const id = delivery.sessionId;
    const open = () => openTerminal(model, id, delivery.handle);
    const action = (label, name) => button(label, () => act(model, name, message.id, id));
    const controls = element('div', 'room-tools');
    const target = participant(model, id);
    const line = element('span', '', `@${delivery.handle} · ${deliveryLabel(delivery, reply)}`);
    const since = { queued: delivery.queuedAt, delivered: delivery.deliveredAt }[delivery.state];
    const extra = [since && `since ${formatTime.format(new Date(since))}`,
      delivery.attempts > 1 && `attempt ${delivery.attempts}`, delivery.reviewed && 'reviewed'].filter(Boolean);
    if (extra.length) line.append(element('span', 'room-muted', ' · ' + extra.join(' · ')));
    row.append(line);
    if (reasonLabels[delivery.reason] && !delivery.reviewed) row.append(element('p', 'room-muted', reasonLabels[delivery.reason]));
    if (reply) controls.append(button('View Reply', () => jumpTo(reply.id)));
    if (target && delivery.state !== 'parked_target') controls.append(open());
    if (delivery.state === 'failed' && needsReview.has(delivery.reason)) {
      if (target) controls.append(action('Retry This Recipient', 'retry'));
      if (!delivery.reviewed) controls.append(action('Mark Reviewed', 'review'));
    }
    if (delivery.state === 'delivered' && delivery.reason === 'reply_unconfirmed') controls.append(action('Mark Reviewed', 'review'));
    if (target && delivery.state === 'parked_target') {
      if (hooks.canResume(model.project.id, id)) controls.append(action('Resume', 'wake-resume'));
      controls.append(action('Start Fresh', 'wake-fresh'));
    }
    if (delivery.state === 'pending_approval' && model.snapshot.routingMode === 'human') {
      controls.append(action('Approve Handoff', 'approve'));
    }
    if (delivery.reason === 'shared_directory' && cancellable.has(delivery.state)) {
      controls.append(action('Keep Queued', 'queue'), action('Send Anyway', 'anyway'));
    }
    if (cancellable.has(delivery.state)) controls.append(action('Cancel Delivery', 'cancel'));
    if (controls.children.length) row.append(controls);
    return row;
  }

  /** Names its session: one card can hold an author's and several recipients' terminals. */
  function openTerminal(model, sessionId, handle) {
    const open = button(handle ? `Open @${handle}` : 'Open Terminal', () => hooks.openSession(model.project.id, sessionId));
    if (handle) open.title = `Open the terminal of @${handle}`;
    return open;
  }

  /** The handle a session had in this message's thread, even after it left the Room. */
  function handleIn(model, message, sessionId) {
    const parent = message.replyTo && model.snapshot.messages.find((m) => m.id === message.replyTo.messageId);
    return participant(model, sessionId)?.handle
      || parent?.deliveries.find((d) => d.sessionId === sessionId)?.handle;
  }

  function messageCard(model, message, replies) {
    const card = element('article', 'room-card');
    card.classList.toggle('room-card-user', message.author.kind === 'user');
    card.dataset.messageId = message.id;
    const header = element('header', 'room-card-header');
    const author = message.author;
    const label = author.kind === 'agent' ? `${author.label} · @${author.handle}` : author.label;
    if (author.agentId) header.append(dot(author.agentId));
    header.append(element('strong', '', label));
    if (!['prompt', 'completion'].includes(message.messageKind)) {
      const kind = message.messageKind;
      header.append(element('span', 'room-kind', kind[0].toUpperCase() + kind.slice(1)));
    }
    const date = new Date(message.createdAt);
    const time = element('time', 'room-muted', formatTime.format(date));
    time.dateTime = date.toISOString();
    time.title = date.toLocaleString();
    header.append(time);
    card.append(header);
    const parent = message.replyTo && model.snapshot.messages.find((m) => m.id === message.replyTo.messageId);
    if (parent) {
      card.append(button(`Reply to #${parent.seq} · ${inlineText(parent.body, 60)}`,
        () => jumpTo(parent.id), 'room-button room-parent'));
    }
    card.append(element('p', 'room-body', message.body));
    const completion = message.completion;
    if (completion?.summary?.files) card.append(diffStats(completion.summary));
    if (completion?.tailExcerpt) {
      // Read from the terminal; the agent did not post it to the Room.
      card.append(element('span', 'room-kind', 'Terminal excerpt'),
        element('pre', 'room-body room-excerpt', completion.tailExcerpt));
    }
    const tools = element('div', 'room-tools');
    const openFiles = (id, path) => hooks.openFile(model.project.id, id, path);
    const openChanges = (id, scope, path) => hooks.openChanges(model.project.id, id, scope, path);
    for (const ref of message.contextRefs) {
      const group = element('div', 'room-reference');
      const view = button(`Diff from @${ref.handle} · ${ref.scope}`, () => openChanges(ref.sessionId, ref.scope));
      view.title = ref.workingDirectory || '';
      group.append(view);
      if (ref.summary) group.append(diffStats(ref.summary));
      for (const file of ref.files || []) {
        group.append(button(file.path, () => openChanges(ref.sessionId, ref.scope, file.path), 'room-button room-path'));
      }
      card.append(group);
    }
    for (const file of message.relatedFiles || []) {
      tools.append(button(file, () => openFiles(author.sessionId, file), 'room-button room-path'));
    }
    if (author.kind === 'agent') {
      tools.append(openTerminal(model, author.sessionId, author.handle));
    }
    for (const { kind, sessionId } of completion?.actions || []) {
      if (kind === 'open-terminal') tools.append(openTerminal(model, sessionId, handleIn(model, message, sessionId)));
      if (kind === 'open-changes') tools.append(button('View Changes', () => openChanges(sessionId, 'turn')));
    }
    if (tools.children.length) card.append(tools);
    for (const delivery of message.deliveries) {
      card.append(actions(model, message, delivery, replies.get(message.id + '\n' + delivery.sessionId)));
    }
    return card;
  }

  function inlineText(text, limit) {
    const flat = text.replace(/\s+/gu, ' ').trim();
    return flat.length > limit ? flat.slice(0, limit - 1) + '…' : flat;
  }

  function renderMessages(model, messages) {
    const cards = new Map([...log.children].map((node) => [node.dataset.messageId, node]));
    // An agent's posted reply, keyed by the prompt and recipient it answers.
    const replies = new Map();
    for (const message of messages) {
      if (message.author.kind === 'agent' && message.replyTo) {
        replies.set(message.replyTo.messageId + '\n' + message.replyTo.sessionId, message);
      }
    }
    for (const message of messages) {
      const old = cards.get(message.id);
      cards.delete(message.id);
      const parent = message.replyTo && messages.find((m) => m.id === message.replyTo.messageId);
      const signature = JSON.stringify([message, model.snapshot.routingMode, parent && [parent.seq, parent.body],
        message.deliveries.map(({ sessionId }) => [!!participant(model, sessionId), hooks.canResume(model.project.id, sessionId),
          replies.get(message.id + '\n' + sessionId)?.id])]);
      if (old?.roomVersion === signature) continue;
      const next = messageCard(model, message, replies);
      next.roomVersion = signature;
      if (old) {
        const actionLabel = old.contains(document.activeElement) && document.activeElement.textContent;
        old.replaceWith(next);
        if (actionLabel) {
          const actions = [...next.querySelectorAll('button')];
          (actions.find((item) => item.textContent === actionLabel) || actions[0] || stream).focus({ preventScroll: true });
        }
      } else log.append(next);
    }
    for (const node of cards.values()) node.remove();
    applyFilter(model);
  }

  /** Every handle a message involves: author, recipients, and the agent a completion reports on. */
  function handlesOf(model, message) {
    const handles = new Set(message.deliveries.map((d) => d.handle));
    if (message.author.kind === 'agent') handles.add(message.author.handle);
    if (message.replyTo) handles.add(handleIn(model, message, message.replyTo.sessionId));
    handles.delete(undefined);
    return handles;
  }

  function searchText(message) {
    return [
      '#' + message.seq, message.body, message.author.label, message.author.handle && '@' + message.author.handle,
      message.completion?.tailExcerpt, ...message.deliveries.map((d) => '@' + d.handle),
      ...message.contextRefs.flatMap((ref) => ['@' + ref.handle, ...(ref.files || []).map((file) => file.path)]),
      ...(message.relatedFiles || []),
    ].filter(Boolean).join('\n').toLowerCase();
  }

  function matchesFilter(model, message) {
    const { query, who } = model.filter;
    if (who === 'attention' && !message.deliveries.some(needsAttention)) return false;
    if (who.startsWith('@') && !handlesOf(model, message).has(who.slice(1))) return false;
    const text = searchText(message);
    return query.toLowerCase().split(/\s+/u).filter(Boolean).every((word) => text.includes(word));
  }

  function renderFilterOptions(model, messages) {
    const handles = new Set((model.snapshot?.participants || []).map((p) => p.handle));
    for (const message of messages) for (const handle of handlesOf(model, message)) handles.add(handle);
    if (model.filter.who.startsWith('@')) handles.add(model.filter.who.slice(1));
    const sorted = [...handles].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const signature = JSON.stringify([sorted, model.filter.who]);
    if (signature === renderedFilterOptions) return;
    renderedFilterOptions = signature;
    const option = (value, label) => Object.assign(document.createElement('option'), { value, textContent: label });
    filterSelect.replaceChildren(option('', 'Everyone'), option('attention', 'Needs attention'),
      ...sorted.map((handle) => option('@' + handle, '@' + handle)));
    filterSelect.value = model.filter.who;
  }

  function applyFilter(model) {
    const messages = model.snapshot?.messages || [];
    const byId = new Map(messages.map((message) => [message.id, message]));
    // A cleared Room starts unfiltered.
    if (!messages.length && (model.filter.query || model.filter.who)) {
      model.filter = newFilter();
      searchBox.value = '';
    }
    const active = !!(model.filter.query.trim() || model.filter.who);
    let shown = 0;
    for (const node of log.children) {
      const message = byId.get(node.dataset.messageId);
      node.hidden = active && !(message && matchesFilter(model, message));
      if (!node.hidden) shown += 1;
    }
    filters.hidden = !messages.length && !active;
    renderFilterOptions(model, messages);
    filterCount.textContent = active ? `${shown} of ${messages.length} message${messages.length === 1 ? '' : 's'}` : '';
    noMatch.hidden = !active || shown > 0;
  }

  function clearFilter(model) {
    model.filter = newFilter();
    searchBox.value = '';
    applyFilter(model);
  }

  function render(resetScroll = false) {
    const model = current;
    const snapshot = model.snapshot;
    const messages = snapshot?.messages || [];
    const participants = snapshot?.participants || [];
    const follow = resetScroll || atBottom();
    find('.room-title').textContent = content.parentNode.id === 'project-room'
      ? 'Team Room' : model.project.name + ' · Team Room';
    mode.value = snapshot?.routingMode || 'human';
    mode.disabled = !snapshot || !!model.mutating;
    find('.room-clear').disabled = !messages.length || !!model.mutating;
    // Connection is per member: "MCP connected" read as all of them when it meant at least one.
    const mcpCount = participants.filter((p) => p.mcpConnected).length;
    const mcpButton = find('.room-mcp');
    mcpButton.textContent = mcpCount ? `MCP ${mcpCount}/${participants.length}` : 'MCP setup';
    mcpButton.title = mcpCount
      ? `${mcpCount} of ${participants.length} member${participants.length === 1 ? '' : 's'} used Room MCP in this launch. Open MCP setup.`
      : 'Open MCP setup';
    mcpButton.setAttribute('aria-label', mcpCount ? `MCP setup, ${mcpCount} of ${participants.length} members connected` : 'MCP setup');
    const open = attention(model);
    const jump = find('.room-attention');
    jump.hidden = !open.length;
    jump.textContent = `${open.length} need${open.length === 1 ? 's' : ''} attention`;
    // With history on screen, an empty state cannot carry a refresh failure.
    const stale = find('.room-stale');
    stale.hidden = !(model.error && messages.length);
    if (!stale.hidden && !stale.children.length) {
      stale.append(element('span', '', 'Could not refresh the Room. Messages shown may be out of date.'),
        button('Retry', () => refresh(current)));
    }
    renderParticipants(model, participants);
    renderEmpty(model, !!messages.length);
    renderMessages(model, messages);
    const routing = find('.room-routing');
    const atLimit = snapshot?.routingMode === 'auto' && snapshot.autoHopCount >= snapshot.maxAutoHops
      && messages.some((m) => m.deliveries.some((d) => d.state === 'pending_approval' && d.reason === 'hop_limit'));
    routing.hidden = !atLimit;
    if (atLimit && !routing.children.length) {
      routing.append(element('span', '', 'Automatic handoff limit reached.'),
        button('Continue Once', () => act(current, 'continue')), button('Stop Handoffs', () => act(current, 'stop')));
    }
    renderComposer();
    if (follow) stream.scrollTop = stream.scrollHeight;
    markRead();
  }

  function requestFor(model) {
    const { body, target, context } = model.draft;
    return {
      projectId: model.project.id, body,
      ...(target && { targetSessionIds: target }),
      ...(context && { contextSessionIds: context }),
    };
  }

  function schedulePreview(model) {
    clearTimeout(previewTimer);
    const draft = model.draft;
    const revision = ++draft.revision;
    if (!draft.body.trim() || draft.sending) return;
    previewTimer = setTimeout(async () => {
      try {
        const result = await api.sendRoomMessage({ ...requestFor(model), preview: true });
        if (model.draft !== draft || revision !== draft.revision) return;
        draft.preview = result.preview;
        draft.ambiguity = result.ambiguity;
        draft.unresolved = result.unresolved;
        draft.collision = result.collision;
        draft.prompts = result.preview?.prompts;
        if (current === model && visible) renderComposer();
      } catch {
        // Sending runs the same resolver and provides an actionable error.
      }
    }, 180);
  }

  function draftChanged(model, body = model.draft.body) {
    // A shared-folder notice and the prompt preview stay until the next preview replaces them, so they do not flicker while typing.
    Object.assign(model.draft, { body, ambiguity: undefined, unresolved: undefined, error: '', preview: undefined });
    if (!body.trim()) Object.assign(model.draft, { collision: undefined, prompts: undefined });
    saveDraft(model);
    model.notice = '';
    schedulePreview(model);
    if (current === model && visible) renderComposer();
  }

  function idsFor(draft, kind) {
    const items = kind === 'target' ? draft.preview?.mentions : draft.preview?.contextRefs;
    return draft[kind] || items?.map((item) => item.sessionId) || [];
  }

  function changeChip(model, kind, id, add) {
    const draft = model.draft;
    if (draft.sending) return;
    const ids = new Set(idsFor(draft, kind));
    if (add) ids.add(id);
    else ids.delete(id);
    draft[kind] = [...ids];
    draftChanged(model);
  }

  function chooseMention(model, ambiguity, handle) {
    // Replace the ambiguous address in its original role so the main resolver
    // can still interpret every other greeting, mention and context reference.
    const { token, kind } = ambiguity;
    let body = model.draft.body.replace(/(?<![\p{L}\p{N}_.@-])@([\p{L}\p{N}-]+)/gu, (match, name, offset, input) => {
      const role = /\b(?:by|from)\s+$/i.test(input.slice(0, offset)) ? 'context' : 'target';
      return name.toLowerCase() === token && role === kind ? '@' + handle : match;
    });
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = kind === 'target'
      ? new RegExp(`^(\\s*(?:(?:hey|hi|ok|okay|yo)\\s+)?)${escaped}(?=\\s*(?:[,:—]|-(?=\\s)))`, 'iu')
      : new RegExp(`(\\b(?:by|from)\\s+)${escaped}(?![\\p{L}\\p{N}-])`, 'giu');
    body = body.replace(pattern, (_, prefix) => prefix + '@' + handle);
    editor.value = body;
    draftChanged(model, body);
    editor.focus();
  }

  let composerSignature;
  function renderComposer() {
    const model = current;
    const draft = model.draft;
    sendButton.disabled = !model.snapshot || !draft.body.trim() || !!draft.sending;
    const recipients = draft.preview?.mentions.length;
    const verb = draft.collision && draft.collisionPolicy === 'queue' ? 'Queue' : 'Send';
    sendButton.textContent = draft.sending ? 'Sending…' : recipients ? `${verb} to ${recipients}` : 'Send';
    editor.readOnly = !!draft.sending;
    notice.textContent = draft.error || model.notice || '';
    notice.hidden = !notice.textContent;
    const signature = JSON.stringify([model.project.id, draft.target, draft.context, draft.preview,
      draft.ambiguity, draft.collision, draft.collisionPolicy, draft.prompts, draft.unresolved, draft.sending, model.snapshot?.participants]);
    if (signature === composerSignature) return;
    composerSignature = signature;
    const chips = find('.room-chips');
    const focusedLabel = (chips.contains(document.activeElement) || choices.contains(document.activeElement))
      && (document.activeElement.getAttribute('aria-label') || document.activeElement.textContent);
    chips.replaceChildren();
    for (const kind of ['target', 'context']) {
      const ids = idsFor(draft, kind);
      if (!ids.length) continue;
      const group = element('div', 'room-tools room-chip-group');
      group.append(element('span', 'room-muted', kind === 'target' ? 'To' : 'Diff from'));
      for (const id of ids) {
        const p = participant(model, id);
        const ref = draft.preview?.contextRefs.find((item) => item.sessionId === id);
        const handle = p ? '@' + p.handle : 'Unavailable session';
        const chip = button('', () => {
          changeChip(model, kind, id, false);
          editor.focus();
        }, 'room-button room-chip');
        chip.setAttribute('aria-label', `Remove ${kind === 'target' ? 'recipient' : 'diff from'} ${handle}`);
        chip.disabled = !!draft.sending;
        if (p) chip.append(dot(p.agentId));
        chip.append(element('span', '', handle));
        if (kind === 'target' && p) chip.append(element('span', 'room-muted', participantStatus(p)));
        if (kind === 'context' && ref?.summary) chip.append(diffStats(ref.summary));
        const remove = element('span', 'room-muted', '×');
        remove.setAttribute('aria-hidden', 'true');
        chip.append(remove);
        group.append(chip);
      }
      chips.append(group);
    }
    renderPrompts(model);
    choices.replaceChildren();
    for (const ambiguity of draft.ambiguity || []) {
      const group = element('div', 'room-choice');
      group.append(element('p', '', `Choose a session for ${ambiguity.kind === 'context' ? 'diff from' : 'recipient'} @${ambiguity.token}.`));
      const options = element('div', 'room-tools');
      for (const option of ambiguity.options) {
        const p = participant(model, option.sessionId);
        const select = button(p ? names(p) : '@' + option.handle, () => chooseMention(model, ambiguity, option.handle));
        select.disabled = !!draft.sending;
        options.append(select);
      }
      group.append(options);
      choices.append(group);
    }
    if (draft.unresolved?.length) {
      const group = element('div', 'room-choice');
      const options = element('div', 'room-tools');
      for (const { token, kind, reason } of draft.unresolved) {
        const role = kind === 'context' ? 'Diff from' : 'To';
        group.append(element('p', '', reason === 'unknown'
          ? `@${token} does not match anyone in this Room.` : `@${token} is not in ${role}, so it will not receive this.`));
        const members = model.snapshot?.participants || [];
        const p = reason === 'not_selected' && (members.find((item) => item.handle === token)
          || members.find((item) => item.aliases.includes(token)));
        if (p) options.append(button(`Add @${p.handle} to ${role}`, () => changeChip(model, kind, p.sessionId, true)));
      }
      options.append(button('Send as Plain Text', () => send(model, undefined, true)));
      for (const item of options.children) item.disabled = !!draft.sending;
      group.append(options);
      choices.append(group);
    }
    if (draft.collision) {
      // Parallel stays the default (ADR-118); the choice is made here, before Send.
      const group = element('div', 'room-choice');
      const queued = draft.collisionPolicy === 'queue';
      for (const entry of draft.collision) {
        const p = participant(model, entry.sessionId);
        const blockers = entry.blockers.map((other) => '@' + other.handle).join(', ');
        const verb = entry.blockers.length > 1 ? 'are' : 'is';
        group.append(element('p', '', `${blockers} ${verb} working in the same folder as @${p?.handle || 'recipient'}.`));
      }
      const options = element('div', 'room-tools');
      const mode = element('div', 'segmented');
      mode.setAttribute('role', 'group');
      mode.setAttribute('aria-label', 'Shared folder');
      for (const [policy, label] of [['anyway', 'Send in Parallel'], ['queue', 'Queue']]) {
        const choice = button(label, () => {
          draft.collisionPolicy = policy;
          renderComposer();
        }, '');
        choice.setAttribute('aria-pressed', String(queued === (policy === 'queue')));
        mode.append(choice);
      }
      options.append(mode);
      if (draft.collision.length === 1) {
        const p = participant(model, draft.collision[0].sessionId);
        if (p) options.append(button('Create Worktree…', () => createWorktree(model, p)));
      }
      for (const item of options.querySelectorAll('button')) item.disabled = !!draft.sending;
      group.append(options);
      group.append(element('p', 'room-muted room-choice-note', queued
        ? 'Each listed recipient gets it when the folder is free. Others get it now.'
        : 'These agents may edit the same files at the same time.'));
      choices.append(group);
    }
    choices.hidden = !choices.children.length;
    if (focusedLabel) {
      const exact = [...chips.querySelectorAll('button'), ...choices.querySelectorAll('button')]
        .find((item) => !item.disabled && (item.getAttribute('aria-label') || item.textContent) === focusedLabel);
      (exact || editor).focus({ preventScroll: true });
    }
  }

  /** What each recipient's terminal will receive, assembled by main exactly as dispatch does (audit F8). */
  function renderPrompts(model) {
    const draft = model.draft;
    const open = draft.openPrompts || (draft.openPrompts = new Set());
    prompts.replaceChildren();
    for (const item of draft.prompts || []) {
      const box = element('details', 'room-prompt');
      box.open = open.has(item.sessionId);
      box.addEventListener('toggle', () => {
        if (box.open) open.add(item.sessionId);
        else open.delete(item.sessionId);
      });
      const summary = element('summary', '');
      summary.append(element('span', '', `What @${item.handle} receives`));
      summary.append(element('span', 'room-muted', `${item.length} characters`));
      if (item.mayCollapse) summary.append(element('span', 'room-prompt-warning', 'May collapse'));
      if (item.omittedQuotes || item.omittedFiles || item.omittedContext) {
        summary.append(element('span', 'room-muted', 'Some context left out'));
      }
      box.append(summary);
      const notes = element('ul', 'room-prompt-notes');
      const note = (text, className = '') => notes.append(element('li', className, text));
      if (item.context === 'mcp') {
        note(`Attached diffs are not copied into the prompt. @${item.handle} is told to fetch them over MCP, `
          + 'so it reads the changes as they are when it asks, which may differ from now.');
      } else if (item.context === 'summary') {
        note(`Attached diffs: file names and change counts only, no patch. @${item.handle} has not used `
          + 'Room MCP since it launched, so it cannot fetch the changes itself.');
      }
      if (item.omittedFiles) note(`${item.omittedFiles} more changed ${item.omittedFiles === 1 ? 'file is' : 'files are'} not named (eight per diff).`);
      if (item.omittedContext) note(`${item.omittedContext} attached ${item.omittedContext === 1 ? 'diff is' : 'diffs are'} only counted, not described.`);
      for (const quote of item.quotes) {
        note(quote.source === 'terminal'
          ? `Quotes the end of ${quote.name}'s terminal output from its last turn. This is screen text, not a reply ${quote.name} posted${quote.shortened ? '; shortened' : ''}.`
          : `Quotes ${quote.name}'s latest posted reply${quote.shortened ? ', shortened' : ''}.`);
      }
      if (item.omittedQuotes) {
        note(`${item.omittedQuotes} teammate ${item.omittedQuotes === 1 ? 'reply is' : 'replies are'} left out, because quotes share about 700 characters with your message.`);
      }
      if (item.mayCollapse) {
        note('Longer than about 700 characters. The agent\'s CLI may show it as a pasted-text placeholder. '
          + 'The Room cannot check that draft, so it would hold it for your review instead of pressing Enter.', 'room-prompt-warning');
      }
      note('Assembled now and again at delivery, so a reply posted in between is still included.', 'room-muted');
      box.append(notes);
      const text = element('pre', 'room-prompt-text', item.text);
      text.tabIndex = 0;
      text.setAttribute('aria-label', `Prompt for @${item.handle}`);
      box.append(text);
      prompts.append(box);
    }
    prompts.hidden = !prompts.children.length;
  }

  function closeSuggestions() {
    menu = undefined;
    suggestions.hidden = true;
    editor.removeAttribute('aria-activedescendant');
  }

  function mentionAtCaret() {
    if (editor.selectionStart !== editor.selectionEnd) return null;
    const end = editor.selectionStart;
    const match = /(?<![\p{L}\p{N}_.@-])@([\p{L}\p{N}-]*)$/u.exec(editor.value.slice(0, end));
    if (!match) return null;
    const tail = editor.value.slice(end).match(/^[\p{L}\p{N}-]*/u)[0];
    const kind = /\b(?:by|from)\s+$/i.test(editor.value.slice(0, match.index)) ? 'context' : 'target';
    return { start: match.index, end: end + tail.length, query: match[1].toLowerCase(), kind };
  }

  function paintSelection() {
    for (let i = 0; i < suggestions.children.length; i++) {
      suggestions.children[i].setAttribute('aria-selected', String(i === menu.index));
    }
    const option = suggestions.children[menu.index];
    editor.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }

  function updateSuggestions() {
    if (!visible || !current || current.draft.sending || document.activeElement !== editor) return;
    const mention = mentionAtCaret();
    if (!mention || dismissedMention === editor.value) { closeSuggestions(); return; }
    const model = current;
    const matches = (model.snapshot?.participants || []).filter((p) =>
      [p.handle, p.title, p.label, ...p.aliases].some((label) => label?.toLowerCase().includes(mention.query)));
    const unstarted = mention.kind === 'target' ? unstartedAgents(model).filter((item) =>
      [item.handle, item.label].some((label) => label?.toLowerCase().includes(mention.query))) : [];
    const entries = [...matches, ...unstarted];
    const index = Math.min(menu?.index || 0, entries.length);
    menu = { model, ...mention, items: [...entries, null], index };
    suggestions.replaceChildren();
    menu.items.forEach((p, i) => {
      const option = element('div', 'room-suggestion');
      option.id = 'room-suggestion-' + i;
      option.setAttribute('role', 'option');
      if (p?.startAgentId) {
        option.append(dot(p.startAgentId), element('strong', '', '@' + p.handle),
          element('span', 'room-muted', `${p.label} · Start session`));
      } else if (p) {
        option.append(dot(p.agentId), element('strong', '', '@' + p.handle),
          element('span', 'room-muted', `${p.title || p.label} · ${participantStatus(p)}`));
        const summary = hooks.diff(p.sessionId);
        if (summary?.files) option.append(diffStats(summary));
      } else option.textContent = 'Add agent…';
      option.onpointerdown = (event) => event.preventDefault();
      option.onclick = () => acceptSuggestion(i);
      suggestions.append(option);
    });
    suggestions.hidden = false;
    paintSelection();
  }

  function acceptSuggestion(index) {
    const { model, items, start, end, kind } = menu;
    const p = items[index];
    closeSuggestions();
    if (!p) { openPicker(addTrigger, addMenu, addOptions(model)); return; }
    const draft = model.draft;
    const suffix = editor.value.slice(end);
    editor.setRangeText('@' + p.handle + (/^\s/u.test(suffix) ? '' : ' '), start, end, 'end');
    dismissedMention = editor.value;
    if (p.startAgentId) {
      draftChanged(model, editor.value);
      startMentionedAgent(model, p.startAgentId, kind, false);
    } else {
      if (draft[kind]) draft[kind] = [...new Set([...draft[kind], p.sessionId])];
      draftChanged(model, editor.value);
    }
    editor.focus();
  }

  function closePicker() {
    pickerTrigger?.setAttribute('aria-expanded', 'false');
    pickerTrigger = null;
    pickerMenu.hidden = addMenu.hidden = true;
  }

  function pickerOption(trigger, label, action) {
    const option = button(label, () => {
      closePicker();
      action();
      trigger.focus();
    }, 'room-button room-picker-option');
    option.setAttribute('role', 'menuitem');
    option.tabIndex = -1;
    return option;
  }

  function openPicker(trigger, menuNode, options) {
    closePicker();
    pickerTrigger = trigger;
    menuNode.replaceChildren(...options);
    trigger.setAttribute('aria-expanded', 'true');
    menuNode.hidden = false;
    menuNode.firstElementChild?.focus();
  }

  /** New agents to start in this Room, then sidebar sessions that can join it. */
  function addOptions(model) {
    return [
      ...Object.entries(hooks.agents()).filter(([, agent]) => agent && agent.kind !== 'shell')
        .map(([id, agent]) => pickerOption(addTrigger, 'Start ' + agent.label, () => launch(model, id))),
      ...hooks.independentSessions(model.project.id)
        .map((s) => pickerOption(addTrigger, `Add ${s.agentLabel} · ${s.name}`, () => hooks.addMember(s.id))),
    ];
  }

  for (const [trigger, kind] of [[targetPicker, 'target'], [diffPicker, 'context']]) {
    trigger.onclick = () => {
      const wasOpen = trigger === pickerTrigger;
      closePicker();
      if (wasOpen || current.draft.sending) return;
      const model = current;
      pickerMenu.setAttribute('aria-label', trigger.textContent);
      openPicker(trigger, pickerMenu, [
        ...model.snapshot.participants.map((p) =>
          pickerOption(trigger, names(p), () => changeChip(model, kind, p.sessionId, true))),
        ...(kind === 'target' ? unstartedAgents(model) : []).map((item) =>
          pickerOption(trigger, `${item.label} · @${item.handle} · Start session`,
            () => startMentionedAgent(model, item.startAgentId, 'target', true))),
      ]);
    };
  }

  addTrigger.onclick = () => {
    if (pickerTrigger === addTrigger) closePicker();
    else if (current) openPicker(addTrigger, addMenu, addOptions(current));
  };

  for (const trigger of [targetPicker, diffPicker, addTrigger]) {
    trigger.onkeydown = (event) => {
      if (event.key === 'Escape' && pickerTrigger === trigger) {
        event.preventDefault();
        event.stopPropagation();
        closePicker();
      }
      if (event.key !== 'ArrowDown' || trigger.disabled) return;
      event.preventDefault();
      trigger.click();
    };
  }

  for (const menuNode of [pickerMenu, addMenu]) {
    menuNode.onkeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        const trigger = pickerTrigger;
        closePicker();
        trigger?.focus();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const items = [...menuNode.children];
        const step = event.key === 'ArrowDown' ? 1 : items.length - 1;
        items[(items.indexOf(document.activeElement) + step) % items.length]?.focus();
      }
    };
    menuNode.onfocusout = (event) => {
      if (event.relatedTarget !== pickerTrigger && !menuNode.contains(event.relatedTarget)) closePicker();
    };
  }

  editor.addEventListener('input', () => {
    dismissedMention = undefined;
    draftChanged(current, editor.value);
    updateSuggestions();
  });
  editor.addEventListener('click', updateSuggestions);
  editor.addEventListener('blur', closeSuggestions);
  editor.addEventListener('keyup', (event) => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) updateSuggestions();
  });
  editor.addEventListener('keydown', (event) => {
    if (event.metaKey && event.shiftKey && event.key.toLowerCase() === 'r') return;
    event.stopPropagation();
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (menu) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const size = menu.items.length;
        menu.index = (menu.index + (event.key === 'ArrowDown' ? 1 : size - 1)) % size;
        paintSelection();
        return;
      }
      if (!event.shiftKey && (event.key === 'Enter' || event.key === 'Tab')) {
        event.preventDefault();
        acceptSuggestion(menu.index);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        dismissedMention = editor.value;
        closeSuggestions();
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) send(current);
    }
  });

  sendButton.onclick = () => send(current);

  async function send(model, collisionPolicy, acceptUnresolved = false) {
    const draft = model.draft;
    if (!model.snapshot || !draft.body.trim() || draft.sending) return;
    // A shared-folder choice is sent only while it is shown; dispatch checks the folder again.
    if (!collisionPolicy && draft.collision) collisionPolicy = draft.collisionPolicy;
    if (!acceptUnresolved && draft.unresolved?.length) {
      choices.querySelector('button')?.focus();
      return;
    }
    ++draft.revision;
    draft.sending = true;
    draft.error = '';
    model.notice = '';
    closeSuggestions();
    renderComposer();
    try {
      const result = await api.sendRoomMessage({ ...requestFor(model), ...(collisionPolicy && { collisionPolicy }),
        ...(acceptUnresolved && { acceptUnresolved }) });
      if (result.ok) {
        model.draft = newDraft();
        saveDraft(model);
        if (current === model) editor.value = '';
      } else {
        draft.ambiguity = result.ambiguity;
        draft.collision = result.collision || draft.collision;
        draft.unresolved = result.unresolved;
        if (result.error) draft.error = errorLabels[result.error] || 'Could not send the Room message.';
      }
    } catch {
      draft.error = 'Could not send the Room message.';
    } finally {
      draft.sending = false;
      if (current === model && visible) {
        renderComposer();
        if (draft.ambiguity || draft.unresolved) choices.querySelector('button')?.focus();
        else if (!content.contains(document.activeElement)) editor.focus();
      }
    }
  }

  async function mutate(model, operation, errorText) {
    if (model.mutating) return;
    model.mutating = true;
    model.notice = '';
    if (current === model && visible) render();
    try {
      const result = await operation();
      if (result?.ok === false) model.notice = errorLabels[result.error] || errorText;
    } catch {
      model.notice = errorText;
    } finally {
      model.mutating = false;
      if (current === model && visible) render();
    }
  }

  function act(model, action, messageId, sessionId) {
    return mutate(model, () => api.actOnRoomDelivery({
      projectId: model.project.id, action, ...(messageId && { messageId, sessionId }),
    }), 'Could not update the delivery.');
  }

  function launch(model, id) {
    return mutate(model, async () => {
      await hooks.startSession(model.project.id, id);
    }, 'Could not start the agent session.');
  }

  async function createWorktree(model, p) {
    const branch = await hooks.worktreeBranch(p.label);
    if (!branch || model !== current || !visible) return;
    const draft = model.draft;
    const revision = draft.revision;
    return mutate(model, async () => {
      const result = await api.sendRoomMessage({ ...requestFor(model), preview: true });
      if (!result.ok || !result.preview) throw new Error('Could not resolve delivery');
      const sessionId = await hooks.startSession(model.project.id, p.agentId, branch);
      if (model.draft !== draft || draft.revision !== revision) return;
      draft.target = result.preview.mentions.map((mention) => mention.sessionId === p.sessionId ? sessionId : mention.sessionId);
      draftChanged(model);
      if (model === current && visible) editor.focus();
    }, 'Could not create the worktree session.');
  }

  // Each press moves to the next delivery that needs attention, wrapping after the last.
  find('.room-attention').onclick = () => {
    const model = current;
    const open = attention(model);
    const key = (item) => item.messageId + '\n' + item.sessionId;
    const next = open[(open.findIndex((item) => key(item) === model.lastAttention) + 1) % open.length];
    if (!next) return;
    model.lastAttention = key(next);
    const card = jumpTo(next.messageId);
    const row = card && [...card.querySelectorAll('.room-delivery')].find((node) => node.dataset.sessionId === next.sessionId);
    (row?.querySelector('button') || card)?.focus({ preventScroll: true });
  };

  searchBox.oninput = () => {
    current.filter.query = searchBox.value;
    applyFilter(current);
  };
  searchBox.onkeydown = (event) => {
    if (event.key === 'Escape' && searchBox.value) {
      event.preventDefault();
      event.stopPropagation();
      searchBox.value = '';
      searchBox.oninput();
    }
  };
  filterSelect.onchange = () => {
    current.filter.who = filterSelect.value;
    applyFilter(current);
  };
  find('.room-filter-clear').onclick = () => {
    clearFilter(current);
    searchBox.focus();
  };

  mode.onchange = () => {
    const model = current;
    const routingMode = mode.value;
    mutate(model, () => api.setRoomMode({ projectId: model.project.id, routingMode }), 'Could not change routing mode.');
  };

  find('.room-clear').onclick = async () => {
    const model = current;
    if (await hooks.confirmClear(model.project.name) && models.get(model.project.id) === model) {
      mutate(model, () => api.clearRoom(model.project.id), 'Could not clear the Room.');
    }
  };

  const mcpDialog = document.querySelector('#room-mcp-dialog');
  const mcpSnippet = document.querySelector('#room-mcp-snippet');
  const mcpCopy = document.querySelector('#room-mcp-copy');
  const mcpFeedback = document.querySelector('#room-mcp-feedback');
  find('.room-mcp').onclick = async () => {
    const model = current;
    try {
      const result = await api.getRoomMcpSnippet();
      if (model !== current || !visible || mcpDialog.open) return;
      mcpFeedback.textContent = '';
      mcpSnippet.textContent = result.jsonExample;
      mcpDialog.showModal();
    } catch {
      if (model === current && visible) {
        model.notice = 'MCP setup is unavailable.';
        renderComposer();
      }
    }
  };
  mcpCopy.onclick = async () => {
    try {
      await api.copyText(mcpSnippet.textContent);
      mcpFeedback.textContent = 'Setup copied.';
    } catch {
      mcpFeedback.textContent = 'Could not copy the setup.';
    }
  };

  return {
    configure(next) { hooks = next; },
    sync,
    show,
    focus() { if (visible) editor.focus(); },
    sidebarRow(projectId, members, active, open) {
      const row = button('Team Room', open, 'nav-row room-nav');
      row.classList.toggle('active', active);
      row.setAttribute('aria-pressed', String(active));
      row.dataset.sidebarFocus = 'room:' + projectId;
      const dots = element('span', 'room-nav-dots');
      for (const session of members.slice(0, 4)) dots.append(dot(session.agentId));
      row.prepend(dots);
      row.append(element('span', 'room-unread'));
      const model = models.get(projectId);
      model.badge = row;
      badge(model);
      return row;
    },
  };
})();
