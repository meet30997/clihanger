'use strict';

const crypto = require('crypto');
const t = require('./tmux');
const store = require('./store');
const { loadAgents } = require('./agents');

const POLL_MS = 2000;
const IDLE_POLLS = 2;   // ~4s of no change before we stop calling it "working"
// A screen change this soon after you typed, opened, resized, or left a session
// is the TUI repainting for you, not the agent working (ADR-076).
const USER_ECHO_MS = 4000;
// A launch types its command into a shell. Until the CLI takes the pane over, a
// foreground shell means it is still starting, for at most this long (ADR-119).
const STARTUP_MS = 15000;
// How long the CLI must hold the pane to count as started. Codex draws a prompt
// about 0.4 s after launch and finishes its footer within another 0.6 s (ADR-122).
const STARTED_MS = 1500;

const VALID_STATUSES = new Set(['working', 'needs_input', 'idle', 'exited']);

/** sessionId → { hash, unchanged, status, promptKind, seen, userActivityAt, … } */
const memory = new Map();
let timer = null;
/** The session whose terminal is on screen in a focused window, or null. */
let viewer = null;

/** Shells we consider "the agent has exited". */
const SHELLS = new Set(['zsh', 'bash', 'fish', 'sh', 'dash', 'tcsh']);

/**
 * Prompt patterns. Agents phrase permission requests differently, so this
 * is deliberately broad. Tune it as you notice misses.
 */
const PROMPT_PATTERNS = [
  /\(y\/n\)/i,
  /\[y\/N\]/i,
  /\[Y\/n\]/i,
  /\bdo you want to\b/i,
  /\bwould you like to\b/i,
  /\ballow\b.*\?/i,
  /\bproceed\b\s*\?/i,
  /\bapprove\b/i,
  /\bpress\s+(y|enter)\b/i,
  /❯\s*$/m,
  /›\s*$/m,
  /\b1\.\s*yes\b/i,
];

// Glyphs a TUI blinks in place while it waits, e.g. the bullet beside a tool
// call that needs approval. Hashing them as spaces keeps a blink from reading
// as output (ADR-077); real output still adds text.
const BLINKING_GLYPHS = /⏺/g;

function hash(text) {
  return crypto.createHash('sha1').update(text.replace(BLINKING_GLYPHS, ' ')).digest('hex');
}

// A choice list drawn with the chat prompt's marker (Claude's folder-trust
// dialog has no numbers: `❯ No, exit`) is told apart by its footer, which must
// be in the bottom lines so a reply quoting it is not a menu (ADR-078).
const MENU_FOOTER = /\benter\s+(?:to\s+)?(?:confirm|continue|select)\b|^↑\/↓ Navigate · tab Amend$/iu;
const MENU_ITEM = /^\d+[.)]\s/;

/**
 * The lowest line in the tail matching the agent's own chat prompt, or null.
 * Its captured text is the typed input or the placeholder (`› Ask Codex…`).
 */
function chatPromptLine(tailLines, agent) {
  if (!agent?.chatPromptPattern) return null;
  let re;
  try { re = new RegExp(agent.chatPromptPattern, 'u'); } catch { return null; }
  for (let i = tailLines.length - 1; i >= 0; i--) {
    const match = tailLines[i].match(re);
    if (match) return { text: (match[1] || '').trim(), index: i };
  }
  return null;
}

/**
 * What the agent has written: the screen above its own input line. The input
 * line and everything under it (footer, status line, background-task list)
 * repaint on their own while the agent waits, so they are not output (ADR-088).
 * A menu drawn with the input marker (`❯ 1. Yes`) is output; the whole screen counts.
 */
function outputArea(screen, agent) {
  const lines = screen.trimEnd().split('\n');
  const tailStart = Math.max(0, lines.length - 12);
  const chat = chatPromptLine(lines.slice(tailStart), agent);
  if (!chat || MENU_ITEM.test(chat.text)) return lines.join('\n');
  return lines.slice(0, tailStart + chat.index).join('\n').trimEnd();
}

/**
 * Extract a readable excerpt of the agent's reply above its composer chrome.
 * Returns null if no reply content is visible above the prompt.
 */
function extractTurnExcerpt(screen, agent, seq) {
  if (typeof screen !== 'string' || !screen.trim()) return null;
  const area = outputArea(screen.replace(SGR, ''), agent);
  let lines = area.split('\n').map((l) => l.trimEnd());
  const isChrome = (l) => !l.trim() || isRule(l) || COMPOSER_NOTICE.test(l);
  while (lines.length && isChrome(lines.at(-1))) lines.pop();
  if (seq != null) {
    // Only rows below this prompt belong to its turn. Without the prompt on
    // screen, or with nothing under it, nothing can be attributed to the turn.
    const marker = `[Team Room #${seq} `;
    const idx = lines.findLastIndex((l) => l.includes(marker));
    if (idx < 0) return null;
    // The submitted prompt wraps over several rows and ends at a blank one.
    let start = idx + 1;
    while (start < lines.length && lines[start].trim()) start++;
    while (start < lines.length && !lines[start].trim()) start++;
    lines = lines.slice(start);
  }
  while (lines.length && isChrome(lines[0])) lines.shift();
  while (lines.length && isChrome(lines.at(-1))) lines.pop();
  if (!lines.length) return null;
  let truncated = false;
  if (lines.length > 16) {
    lines = lines.slice(-16);
    truncated = true;
  }
  let text = lines.join('\n');
  if (text.length > 1200) {
    text = text.slice(-1200).replace(/^[^\n]*\n/, '');
    truncated = true;
  }
  return truncated ? `…\n${text}` : text;
}

/**
 * `reply`: the agent's input line is at the bottom, empty, typed in, or showing
 * a placeholder, so the turn is over. `approval`: a menu or question the agent
 * is blocked on, including one drawn with the input marker (`❯ 1. Yes`). The
 * input line is checked before the question patterns so a reply that ends in
 * "Would you like me to…?" stays a reply.
 */
function checkPrompt(screen, agent) {
  // only consider the bottom of the screen — that's where prompts live
  const lines = screen.trimEnd().split('\n');
  const tailLines = lines.slice(-12);
  const tailText = tailLines.join('\n');
  const bottom = tailLines.map((l) => l.trim()).filter(Boolean).slice(-3);
  const excerpt = bottom.join('\n').slice(0, 300);
  const chat = chatPromptLine(tailLines, agent);
  if (bottom.some((l) => MENU_FOOTER.test(l))) {
    return { matched: true, pattern: MENU_FOOTER.toString(), kind: 'approval', excerpt };
  }
  if (chat && !MENU_ITEM.test(chat.text)) {
    return { matched: true, pattern: 'agent chat prompt', kind: 'reply', excerpt };
  }
  for (const re of PROMPT_PATTERNS) {
    if (re.test(tailText)) {
      return { matched: true, pattern: re.toString(), kind: 'approval', excerpt };
    }
  }
  return { matched: false };
}

function looksLikePrompt(screen) {
  return checkPrompt(screen).matched;
}

const SGR = /\x1b\[[\d:;]*m/g;
const COMPOSER_RULE = /^\s*[─━╌┄—-]{8,}\s*$/u;
// Claude Code writes the session's name into the rule above its composer.
const TITLED_RULE = /^\s*[─━╌┄—-]{8,} +\S.*? +[─━╌┄—-]+\s*$/u;
const isRule = (line) => COMPOSER_RULE.test(line) || TITLED_RULE.test(line);
const ACTIVE_TURN_FOOTER = /\b(?:esc(?:ape)? to (?:interrupt|cancel|stop)|ctrl\+c to interrupt)\b/i;
/** An interrupt hint near the composer, above it (Codex) or below it, means a turn is running. */
const hasActiveTurnFooter = (screen) =>
  screen.replace(SGR, '').trimEnd().split('\n').slice(-12).some((l) => ACTIVE_TURN_FOOTER.test(l));
const COMPOSER_SHORTCUTS = /^\s*← for agents · \? for shortcuts(?:\s|$)/u;
const DRAFT_SHORTCUTS = /^\s*tab to queue message(?:\s|$)/i;
const INLINE_SHORTCUTS = /^\? for shortcuts(?= {2,}\S)/u;
const COMPOSER_NOTICE = /^\s*(?:ctrl\+g to edit in Vim · )?✔ Update installed · Restart (?:to update|t…)$/u;
const AUTO_MODE_PLACEHOLDER = 'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)';
const WELCOME_ART_ROW = /^\s*[\u2800-\u28ff][\s\u2800-\u28ff]*$/u;
// A dismissible tip under the last reply, removed once the composer holds a draft.
const TURN_TIP = /^\s*└\s*Tip:\s/u;

/** Rows without a turn tip and its wrapped continuation rows. */
function withoutTurnTips(rows) {
  const kept = [];
  let inTip = false;
  for (const line of rows) {
    if (TURN_TIP.test(line)) { inTip = true; continue; }
    if (inTip && /^\s{4,}\S/u.test(line)) continue;
    inTip = false;
    kept.push(line);
  }
  return kept;
}

function composerHasFooter(lines, row, hasDraft = false) {
  const first = lines.slice(row + 1).find((line) => line.trim());
  if (!first || COMPOSER_RULE.test(first)) return true;
  if (lines[row + 1] || !/^ {2}\S.* · (?:\/|~\/)/u.test(lines[row + 2] || '')) return false;
  const rest = lines.slice(row + 3);
  const last = rest.findLastIndex(Boolean);
  const hasShortcuts = rest.some((line) => COMPOSER_SHORTCUTS.test(line) || (hasDraft && DRAFT_SHORTCUTS.test(line)));
  return (hasShortcuts || hasDraft) &&
    rest.slice(0, last + 1).every((line) => /^ {2}\S/u.test(line) || COMPOSER_SHORTCUTS.test(line) || (hasDraft && DRAFT_SHORTCUTS.test(line)));
}

function draftRowsMatch(rows, expected, indentation) {
  let rowIndex = 0;
  for (const expectedLine of expected) {
    if (rowIndex >= rows.length) return false;
    let remaining = expectedLine.trimEnd();
    while (rowIndex < rows.length) {
      const raw = rows[rowIndex++];
      const line = rowIndex > 1 && raw.startsWith(indentation) ? raw.slice(indentation.length) : raw;
      if (line === remaining || raw === remaining) break;
      if (!line || !remaining.startsWith(line) || rowIndex === rows.length) return false;
      // Renderers can wrap at a space or inside a long word.
      remaining = remaining.slice(line.length).trimStart();
    }
  }
  return rowIndex === rows.length;
}

/**
 * Agents hide footer hints while the composer holds a draft. Text that only goes
 * missing is safe to submit past. New text may be a picker or menu that would
 * take the Enter (ADR-121).
 */
function footerOnlyLost(before, after) {
  const parts = (rows) => rows.flatMap((line) => line.trim().split(/ {2,}| · /)).filter(Boolean);
  const old = parts(before);
  let from = 0;
  return parts(after).every((part) => {
    const at = old.indexOf(part, from);
    if (at >= 0) from = at + 1;
    return at >= 0 || /^tab to queue message$/i.test(part);
  });
}

/** A status classification can recognize a reply even while its composer has a draft. */
function inspectRoomComposer(pane, agent, draft) {
  if (SHELLS.has(pane.command)) return { state: 'exited' };
  const lines = pane.lines.map((line) => line.replace(SGR, '').trimEnd());
  const screen = lines.join('\n');
  const classification = checkPrompt(screen, agent);
  if (classification.kind === 'approval') return { state: 'approval' };
  if (draft) {
    const { text, before, composer } = draft;
    const expected = text.split('\n');
    const prefix = composer.prefix;
    const prior = before.lines.map((line) => line.replace(SGR, '').trimEnd());
    if (pane.width !== before.width || pane.height !== before.height || !composerHasFooter(lines, pane.row, true) ||
        !footerOnlyLost(prior.slice(before.row + 1), lines.slice(pane.row + 1))) {
      const below = (rows, row) => rows.slice(row + 1)
        .filter((line) => line && !COMPOSER_RULE.test(line)).join('\n').slice(0, 600);
      return pane.width !== before.width || pane.height !== before.height
        ? { state: 'unknown', cause: 'resized' }
        : { state: 'unknown', cause: 'footer', footers: [below(prior, before.row), below(lines, pane.row)] };
    }
    const output = (rows) => {
      const shown = withoutTurnTips(rows);
      const retained = composer.placeholder ? shown.filter((line) => !WELCOME_ART_ROW.test(line)) : shown;
      const rule = retained.at(-1) || '';
      let text = retained.join('\n');
      // A CLI's own hints sit right-aligned just above the composer's rule, and
      // change while it holds a draft.
      const above = retained.at(-2) || '';
      const hint = above.search(/\S/u) >= pane.width / 2;
      if (isRule(rule) && (hint || COMPOSER_NOTICE.test(above))) {
        text = `${retained.slice(0, -2).join('\n').trimEnd()}\n${rule}`;
      }
      // Codex leaves blank rows where its welcome art was.
      return text.split('\n').filter(Boolean).join('\n');
    };
    const oldOutput = output(prior.slice(0, before.row));
    let cause = 'draft_missing';
    for (let start = Math.min(before.row, pane.row - expected.length + 1); start >= 0; start--) {
      if (!lines[start].startsWith(prefix)) continue;
      const newOutput = output(lines.slice(0, start));
      // Growing the composer may scroll earlier output off the screen.
      if (oldOutput !== newOutput && (!newOutput || !oldOutput.endsWith('\n' + newOutput))) {
        cause = 'output_changed';
        continue;
      }
      const rows = [lines[start].slice(prefix.length).replace(/^[ \u00a0]/u, ''), ...lines.slice(start + 1, pane.row + 1)];
      if (draftRowsMatch(rows, expected, ' '.repeat(before.col))) return { state: 'draft' };
    }
    return { state: 'unknown', cause };
  }
  if (classification.kind !== 'reply' || !lines[pane.row] ||
      !composerHasFooter(lines, pane.row) || hasActiveTurnFooter(screen)) {
    return { state: 'unknown' };
  }
  const chat = chatPromptLine(lines, agent);
  if (!chat || chat.index !== pane.row) return { state: 'unknown' };
  if (!chat.text) {
    const prefix = lines[pane.row];
    return pane.col === prefix.length || pane.col === prefix.length + 1
      ? { state: 'ready', prefix } : { state: 'unknown' };
  }
  // Some composers paint a dim or gray hint beginning at the cursor. Match
  // full-text dim/gray styling at pane.col so a typed draft at Home cannot pass.
  const line = lines[pane.row];
  const offset = line.length - chat.text.length;
  const styled = pane.lines[pane.row].match(/\x1b\[[\d;]*m[^\x1b]+/g) || [];
  const dimmedPlaceholder = styled.some((part) => /^\x1b\[(?:\d+;)*(?:2|90)(?:;\d+)*m/.test(part)
    && part.replace(/^\x1b\[[\d;]*m/, '').trimEnd() === chat.text);
  // This unstyled hint shares a footer with the shortcuts label, which is hidden for typed drafts.
  const autoModePlaceholder = chat.text === AUTO_MODE_PLACEHOLDER &&
    COMPOSER_RULE.test(lines[pane.row + 1] || '') && INLINE_SHORTCUTS.test(lines[pane.row + 2] || '');
  if (offset !== pane.col || (!dimmedPlaceholder && !autoModePlaceholder)) return { state: 'unknown' };
  return { state: 'ready', prefix: line.slice(0, offset).trimEnd(), placeholder: true };
}

/**
 * Whether a pane showing a shell belongs to a launch whose CLI has not appeared
 * yet. `foreground` is the last non-shell command seen there. One sighting can
 * be a program run by the shell's own startup files, so the CLI counts as
 * started once the same command has been in front for STARTED_MS.
 */
function isStarting(session, foreground) {
  if (foreground?.launch === session.createdAt && foreground.started) return false;
  return Date.now() - session.createdAt < STARTUP_MS;
}

function noteForeground(session, command) {
  const entry = memory.get(session.id) || {};
  const last = entry.foreground;
  if (last?.launch === session.createdAt && last.command === command) {
    if (Date.now() - last.since >= STARTED_MS) last.started = true;
    return;
  }
  const started = last?.launch === session.createdAt && last.started;
  memory.set(session.id, {
    ...entry, foreground: { launch: session.createdAt, command, since: Date.now(), started },
  });
}

async function classify(session) {
  const [capture, panes] = await Promise.all([
    t.capturePane(session.tmuxName, 30, true).then((screen) => ({ screen }), (error) => ({ error })),
    t.listPanes(),
  ]);

  const pane = panes.find((p) => p.name === session.tmuxName);
  if (!pane) return { status: 'gone', reason: 'Pane no longer exists in tmux' };
  if (capture.error) throw capture.error;
  const { screen } = capture;
  const launcher = loadAgents()[session.agentId];
  if (SHELLS.has(pane.command) && launcher?.kind !== 'shell') {
    if (isStarting(session, memory.get(session.id)?.foreground)) {
      return { status: 'working', unchanged: 0, first: true, reason: 'Waiting for the agent to start' };
    }
    return { status: 'exited', reason: `Foreground process is shell (${pane.command})` };
  }
  if (launcher?.kind !== 'shell') noteForeground(session, pane.command);
  // An interrupt hint near the composer means a turn is running, unlike a bare
  // screen change, which a submitted prompt alone also causes.
  const activeTurn = hasActiveTurnFooter(screen);
  return { ...classifyScreen(), activeTurn };

  function classifyScreen() {
    const h = hash(outputArea(screen, launcher));
    const prev = memory.get(session.id) || { hash: null, unchanged: 0 };

    // Fresh or first-observed sessions already sitting at a reply prompt with no
    // active-turn footer are ready immediately instead of waiting for IDLE_POLLS.
    const starting = launcher?.kind !== 'shell' && isStarting(session, prev.foreground);
    if (!starting && (!prev.hash || prev.fresh)) {
      const promptCheck = checkPrompt(screen, launcher);
      const tailLines = screen.replace(SGR, '').trimEnd().split('\n').slice(-12);
      if (promptCheck.matched && promptCheck.kind === 'reply' && !tailLines.some((l) => ACTIVE_TURN_FOOTER.test(l))) {
        return {
          status: 'needs_input',
          hash: h,
          unchanged: IDLE_POLLS,
          promptKind: 'reply',
          first: !prev.hash,
          reason: `Prompt pattern matched: ${promptCheck.pattern}`,
          excerpt: promptCheck.excerpt,
        };
      }
    }

    // Nothing to compare the first screen with, so it is not evidence of work.
    if (!prev.hash) {
      return { status: 'working', hash: h, unchanged: 0, first: true, reason: 'First observation; awaiting output stability (~4s)' };
    }

    if (h !== prev.hash) {
      if (prev.status && prev.userActivityAt && Date.now() - prev.userActivityAt < USER_ECHO_MS) {
        return {
          status: prev.status,
          hash: h,
          unchanged: prev.unchanged,
          promptKind: prev.promptKind,
          echo: true,
          reason: 'Screen changed after your input or resize',
          excerpt: prev.tailExcerpt,
        };
      }
      return { status: 'working', hash: h, unchanged: 0, changed: true, reason: 'Terminal screen content updated' };
    }

    const unchanged = prev.unchanged + 1;

    if (unchanged < IDLE_POLLS) {
      return { status: 'working', hash: h, unchanged, reason: 'Awaiting output stability (~4s)' };
    }
    const promptCheck = checkPrompt(screen, launcher);
    if (promptCheck.matched) {
      return {
        status: 'needs_input',
        hash: h,
        unchanged,
        promptKind: promptCheck.kind,
        reason: `Prompt pattern matched: ${promptCheck.pattern}`,
        excerpt: promptCheck.excerpt,
      };
    }
    return {
      status: 'idle',
      hash: h,
      unchanged,
      reason: 'Screen unchanged; no prompt pattern matched',
    };
  }
}

let pollCallbacks = null;

async function pollOne(session) {
  if (!session?.tmuxName) return;
  const { onChange, onGone, onObservation } = pollCallbacks || {};
  let res;
  const startedAt = Date.now();
  try {
    res = await classify(session);
  } catch (err) {
    // Keep the last known status, but say it is no longer being observed.
    const previous = memory.get(session.id);
    if (previous) {
      const staleEntry = {
        ...previous,
        stale: true,
        reason: `Observation unavailable; previous status is stale: ${err.message}`,
        tailExcerpt: null,
      };
      memory.set(session.id, staleEntry);
      if (!previous.stale && VALID_STATUSES.has(staleEntry.status) && onChange) {
        onChange(changePayload(session.id, staleEntry, staleEntry.status));
      }
    }
    return;
  }
  const entry = memory.get(session.id) || {};
  const status = res.status;
  const prev = entry.status;
  const now = Date.now();

  let waitingSince = entry.waitingSince || null;
  let snoozed = entry.snoozed || false;
  if (status === 'needs_input') {
    if (prev !== 'needs_input') {
      waitingSince = now;
      snoozed = false;
    }
  } else {
    waitingSince = null;
    snoozed = false;
  }

  const newEntry = {
    ...entry,
    hash: res.hash !== undefined ? res.hash : entry.hash,
    unchanged: res.unchanged !== undefined ? res.unchanged : entry.unchanged,
    status,
    prevStatus: prev,
    transitionedAt: prev !== status ? now : (entry.transitionedAt || now),
    waitingSince,
    snoozed,
    promptKind: status === 'needs_input' ? (res.promptKind || null) : null,
    // Only your next turn makes an acknowledged reply new again (ADR-090).
    seen: !!entry.seen,
    // Until the screen is seen changing, leaving the first observation is
    // not a transition worth a notification (ADR-082).
    baseline: !!res.first || (!!entry.baseline && !res.changed),
    stale: false,
    reason: res.reason,
    activeTurn: !!res.activeTurn,
    tailExcerpt: res.excerpt || null,
    source: 'poll',
    unannounced: false,
  };
  markSeenIfViewed(session.id, newEntry);
  markSeenIfUnused(newEntry);
  memory.set(session.id, newEntry);

  if (status === 'gone') {
    // Session disappeared from tmux externally: trigger reconciliation
    if (entry.status !== status && onGone) onGone(session.id);
  } else if (VALID_STATUSES.has(status) && (entry.status !== status || entry.unannounced
      || entry.promptKind !== newEntry.promptKind || !!entry.seen !== newEntry.seen || !!entry.stale)) {
    if (onChange) onChange(changePayload(session.id, newEntry, prev));
  }
  onObservation?.(session, startedAt);
}

/**
 * Poll a single session immediately only if it is unpolled, fresh, baseline, or stale.
 * Avoids advancing `unchanged` early on a normal active working session.
 */
async function pollIfFresh(sessionId) {
  const session = store.load().sessions.find((s) => s.id === sessionId);
  if (!session?.tmuxName) return;
  const entry = memory.get(sessionId);
  if (!entry || !entry.hash || entry.fresh || entry.baseline || entry.stale) {
    await pollOne(session);
  }
}

/**
 * @param {(payload: {sessionId: string, status: string, prev: string, waitingSince?: number, snoozed?: boolean, promptKind?: string, seen?: boolean, stale?: boolean, reason?: string, tailExcerpt?: string}) => void} onChange
 * @param {(sessionId: string) => void} [onGone]
 * @param {(session: object, startedAt: number) => void} [onObservation]
 */
function start(onChange, onGone, onObservation) {
  stop();
  pollCallbacks = { onChange, onGone, onObservation };
  timer = setInterval(async () => {
    const { sessions } = store.load();
    const currentSessionIds = new Set(sessions.map((s) => s.id));
    for (const id of memory.keys()) {
      if (!currentSessionIds.has(id)) memory.delete(id);
    }
    for (const session of sessions) {
      // A parked session has no tmux session to look at; it is not gone, it has
      // not started yet. Classifying it would report `gone` forever.
      if (!session.tmuxName) continue;
      await pollOne(session);
    }
  }, POLL_MS);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  pollCallbacks = null;
}

function setStatus(sessionId, newStatus, onChange, reason = 'Reported via hook') {
  if (!VALID_STATUSES.has(newStatus)) {
    return false;
  }
  const entry = memory.get(sessionId) || {};
  const prev = entry.status;
  const now = Date.now();
  let waitingSince = entry.waitingSince || null;
  let snoozed = entry.snoozed || false;
  if (newStatus === 'needs_input') {
    if (prev !== 'needs_input') {
      waitingSince = now;
      snoozed = false;
    }
  } else {
    waitingSince = null;
    snoozed = false;
  }
  const newEntry = {
    ...entry,
    status: newStatus,
    prevStatus: prev,
    transitionedAt: prev !== newStatus ? now : (entry.transitionedAt || now),
    waitingSince,
    snoozed,
    // A hook does not say whether it is reporting a finished turn or a question.
    promptKind: null,
    seen: !!entry.seen,
    baseline: false,
    stale: false,
    reason,
    tailExcerpt: null,
    source: 'hook',
  };
  markSeenIfViewed(sessionId, newEntry);
  markSeenIfUnused(newEntry);
  memory.set(sessionId, newEntry);
  if (entry.status !== newStatus || !!entry.seen !== newEntry.seen || !!entry.stale) {
    if (onChange) onChange(changePayload(sessionId, newEntry, prev));
  }
  return true;
}

/**
 * A finished turn can be acknowledged by looking at it. A question the agent is
 * blocked on (`approval`) stays waiting until it is answered.
 */
function isAcknowledgeable(entry) {
  return entry.status === 'idle' || (entry.status === 'needs_input' && entry.promptKind === 'reply');
}

function markSeenIfViewed(sessionId, entry) {
  if (viewer === sessionId && isAcknowledgeable(entry)) entry.seen = true;
}

/**
 * A session started in this run that you have not sent anything yet is not
 * waiting for you: its empty prompt is not a reply (ADR-082). Questions are.
 */
function markSeenIfUnused(entry) {
  if (entry.fresh && isAcknowledgeable(entry)) entry.seen = true;
}

/**
 * `seen` sticks from the moment you acknowledge a finished turn until you send
 * the next one: whatever the agent draws meanwhile (Claude's `※ recap`, tips,
 * banners) is not a new reply (ADR-090). It never applies to a question.
 */
function isSeen(entry) {
  return !!entry.seen && isAcknowledgeable(entry);
}

function changePayload(sessionId, entry, prev) {
  return {
    sessionId,
    status: entry.status,
    prev,
    waitingSince: entry.waitingSince || null,
    snoozed: !!entry.snoozed,
    promptKind: entry.promptKind || null,
    seen: isSeen(entry),
    stale: !!entry.stale,
    baseline: !!entry.baseline,
    reason: entry.reason,
    tailExcerpt: entry.tailExcerpt || null,
  };
}

/** Whether a status entry belongs in "Waiting for you". */
function isWaiting(entry) {
  return !!entry && entry.status === 'needs_input' && !entry.snoozed
    && !(entry.promptKind === 'reply' && isSeen(entry));
}

/** The next few seconds of screen changes in this session are a repaint for you. */
function noteUserActivity(sessionId) {
  const entry = memory.get(sessionId);
  if (entry) entry.userActivityAt = Date.now();
}

/**
 * You typed without Enter. At a question that can be the answer (Claude's menus
 * take a bare `1`), so what the agent does next is for you.
 */
function noteUserKeys(sessionId) {
  noteUserActivity(sessionId);
  const entry = memory.get(sessionId);
  if (entry?.status === 'needs_input' && entry.promptKind === 'approval') entry.seen = false;
}

/** The session was started in this run; it stays unused until your first turn. */
function noteFresh(sessionId) {
  // Nothing seen before this launch describes it. Without a status the entry
  // would read as idle, which Room takes as ready for a prompt.
  memory.set(sessionId, {
    status: 'working', fresh: true, baseline: true, unannounced: true, reason: 'Waiting for the agent to start',
  });
}

/** You submitted input to the session, so what it does next is for you. */
function noteUserTurn(sessionId) {
  const entry = memory.get(sessionId);
  if (!entry) return;
  entry.fresh = false;
  entry.seen = false;
}

/** Record which session is on screen (null: none, or the window is not focused). */
function setViewer(sessionId, onChange) {
  if (viewer === sessionId) return;
  // Both the one you leave and the one you open can repaint at the new size.
  for (const id of [viewer, sessionId]) if (id) noteUserActivity(id);
  viewer = sessionId;
  const entry = sessionId && memory.get(sessionId);
  if (!entry || entry.seen) return;
  markSeenIfViewed(sessionId, entry);
  if (entry.seen && onChange && VALID_STATUSES.has(entry.status)) {
    onChange(changePayload(sessionId, entry, entry.status));
  }
}

function snooze(sessionId, snoozed = true, onChange) {
  const entry = memory.get(sessionId);
  if (!entry) return false;
  entry.snoozed = !!snoozed;
  memory.set(sessionId, entry);
  if (onChange) onChange(changePayload(sessionId, entry, entry.status));
  return true;
}

function getDetails(sessionId) {
  const entry = memory.get(sessionId);
  if (!entry) return null;
  return {
    status: entry.status || 'idle',
    waitingSince: entry.waitingSince || null,
    snoozed: !!entry.snoozed,
    promptKind: entry.promptKind || null,
    seen: isSeen(entry),
    stale: !!entry.stale,
    transitionedAt: entry.transitionedAt || null,
    reason: entry.reason || 'No observation recorded yet',
    tailExcerpt: entry.tailExcerpt || null,
    source: entry.source || 'poll',
  };
}

/** Whether the latest poll saw an active-turn footer. Not part of `status:details`. */
function hasActiveTurn(sessionId) {
  const entry = memory.get(sessionId);
  return !!(entry?.activeTurn && !entry.stale);
}

function snapshot() {
  const out = {};
  for (const [id, entry] of memory) {
    if (VALID_STATUSES.has(entry.status)) {
      out[id] = entry.status;
    } else {
      out[id] = 'idle';
    }
  }
  return out;
}

module.exports = {
  start,
  stop,
  pollIfFresh,
  setStatus,
  setViewer,
  noteUserActivity,
  noteUserKeys,
  noteFresh,
  noteUserTurn,
  isWaiting,
  snooze,
  getDetails,
  hasActiveTurn,
  snapshot,
  classify,
  checkPrompt,
  inspectRoomComposer,
  outputArea,
  extractTurnExcerpt,
  memory,
  PROMPT_PATTERNS,
  VALID_STATUSES,
};
