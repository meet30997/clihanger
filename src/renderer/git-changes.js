'use strict';

/**
 * Changes inspector: every changed file as one stacked, collapsible diff,
 * compared against HEAD, the last submitted prompt, the session start, or the
 * branch base. Lines take review comments, which go to the session's agent as
 * a typed prompt; nothing here changes Git state.
 */
const gitChanges = (() => {
  const $q = (selector) => document.querySelector(selector);
  const panel = $q('#git-changes');
  const compare = $q('#git-compare');
  const count = $q('#git-changes-count');
  const status = $q('#git-changes-status');
  const review = $q('#git-review');
  const list = $q('#git-changes-list');
  const diff = $q('#git-diff');
  const refreshButton = $q('#git-changes-refresh');
  const collapseAll = $q('#git-collapse-all');
  const commentsBar = $q('#git-comments-bar');
  const commentsCount = $q('#git-comments-count');
  const sendButton = $q('#git-comments-send');
  const insertButton = $q('#git-comments-insert');
  const clearButton = $q('#git-comments-clear');

  // Main serves unchanged folders from a watcher-validated cache, so polling
  // continues in the background at a slower pace instead of going stale.
  const refreshMs = 3000;
  const backgroundRefreshMs = 10000;
  const FILE_LINE_LIMIT = 3000;
  const TOTAL_LINE_LIMIT = 20000;
  const HIGHLIGHT_LINE_LIMIT = 3000;
  let requestedFile = null;
  const statusLabels = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed' };
  const emptyText = {
    uncommitted: 'No uncommitted changes.',
    session: 'No changes since this session started.',
    branch: 'No changes against the branch base.',
  };
  const validScopes = new Set(['uncommitted', 'session', 'branch']);

  let hooks = { commentTarget: () => null, deliver: () => {}, pathMenu: () => {} };
  let target;
  const savedScope = localStorage.getItem('hangar.changesScope');
  let preferredScope = validScopes.has(savedScope) ? savedScope : 'session';
  let scope = 'uncommitted';
  let generation = 0;
  let timer;
  let visible = false;
  let latest;
  let latestSnapshot;
  let deferred = false;
  let composer = null;
  let lastCanComment = false;
  const collapsed = new Set();
  const expanded = new Set();
  const filePatches = new Map();
  const commentsByRoot = new Map();
  let highlighter;

  const comments = () => {
    if (!target) return [];
    if (!commentsByRoot.has(target.root)) commentsByRoot.set(target.root, []);
    return commentsByRoot.get(target.root);
  };

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function stats(file) {
    if (file.added === null) return 'binary';
    return `+${file.added} −${file.removed}`;
  }

  function describe(file) {
    if (file.conflict) return 'Conflict';
    return statusLabels[file.status] || 'Changed';
  }

  // ── Syntax colouring ─────────────────────────────────────────────────────
  // One worker, one section at a time. Ranges come back as offsets into the
  // joined line text and are split onto each line's own text node.

  function stopHighlighting() {
    highlighter?.worker.terminate();
    highlighter = undefined;
    for (const name of [...CSS.highlights.keys()]) if (name.startsWith('diff-')) CSS.highlights.delete(name);
  }

  function highlightLater(name, nodes) {
    if (!nodes.length || nodes.length > HIGHLIGHT_LINE_LIMIT) return;
    if (!highlighter) {
      let worker;
      try { worker = new Worker('file-syntax-worker.js'); } catch { return; }
      highlighter = { worker, queue: [], busy: false };
      worker.onmessage = ({ data }) => {
        const job = highlighter.queue.shift();
        highlighter.busy = false;
        if (data && job.nodes.every((node) => node.isConnected)) paint(job, data);
        next();
      };
      worker.onerror = () => stopHighlighting();
    }
    highlighter.queue.push({ name, nodes, starts: [] });
    next();
  }

  function next() {
    if (!highlighter || highlighter.busy || !highlighter.queue.length) return;
    const job = highlighter.queue[0];
    let offset = 0;
    const parts = job.nodes.map((node) => {
      job.starts.push(offset);
      offset += node.data.length + 1;
      return node.data;
    });
    highlighter.busy = true;
    highlighter.worker.postMessage({ name: job.name, text: parts.join('\n') });
  }

  function paint({ nodes, starts }, groups) {
    for (const [group, offsets] of Object.entries(groups)) {
      const name = `diff-${group}`;
      const highlight = CSS.highlights.get(name) || new Highlight();
      let line = 0;
      for (let i = 0; i < offsets.length; i += 2) {
        let start = offsets[i];
        const end = offsets[i + 1];
        while (line < nodes.length - 1 && starts[line + 1] <= start) line++;
        let at = line;
        while (start < end && at < nodes.length) {
          const lineEnd = starts[at] + nodes[at].data.length;
          const stop = Math.min(end, lineEnd);
          if (stop > start) {
            const range = new Range();
            range.setStart(nodes[at], start - starts[at]);
            range.setEnd(nodes[at], stop - starts[at]);
            highlight.add(range);
          }
          at++;
          start = starts[at] ?? end;
        }
      }
      CSS.highlights.set(name, highlight);
    }
  }

  // ── Rendering ────────────────────────────────────────────────────────────

  function splitPatch(patch) {
    if (!patch) return [];
    return patch.split(/^(?=diff --git )/m).filter((chunk) => chunk.startsWith('diff --git '));
  }

  function lineCount(chunk) {
    let n = 0;
    for (let i = chunk.indexOf('\n'); i !== -1; i = chunk.indexOf('\n', i + 1)) n++;
    return n;
  }

  function renderLines(file, chunk, body) {
    const allowComments = !!hooks.commentTarget();
    const codeNodes = [];
    let oldLine = null;
    let newLine = null;
    const lines = chunk.replace(/\n$/, '').split('\n');
    for (const line of lines) {
      if (/^(diff --git |index |--- |\+\+\+ )/.test(line) && oldLine === null) continue;
      const row = element('div', 'git-diff-line');
      const oldGutter = element('span', 'git-diff-gutter');
      const newGutter = element('span', 'git-diff-gutter');
      oldGutter.setAttribute('aria-hidden', 'true');
      newGutter.setAttribute('aria-hidden', 'true');
      const code = element('span', 'git-diff-code');
      const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (range) {
        oldLine = Number(range[1]);
        newLine = Number(range[2]);
        row.classList.add('git-diff-hunk');
        code.textContent = line;
      } else if (oldLine !== null && /^[ +-]/.test(line)) {
        const kind = line[0];
        const text = line.slice(1);
        code.append(document.createTextNode(text || ''));
        if (text) codeNodes.push(code.firstChild);
        if (kind === '+') {
          row.classList.add('git-diff-add');
          newGutter.textContent = newLine;
          row.dataset.side = 'new';
          row.dataset.line = newLine++;
        } else if (kind === '-') {
          row.classList.add('git-diff-remove');
          oldGutter.textContent = oldLine;
          row.dataset.side = 'old';
          row.dataset.line = oldLine++;
        } else {
          oldGutter.textContent = oldLine++;
          newGutter.textContent = newLine;
          row.dataset.side = 'new';
          row.dataset.line = newLine++;
        }
        row.dataset.text = text;
        if (allowComments) {
          const add = element('button', 'git-line-comment', '+');
          add.title = 'Comment on this line';
          add.setAttribute('aria-label', `Comment on ${file.path} line ${row.dataset.line}`);
          add.onclick = () => openComposer(file.path, row);
          row.append(add);
        }
      } else {
        // Mode changes, renames, binary notices and "\ No newline" markers.
        row.classList.add('git-diff-meta');
        code.textContent = line;
      }
      row.prepend(oldGutter, newGutter);
      row.append(code);
      body.append(row);
    }
    highlightLater(file.path.split('/').pop(), codeNodes);
    for (const comment of comments().filter((item) => item.path === file.path)) placeComment(body, comment);
  }

  function placeComment(body, comment) {
    const rows = [...body.querySelectorAll('.git-diff-line[data-line]')];
    const row = rows.find((candidate) => candidate.dataset.side === comment.side
      && Number(candidate.dataset.line) === comment.line && candidate.dataset.text === comment.text);
    const box = element('div', 'git-comment');
    const text = element('p', '', comment.body);
    const remove = element('button', 'text-button', 'Delete');
    remove.setAttribute('aria-label', 'Delete comment');
    remove.onclick = () => {
      const all = comments();
      const index = all.indexOf(comment);
      if (index !== -1) all.splice(index, 1);
      box.remove();
      updateFooter();
    };
    if (!row) box.prepend(element('small', '', `Line ${comment.line} is no longer in this diff`));
    box.append(text, remove);
    if (row) row.after(box);
    else body.prepend(box);
  }

  function openComposer(file, row) {
    closeComposer();
    const box = element('div', 'git-comment git-comment-composer');
    const input = element('textarea');
    input.rows = 3;
    input.placeholder = 'Comment for the agent…';
    input.setAttribute('aria-label', `Comment on ${file} line ${row.dataset.line}`);
    const actions = element('div', 'git-comment-actions');
    const cancel = element('button', 'text-button', 'Cancel');
    const add = element('button', 'btn-sm btn-primary', 'Add Comment');
    actions.append(cancel, add);
    box.append(input, actions);
    row.after(box);
    composer = box;
    const commit = () => {
      const body = input.value.replace(/[\x00-\x08\x0B-\x1F\x7F]/g, '').trim();
      if (!body) return;
      const comment = { path: file, side: row.dataset.side, line: Number(row.dataset.line), text: row.dataset.text, body };
      comments().push(comment);
      closeComposer();
      placeComment(row.closest('.git-file-body'), comment);
      updateFooter();
    };
    cancel.onclick = () => { closeComposer(); row.querySelector('.git-line-comment')?.focus(); };
    add.onclick = commit;
    input.onkeydown = (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        event.stopPropagation();
        commit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel.onclick();
      }
    };
    input.focus();
  }

  function closeComposer() {
    composer?.remove();
    composer = null;
    if (deferred) {
      deferred = false;
      render();
    }
  }

  function absolutePath(file) {
    return latest?.top ? `${latest.top}/${file}` : null;
  }

  function showMenu(event, file) {
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    hooks.pathMenu({
      x: event.clientX || rect.left,
      y: event.clientY || rect.bottom,
      opener: event.currentTarget,
      sessionId: target.sessionId,
      projectId: target.projectId,
      base: 'repo',
      relativePath: file.path,
      absolutePath: absolutePath(file.path),
      deleted: file.status === 'D',
    });
  }

  function renderSection(file, chunk, budget) {
    const section = element('section', 'git-file');
    section.dataset.path = file.path;
    const header = element('div', 'git-file-header');
    const toggle = element('button', 'git-file-toggle');
    const isCollapsed = collapsed.has(file.path);
    toggle.setAttribute('aria-expanded', String(!isCollapsed));
    const chevron = element('span', 'git-file-chevron', isCollapsed ? '▸' : '▾');
    chevron.setAttribute('aria-hidden', 'true');
    const badge = element('span', `git-change-code${file.conflict ? ' conflict' : ''}`, file.conflict ? '!' : file.status || '?');
    if (!file.conflict && file.status) badge.dataset.git = file.status;
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', describe(file));
    const name = element('span', 'git-change-path', file.originalPath ? `${file.originalPath} → ${file.path}` : file.path);
    toggle.title = `${file.originalPath ? `${file.originalPath} → ` : ''}${file.path}\n${describe(file)}`;
    const numbers = element('span', 'git-change-stats', stats(file));
    toggle.append(chevron, badge, name, numbers);
    toggle.onclick = () => {
      if (collapsed.has(file.path)) collapsed.delete(file.path);
      else collapsed.add(file.path);
      render();
    };
    const more = element('button', 'git-file-more icon-button', '⋯');
    more.setAttribute('aria-label', `Actions for ${file.path}`);
    more.onclick = (event) => showMenu(event, file);
    header.oncontextmenu = (event) => showMenu(event, file);
    header.append(toggle, more);
    section.append(header);
    if (isCollapsed) return { section, used: 0 };

    const body = element('div', 'git-file-body');
    section.append(body);
    const patch = chunk ?? filePatches.get(file.path);
    if (patch === undefined) {
      const load = element('button', 'text-button', 'Show Diff');
      load.onclick = () => loadFilePatch(file);
      body.append(load);
      return { section, used: 0 };
    }
    const lines = lineCount(patch);
    if (!expanded.has(file.path) && (lines > FILE_LINE_LIMIT || lines > budget)) {
      const show = element('button', 'text-button', `Show ${lines.toLocaleString()}-line diff`);
      show.onclick = () => { expanded.add(file.path); render(); };
      body.append(show);
      return { section, used: 0 };
    }
    renderLines(file, patch, body);
    return { section, used: lines };
  }

  async function loadFilePatch(file) {
    const request = generation;
    let result;
    try {
      result = await window.hangar.getGitReview(target.sessionId, target.projectId, scope, file.path, { patch: true });
    } catch {
      result = { error: 'Git diff unavailable.' };
    }
    if (request !== generation) return;
    const content = result.error
      ? `diff --git \n${result.error}`
      : result.truncated
        ? 'diff --git \nThis file diff is too large to preview.'
        : result.patch;
    filePatches.set(file.path, content);
    expanded.add(file.path);
    render();
  }

  function renderScopes() {
    const scopes = latest?.scopes || {};
    for (const button of compare.querySelectorAll('button')) {
      const value = button.dataset.scope;
      let available = true;
      if (value === 'session') available = !!target?.sessionId;
      if (value === 'branch') {
        available = !!scopes.branch;
        button.textContent = scopes.branch ? `vs ${scopes.branch}` : 'Branch';
        button.title = scopes.branch ? `Changes since this branch left ${scopes.branch}` : 'No base branch found';
      }
      button.disabled = !available;
      button.setAttribute('aria-pressed', String(value === scope));
    }
  }

  function render() {
    if (composer) {
      deferred = true;
      return;
    }
    renderScopes();
    stopHighlighting();
    lastCanComment = !!hooks.commentTarget();
    const result = latest;
    const scroll = review.scrollTop;
    list.replaceChildren();
    diff.replaceChildren();
    if (!result) return;
    const { files, total, error, skipped = [] } = result;
    const added = files.reduce((sum, file) => sum + (file.added || 0), 0);
    const removed = files.reduce((sum, file) => sum + (file.removed || 0), 0);
    count.textContent = error || !total ? '' : `${total} file${total === 1 ? '' : 's'} · +${added} −${removed}`;
    const notes = [];
    if (error) notes.push(error);
    else if (!total) notes.push(emptyText[scope]);
    if (total > files.length) notes.push(`Showing ${files.length} of ${total} files.`);
    if (result.truncated) notes.push('These changes are too large to show together; open each file.');
    if (skipped.length) notes.push(`Not compared (over 8 MiB): ${skipped.join(', ')}`);
    status.textContent = notes.join(' ');
    status.hidden = !status.textContent;
    collapseAll.hidden = files.length < 2;
    collapseAll.textContent = files.every((file) => collapsed.has(file.path)) ? 'Expand All' : 'Collapse All';

    const chunks = result.truncated ? [] : splitPatch(result.patch);
    const usable = chunks.length === files.length;
    let budget = TOTAL_LINE_LIMIT;
    files.forEach((file, i) => {
      const item = element('li');
      const jump = element('button');
      const badge = element('span', `git-change-code${file.conflict ? ' conflict' : ''}`, file.conflict ? '!' : file.status || '?');
      if (!file.conflict && file.status) badge.dataset.git = file.status;
      badge.setAttribute('role', 'img');
      badge.setAttribute('aria-label', describe(file));
      jump.append(badge, element('span', 'git-change-path', file.path), element('span', 'git-change-stats', stats(file)));
      jump.title = `${file.path}\n${describe(file)}`;
      jump.onclick = () => {
        collapsed.delete(file.path);
        render();
        diff.querySelector(`.git-file[data-path="${CSS.escape(file.path)}"]`)?.scrollIntoView({ block: 'start' });
      };
      jump.oncontextmenu = (event) => showMenu(event, file);
      item.append(jump);
      list.append(item);
      const { section, used } = renderSection(file, usable ? chunks[i] : undefined, budget);
      budget -= used;
      diff.append(section);
    });
    review.scrollTop = scroll;
    updateFooter();
  }

  // ── Comments → agent ─────────────────────────────────────────────────────

  function message(items) {
    const lines = ['Please address these review comments on your changes:', ''];
    items.forEach((item, i) => {
      const excerpt = item.text.replace(/\s+/g, ' ').trim().slice(0, 120);
      const where = item.side === 'old' ? `${item.path} (removed line ${item.line})` : `${item.path}:${item.line}`;
      lines.push(`${i + 1}. ${where}${excerpt ? ` — \`${excerpt}\`` : ''}`);
      for (const line of item.body.split('\n')) lines.push(`   ${line}`);
    });
    return lines.join('\n');
  }

  function updateFooter() {
    const items = comments();
    commentsBar.hidden = !items.length;
    if (!items.length) return;
    commentsCount.textContent = `${items.length} comment${items.length === 1 ? '' : 's'}`;
    const agent = hooks.commentTarget();
    insertButton.disabled = !agent;
    sendButton.disabled = !agent?.canSubmit;
    sendButton.title = agent?.canSubmit ? 'Submit the comments to the agent (⌘↩)'
      : agent?.reason || 'Comments go to the selected session’s agent.';
  }

  function deliver(submit) {
    const agent = hooks.commentTarget();
    const items = comments();
    if (!agent || !items.length || (submit && !agent.canSubmit)) return;
    hooks.deliver(agent.sessionId, message(items), submit);
    items.length = 0;
    render();
  }

  sendButton.onclick = () => deliver(true);
  insertButton.onclick = () => deliver(false);
  clearButton.onclick = () => {
    comments().length = 0;
    render();
  };
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.metaKey && !composer && comments().length) {
      event.preventDefault();
      deliver(true);
    }
  });

  // ── Loading ──────────────────────────────────────────────────────────────

  function revealRequestedFile() {
    if (!requestedFile || !latest || !visible) return;
    const path = requestedFile;
    requestedFile = null;
    const file = latest.files.find((row) => row.path === path || row.originalPath === path);
    if (!file) {
      status.textContent = `${path} is no longer listed in this comparison.`;
      status.hidden = false;
      return;
    }
    if (collapsed.delete(file.path)) render();
    const section = diff.querySelector(`.git-file[data-path="${CSS.escape(file.path)}"]`);
    section?.scrollIntoView({ block: 'start' });
    section?.querySelector('.git-file-toggle')?.focus({ preventScroll: true });
  }

  async function refresh(request, force = false) {
    let result;
    try {
      result = await window.hangar.getGitReview(target.sessionId, target.projectId, scope, null, { patch: true, refresh: force });
    } catch {
      result = { files: [], total: 0, patch: '', truncated: false, scopes: {}, skipped: [], error: 'Git changes unavailable.' };
    }
    if (request !== generation) return;
    if (scope === 'branch' && !result.scopes?.branch) {
      // No base branch here (or no repository): show uncommitted changes instead.
      setScope('uncommitted', false);
      return;
    }
    const snapshot = JSON.stringify(result);
    if (snapshot !== latestSnapshot) {
      latestSnapshot = snapshot;
      latest = result;
      filePatches.clear();
      render();
    }
    revealRequestedFile();
    if (request === generation) {
      timer = setTimeout(() => refresh(request), document.hasFocus() ? refreshMs : backgroundRefreshMs);
    }
  }

  function sync(force = false) {
    const request = ++generation;
    clearTimeout(timer);
    if (!visible || !target || document.hidden) return;
    refresh(request, force);
  }

  function setScope(next, remember = true) {
    if (remember) {
      preferredScope = next;
      try { localStorage.setItem('hangar.changesScope', next); } catch {}
    }
    if (scope === next) return;
    composer?.remove();
    composer = null;
    deferred = false;
    scope = next;
    latest = undefined;
    latestSnapshot = undefined;
    filePatches.clear();
    expanded.clear();
    status.textContent = 'Loading…';
    status.hidden = false;
    count.textContent = '';
    render();
    sync();
  }

  for (const button of compare.querySelectorAll('button')) {
    button.onclick = () => setScope(button.dataset.scope);
  }
  refreshButton.onclick = () => sync(true);
  collapseAll.onclick = () => {
    const files = latest?.files || [];
    const all = files.every((file) => collapsed.has(file.path));
    for (const file of files) {
      if (all) collapsed.delete(file.path);
      else collapsed.add(file.path);
    }
    render();
  };

  function update(session, project, show, inspectorOpen) {
    const root = session?.worktreePath || session?.launchPath || project?.path;
    const nextTarget = root && { sessionId: session?.id ?? null, projectId: project?.id ?? null, root };
    panel.hidden = !show;
    const nextVisible = show && inspectorOpen;
    const changed = target?.sessionId !== nextTarget?.sessionId || target?.projectId !== nextTarget?.projectId
      || target?.root !== nextTarget?.root;
    if (!changed && visible === nextVisible) {
      if (visible) refreshControls();
      return;
    }
    visible = nextVisible;
    if (!visible || changed) requestedFile = null;
    if (changed) {
      target = nextTarget;
      composer?.remove();
      composer = null;
      deferred = false;
      collapsed.clear();
      expanded.clear();
      filePatches.clear();
      latest = undefined;
      latestSnapshot = undefined;
      scope = preferredScope === 'session' && !target?.sessionId ? 'uncommitted' : preferredScope;
      count.textContent = '';
      status.textContent = 'Loading…';
      status.hidden = false;
      render();
    }
    sync();
  }

  document.addEventListener('visibilitychange', () => sync());
  window.addEventListener('focus', () => sync());

  function refreshControls() {
    const canComment = !!hooks.commentTarget();
    if (canComment !== lastCanComment && latest) render();
    else updateFooter();
  }

  return {
    update,
    /** Hooks from app.js: who receives comments, how they are typed, and the path menu. */
    configure(next) { hooks = { ...hooks, ...next }; },
    /** Session status changed: re-evaluate whether comments can be sent. */
    refreshControls,
    /** Show a given comparison, e.g. from the Details card. */
    showScope(next) { setScope(next); },
    showFile(path) {
      requestedFile = path;
      revealRequestedFile();
    },
  };
})();
