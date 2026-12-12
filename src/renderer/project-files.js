'use strict';

const projectFiles = (() => {
  const panel = document.querySelector('#project-files');
  const treeScroll = document.querySelector('#files-tree-scroll');
  const tree = document.querySelector('#files-tree');
  const preview = document.querySelector('#files-preview');
  const source = document.querySelector('#files-source');
  const previewStatus = document.querySelector('#files-preview-status');
  const back = document.querySelector('#files-back');
  const location = document.querySelector('#files-location');
  const refresh = document.querySelector('#files-refresh');

  let sessionId;
  let root;
  let treeRequest = 0;
  let previewRequest = 0;
  let treeStarted = false;
  let selected;
  let media;
  let cancelHighlight;
  let gitRoot;
  let visibleNow = false;
  let marks = new Map();
  let markTimer;
  let markRequest = 0;
  let hooks = { pathMenu: () => {} };

  // ── Git markers ──────────────────────────────────────────────────────────
  // Uncommitted changes from the Changes reader, mapped onto the tree when the
  // Files root is the same folder Changes reads. Folders show a dot when
  // anything below them changed.

  async function loadMarks() {
    clearTimeout(markTimer);
    const request = ++markRequest;
    if (!visibleNow || !sessionId || !root || gitRoot !== root || document.hidden) {
      marks = new Map();
      applyMarks();
      return;
    }
    let result;
    try {
      result = await window.hangar.getGitReview(sessionId, null, 'uncommitted', null);
    } catch {
      result = { files: [] };
    }
    if (request !== markRequest) return;
    const next = new Map();
    const prefix = result.prefix || '';
    for (const file of result.error ? [] : result.files) {
      if (!file.path.startsWith(prefix)) continue;
      const relative = file.path.slice(prefix.length);
      next.set(relative, file.conflict ? '!' : file.status || 'M');
      const parts = relative.split('/');
      for (let i = 1; i < parts.length; i++) {
        const folder = parts.slice(0, i).join('/');
        if (!next.has(folder)) next.set(folder, 'dir');
      }
    }
    marks = next;
    applyMarks();
    markTimer = setTimeout(loadMarks, document.hasFocus() ? 5000 : 15000);
  }

  function applyMarks() {
    for (const entry of tree.querySelectorAll('.files-entry[data-path]')) markEntry(entry);
  }

  function markEntry(entry) {
    const mark = marks.get(entry.dataset.path);
    let badge = entry.querySelector('.files-git');
    if (!mark) {
      delete entry.dataset.git;
      entry.removeAttribute('aria-description');
      badge?.remove();
      return;
    }
    entry.dataset.git = mark;
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'files-git';
      badge.setAttribute('aria-hidden', 'true');
      entry.append(badge);
    }
    badge.textContent = mark === 'dir' ? '•' : mark;
    entry.setAttribute('aria-description', mark === 'dir' ? 'Contains changes' : 'Changed');
  }

  function showLocation(path) {
    location.textContent = path || root?.split('/').filter(Boolean).pop() || root || 'Project files';
    location.title = path || root || '';
  }

  function statusRow(list) {
    const row = document.createElement('li');
    row.className = 'files-status';
    row.setAttribute('role', 'status');
    list.append(row);
    return row;
  }

  async function loadFolder(list, path, depth, offset = 0, moreButton, status = statusRow(list)) {
    const request = treeRequest;
    // Keep pagination focus on an existing control until its replacement arrives.
    if (moreButton) moreButton.setAttribute('aria-disabled', 'true');
    status.textContent = 'Loading…';
    let result;
    try {
      result = await window.hangar.listProjectFiles(sessionId, path, offset);
    } catch {
      result = { error: 'Could not list this folder.' };
    }
    if (request !== treeRequest) return;
    if (result.error) {
      status.textContent = result.error;
      if (moreButton) {
        moreButton.removeAttribute('aria-disabled');
        moreButton.onclick = () => {
          if (moreButton.getAttribute('aria-disabled') !== 'true') {
            loadFolder(list, path, depth, offset, moreButton, status);
          }
        };
      }
      return;
    }
    if (!offset && !result.entries.length) {
      status.textContent = 'This folder is empty.';
      return;
    }
    status.remove();
    const restoreFocus = document.activeElement === moreButton;
    moreButton?.parentElement.remove();
    let firstButton;
    for (const entry of result.entries) {
      const row = appendEntry(list, path, depth, entry);
      firstButton ||= row.querySelector('button');
    }
    if (result.nextOffset !== null) {
      const row = document.createElement('li');
      const more = document.createElement('button');
      more.className = 'text-button files-more';
      more.textContent = 'Show more';
      more.onclick = () => {
        if (more.getAttribute('aria-disabled') !== 'true') {
          loadFolder(list, path, depth, result.nextOffset, more);
        }
      };
      row.append(more);
      list.append(row);
      firstButton ||= more;
    }
    if (restoreFocus) (firstButton || refresh).focus();
  }

  function appendEntry(list, parent, depth, { name, kind }) {
    const path = parent ? `${parent}/${name}` : name;
    const folder = kind === 'folder';
    const actionable = folder || kind === 'file';
    const row = document.createElement('li');
    const entry = document.createElement(actionable ? 'button' : 'span');
    entry.className = 'files-entry';
    entry.dataset.path = path;
    entry.style.setProperty('--file-indent', `${Math.min(depth, 8) * 10}px`);
    entry.title = name;
    entry.oncontextmenu = (event) => {
      event.preventDefault();
      event.stopPropagation();
      const rect = entry.getBoundingClientRect();
      hooks.pathMenu({
        x: event.clientX || rect.left + 24,
        y: event.clientY || rect.bottom,
        opener: entry,
        sessionId,
        projectId: null,
        base: 'files',
        relativePath: path,
        absolutePath: `${root.replace(/\/$/, '')}/${path}`,
        canOpen: kind === 'file',
        canReveal: kind !== 'link',
      });
    };
    const marker = document.createElement('span');
    marker.className = 'files-marker';
    marker.setAttribute('aria-hidden', 'true');
    marker.textContent = folder ? '▸' : '';
    const label = document.createElement('span');
    label.className = 'files-name';
    label.textContent = name;
    entry.append(marker, label);
    if (!actionable) {
      const type = document.createElement('small');
      type.textContent = kind === 'link' ? 'Link' : 'Special file';
      entry.append(type);
    }
    row.append(entry);
    list.append(row);
    markEntry(entry);

    if (folder) {
      const children = document.createElement('ul');
      children.hidden = true;
      row.append(children);
      entry.setAttribute('aria-expanded', 'false');
      entry.onclick = () => {
        children.hidden = !children.hidden;
        entry.setAttribute('aria-expanded', String(!children.hidden));
        marker.textContent = children.hidden ? '▸' : '▾';
        if (!children.hidden && !children.children.length) loadFolder(children, path, depth + 1);
      };
    } else if (kind === 'file') {
      entry.onclick = () => showFile(path, entry);
    }
    return row;
  }

  function showFile(path, entry) {
    selected = { path, entry, scrollTop: treeScroll.scrollTop };
    showLocation(path);
    preview.setAttribute('aria-label', `Preview of ${path}`);
    preview.hidden = false;
    back.hidden = false;
    treeScroll.hidden = true;
    preview.scrollTo(0, 0);
    loadPreview();
    preview.focus({ preventScroll: true });
  }

  async function loadPreview() {
    const request = ++previewRequest;
    const { path, entry } = selected;
    clearMedia();
    clearHighlight();
    source.textContent = '';
    source.hidden = true;
    previewStatus.hidden = false;
    previewStatus.textContent = 'Loading…';
    let result;
    try {
      result = await window.hangar.previewProjectFile(sessionId, path);
    } catch {
      result = { error: 'Could not open this file.' };
    }
    if (request !== previewRequest) return;
    const name = entry?.title || path.split('/').at(-1);
    if (result.media) {
      showMedia(result.media, name);
      return;
    }
    previewStatus.textContent = result.error || (result.text ? '' : 'This file is empty.');
    previewStatus.hidden = !previewStatus.textContent;
    if (!result.error && result.text) {
      source.textContent = result.text;
      source.hidden = false;
      cancelHighlight = highlightSource(name, result.text);
    }
  }

  function highlightSource(name, text) {
    let worker;
    try {
      worker = new Worker('file-syntax-worker.js');
    } catch {
      return;
    }
    const names = [];
    const timeout = setTimeout(stop, 1500);

    function stop() {
      clearTimeout(timeout);
      worker.onmessage = null;
      worker.terminate();
    }

    worker.onmessage = ({ data }) => {
      stop();
      if (!data) return;
      // Paint the ranges over the original text node so selection and copying
      // keep the same text and the file contents never become HTML.
      const node = source.firstChild;
      for (const [group, offsets] of Object.entries(data)) {
        const highlight = new Highlight();
        for (let i = 0; i < offsets.length; i += 2) {
          const range = new Range();
          range.setStart(node, offsets[i]);
          range.setEnd(node, offsets[i + 1]);
          highlight.add(range);
        }
        const highlightName = `files-${group}`;
        CSS.highlights.set(highlightName, highlight);
        names.push(highlightName);
      }
    };
    worker.onerror = stop;
    worker.postMessage({ name, text });
    return () => {
      stop();
      for (const name of names) CSS.highlights.delete(name);
    };
  }

  function clearHighlight() {
    cancelHighlight?.();
    cancelHighlight = undefined;
  }

  function showMedia({ kind, url }, name) {
    const video = kind === 'video';
    const element = document.createElement(video ? 'video' : 'img');
    element.className = 'files-media';
    element.hidden = !video;
    if (video) {
      element.controls = true;
      element.controlsList.add('nodownload');
      element.preload = 'metadata';
      element.disablePictureInPicture = true;
      element.disableRemotePlayback = true;
      element.setAttribute('aria-label', name);
    } else {
      element.alt = name;
    }
    element.addEventListener(video ? 'loadedmetadata' : 'load', () => {
      if (media !== element) return;
      previewStatus.hidden = true;
      element.hidden = false;
    }, { once: true });
    element.addEventListener('error', () => {
      if (media !== element) return;
      const hadFocus = document.activeElement === element;
      clearMedia();
      previewStatus.textContent = video
        ? 'Could not play this video. The file or its codec may be unsupported.'
        : 'Could not display this image.';
      previewStatus.hidden = false;
      if (hadFocus) preview.focus({ preventScroll: true });
    });
    media = element;
    preview.append(element);
    element.src = url;
  }

  function clearMedia() {
    if (!media) return;
    const element = media;
    media = undefined;
    element.remove();
    element.removeAttribute('src');
    if (element.tagName === 'VIDEO') element.load();
  }

  function showTree() {
    ++previewRequest;
    selected = null;
    clearMedia();
    clearHighlight();
    preview.hidden = true;
    source.textContent = '';
    back.hidden = true;
    treeScroll.hidden = false;
    showLocation();
  }

  function reloadTree() {
    ++treeRequest;
    treeStarted = true;
    tree.replaceChildren();
    treeScroll.scrollTo(0, 0);
    loadFolder(tree, '', 0);
  }

  back.onclick = () => {
    const { entry, scrollTop } = selected;
    showTree();
    treeScroll.scrollTop = scrollTop;
    (entry || refresh).focus({ preventScroll: true });
  };
  refresh.onclick = () => {
    if (selected) loadPreview();
    else reloadTree();
    loadMarks();
  };

  document.addEventListener('visibilitychange', () => { if (!document.hidden && visibleNow) loadMarks(); });
  window.addEventListener('focus', () => { if (visibleNow) loadMarks(); });

  return {
    configure(next) { hooks = { ...hooks, ...next }; },
    showFile,
    update(nextSessionId, nextRoot, visible, inspectorOpen, nextGitRoot) {
      panel.hidden = !visible;
      const wasVisible = visibleNow;
      visibleNow = visible && inspectorOpen;
      const rootChanged = nextSessionId !== sessionId || nextRoot !== root || nextGitRoot !== gitRoot;
      gitRoot = nextGitRoot;
      if (nextSessionId !== sessionId || nextRoot !== root) {
        sessionId = nextSessionId;
        root = nextRoot;
        ++treeRequest;
        treeStarted = false;
        tree.replaceChildren();
        showTree();
      }
      if ((!visible || !inspectorOpen) && media?.tagName === 'VIDEO') media.pause();
      if (visible && inspectorOpen && !treeStarted) reloadTree();
      if (rootChanged || wasVisible !== visibleNow) loadMarks();
    },
  };
})();
