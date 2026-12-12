'use strict';

const { execFile } = require('child_process');
const { randomUUID } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { gitBin, GIT_MISSING } = require('./git-bin');

const exec = promisify(execFile);

const CONFLICTS = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SCOPES = new Set(['uncommitted', 'turn', 'session', 'branch']);
const MAX_FILES = 300;
const PATCH_LIMIT = 2 * 1024 * 1024;
// Snapshots hash changed files into the repository's object store. Files above
// this size are left out of the comparison rather than copied into .git.
const SNAPSHOT_FILE_LIMIT = 8 * 1024 * 1024;
// Results are reused until a watcher sees a change. Missed or coalesced events
// are bounded by this age; an unwatched folder is never served from cache.
const CACHE_MAX_AGE_MS = 30_000;
const IDLE_CLOSE_MS = 60_000;
const MAX_CACHED = 24;

class GitMissing extends Error {}

function git(cwd, args, { maxBuffer = 512 * 1024, env, input } = {}) {
  const bin = gitBin();
  if (!bin) return Promise.reject(new GitMissing());
  const promise = exec(bin, ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', ...args], {
    cwd, env: { ...process.env, LC_ALL: 'C', ...env }, timeout: 8000, maxBuffer,
  });
  if (input !== undefined) promise.child.stdin.end(input);
  return promise;
}

function errorText(err, fallback) {
  if (err instanceof GitMissing) return GIT_MISSING;
  if (err?.stderr?.startsWith('fatal: not a git repository')) return 'This folder is outside a Git repository.';
  if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'These changes are too large to preview.';
  return fallback;
}

function inside(child, parent) {
  return child === parent || child.startsWith(parent + path.sep);
}

function validFile(file) {
  return typeof file === 'string' && !file.includes('\0')
    && file.split('/').every((part) => part && part !== '.' && part !== '..');
}

// ── Folder records: watchers and caches ────────────────────────────────────
// One record per folder in use. Any filesystem event under the folder, or
// under its Git directories when they live elsewhere (a linked worktree's index
// and refs), bumps `generation`. Writes to the object store are ignored: the
// snapshots below add objects there and must not invalidate themselves.

const folders = new Map();
let sweepTimer;

function sweep() {
  const now = Date.now();
  for (const [cwd, record] of folders) {
    if (now - record.lastUsed > IDLE_CLOSE_MS) closeFolder(cwd, record);
  }
  if (!folders.size) {
    clearInterval(sweepTimer);
    sweepTimer = undefined;
  }
}

function closeFolder(cwd, record) {
  for (const watcher of record.watchers) watcher.close();
  record.watchers = [];
  record.watching = false;
  folders.delete(cwd);
}

function watch(record, dir) {
  try {
    const watcher = fs.watch(dir, { recursive: true, persistent: false }, (_event, filename) => {
      if (filename && record.objectsDir && inside(path.join(dir, filename.toString()), record.objectsDir)) return;
      record.generation++;
    });
    watcher.on('error', () => {
      // Without a working watcher, stop trusting the cache for this folder.
      record.watching = false;
      record.generation++;
    });
    record.watchers.push(watcher);
    return true;
  } catch {
    return false;
  }
}

async function startWatching(cwd, record) {
  let top;
  try {
    const { stdout } = await git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']);
    const [rawTop, rawGitDir, rawCommonDir] = stdout.split('\n').filter(Boolean);
    const [realTop, gitDir, commonDir] = await Promise.all([rawTop, rawGitDir, rawCommonDir]
      .filter(Boolean)
      .map((dir) => fs.promises.realpath(dir)));
    top = realTop;
    if (folders.get(cwd) !== record) return;
    record.objectsDir = path.join(commonDir || gitDir, 'objects');
    if (!watch(record, top)) return;
    for (const dir of new Set([gitDir, commonDir])) {
      if (dir && !inside(dir, top) && !watch(record, dir)) {
        for (const watcher of record.watchers) watcher.close();
        record.watchers = [];
        return;
      }
    }
  } catch {
    // Outside a repository or Git unavailable: every read reports that state
    // directly and nothing is cached.
    return;
  }
  if (folders.get(cwd) === record) record.watching = true;
  else {
    for (const watcher of record.watchers) watcher.close();
    record.watchers = [];
  }
}

function folderRecord(cwd) {
  let record = folders.get(cwd);
  if (!record) {
    record = { generation: 0, watchers: [], watching: false, lastUsed: Date.now(), cache: new Map() };
    folders.set(cwd, record);
    startWatching(cwd, record);
    sweepTimer ||= setInterval(sweep, IDLE_CLOSE_MS / 2);
    sweepTimer.unref?.();
  }
  record.lastUsed = Date.now();
  return record;
}

/** Memoize `read` per folder generation; concurrent callers share one run. */
function cached(record, key, read) {
  const hit = record.cache.get(key);
  if (hit && hit.generation === record.generation
    && (hit.pending || (record.watching && Date.now() - hit.at < CACHE_MAX_AGE_MS))) {
    return hit.value;
  }
  const entry = { generation: record.generation, at: Date.now(), pending: true, value: read() };
  entry.value.then(
    () => { entry.pending = false; },
    () => {
      entry.pending = false;
      if (record.cache.get(key) === entry) record.cache.delete(key);
    },
  );
  record.cache.delete(key);
  record.cache.set(key, entry);
  if (record.cache.size > MAX_CACHED) record.cache.delete(record.cache.keys().next().value);
  return entry.value;
}

// ── Repository facts ───────────────────────────────────────────────────────

function parseStatus(stdout) {
  const records = stdout.split('\0');
  const entries = [];
  for (let i = 0; i < records.length - 1; i++) {
    const record = records[i];
    const code = record.slice(0, 2);
    const entry = { path: record.slice(3), code };
    // In porcelain v1 -z, the destination precedes the original path.
    if (/[RC]/.test(code)) entry.originalPath = records[++i];
    entries.push(entry);
  }
  return entries;
}

function repoInfo(cwd, record) {
  return cached(record, 'info', async () => {
    const { stdout } = await git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-path', 'index', '--show-prefix']);
    const [top, indexPath, prefix = ''] = stdout.split('\n');
    let head = null;
    try {
      head = (await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'])).stdout.trim() || null;
    } catch {}
    return { top, indexPath, head, prefix };
  });
}

function statusOf(cwd, record) {
  return cached(record, 'status', async () => {
    const { stdout } = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { maxBuffer: 8 * 1024 * 1024 });
    return parseStatus(stdout);
  });
}

/**
 * The working tree as `git add -A` would stage it, recorded as a tree object
 * through a private copy of the index. The real index, refs, stash and files
 * are untouched; the new objects are unreferenced and Git's gc prunes them.
 */
async function snapshot(cwd, record) {
  const [{ top, indexPath, head }, status] = await Promise.all([repoInfo(cwd, record), statusOf(cwd, record)]);
  const skipped = [];
  for (const entry of status) {
    try {
      const info = await fs.promises.lstat(path.join(top, entry.path));
      if (info.isFile() && info.size > SNAPSHOT_FILE_LIMIT) skipped.push(entry.path);
    } catch {}
  }
  const pathspec = [':/', ...skipped.map((file) => `:(top,literal,exclude)${file}`)].join('\0');
  const tmp = path.join(os.tmpdir(), `hangar-index-${randomUUID()}`);
  const env = { GIT_INDEX_FILE: tmp };
  try {
    let copied = true;
    try { await fs.promises.copyFile(indexPath, tmp); } catch { copied = false; }
    const add = () => git(top, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: pathspec });
    try {
      if (!copied) throw new Error('no index');
      await add();
    } catch {
      // A split or missing index cannot be copied; start from HEAD instead.
      await fs.promises.rm(tmp, { force: true });
      await git(top, ['read-tree', head ? `${head}^{tree}` : EMPTY_TREE], { env });
      await add();
    }
    const tree = (await git(top, ['write-tree'], { env })).stdout.trim();
    return { tree, skipped };
  } finally {
    await Promise.all([tmp, `${tmp}.lock`].map((file) => fs.promises.rm(file, { force: true })));
  }
}

function currentTree(cwd, record) {
  return cached(record, 'now', () => snapshot(cwd, record));
}

async function defaultBranch(cwd) {
  try {
    const ref = (await git(cwd, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'])).stdout.trim();
    if (ref) return ref;
  } catch {}
  for (const ref of ['refs/heads/main', 'refs/heads/master', 'refs/remotes/origin/main', 'refs/remotes/origin/master']) {
    try {
      await git(cwd, ['rev-parse', '--verify', '-q', ref]);
      return ref;
    } catch {}
  }
  return null;
}

function branchBase(cwd, record) {
  return cached(record, 'branch', async () => {
    const { head } = await repoInfo(cwd, record);
    const ref = head && await defaultBranch(cwd);
    if (!ref) return null;
    try {
      const base = (await git(cwd, ['merge-base', 'HEAD', ref])).stdout.trim();
      return { tree: `${base}^{tree}`, label: ref.replace(/^refs\/(heads|remotes)\//, '') };
    } catch {
      return null;
    }
  });
}

// ── Session baselines ──────────────────────────────────────────────────────
// Kept in memory: sessions do not outlive the app. `start` is taken when the
// session is first seen running, `turn` when a prompt is submitted at idle.

const baselines = new Map();

async function takeBaseline(sessionId, cwd, kind) {
  if (!cwd) return;
  const current = baselines.get(sessionId);
  const entry = current?.root === cwd ? current : { root: cwd };
  baselines.set(sessionId, entry);
  const pendingKey = `${kind}Pending`;
  if (entry[pendingKey]) return;
  entry[pendingKey] = true;
  try {
    const record = folderRecord(cwd);
    record.cache.delete('status');
    record.cache.delete('now');
    const { tree } = await currentTree(cwd, record);
    entry[kind] = { tree, at: Date.now() };
    if (kind === 'start' && !entry.turn) entry.turn = entry.start;
  } catch {
    // Not a repository, or Git failed: the scope stays unavailable.
  } finally {
    entry[pendingKey] = false;
  }
}

function markSessionStart(sessionId, cwd) {
  const entry = baselines.get(sessionId);
  if (entry?.root === cwd && (entry.start || entry.startPending)) return;
  takeBaseline(sessionId, cwd, 'start');
}

function markTurn(sessionId, cwd) {
  return takeBaseline(sessionId, cwd, 'turn');
}

function forgetSession(sessionId) {
  baselines.delete(sessionId);
}

// ── Comparisons ────────────────────────────────────────────────────────────

const patchOptions = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--no-prefix', '--unified=3',
  '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= '];

function parseNumstat(stdout) {
  const parts = stdout.split('\0');
  const files = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const [added, removed, file] = parts[i].split('\t');
    const entry = { added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed) };
    if (file) entry.path = file;
    else {
      entry.originalPath = parts[++i];
      entry.path = parts[++i];
    }
    files.push(entry);
  }
  return files;
}

function parseNameStatus(stdout) {
  const parts = stdout.split('\0');
  const codes = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const code = parts[i][0];
    i += /[RC]/.test(code) ? 2 : 1;
    codes.push(code);
  }
  return codes;
}

async function scopeBase(cwd, record, scope, sessionId) {
  if (scope === 'uncommitted') {
    const { head } = await repoInfo(cwd, record);
    return { tree: head ? `${head}^{tree}` : EMPTY_TREE };
  }
  if (scope === 'branch') return branchBase(cwd, record);
  const entry = baselines.get(sessionId);
  return entry?.root === cwd ? entry[scope === 'turn' ? 'turn' : 'start'] || null : null;
}

async function compare(cwd, record, base) {
  const now = await currentTree(cwd, record);
  return cached(record, `files:${base.tree}:${now.tree}`, async () => {
    const range = [base.tree, now.tree];
    const [numstat, names] = await Promise.all([
      git(cwd, ['diff', '-z', '-M', '--numstat', ...range], { maxBuffer: 4 * 1024 * 1024 }),
      git(cwd, ['diff', '-z', '-M', '--name-status', ...range], { maxBuffer: 4 * 1024 * 1024 }),
    ]);
    const files = parseNumstat(numstat.stdout);
    parseNameStatus(names.stdout).forEach((code, i) => { if (files[i]) files[i].status = code; });
    return { files, now };
  });
}

async function review(cwd, { scope, sessionId, path: file, patch: wantPatch, refresh, patchLimit = PATCH_LIMIT, counts = false }) {
  const empty = { files: [], total: 0, patch: '', truncated: false, top: null, prefix: '', scopes: {}, skipped: [] };
  if (!cwd) return { ...empty, error: 'Folder unavailable.' };
  if (!SCOPES.has(scope) || (file !== null && !validFile(file))) return { ...empty, error: 'Invalid request.' };
  const record = folderRecord(cwd);
  if (refresh) record.cache.clear();
  try {
    const [{ top, prefix }, status, branch] = await Promise.all([repoInfo(cwd, record), statusOf(cwd, record), branchBase(cwd, record)]);
    const entry = baselines.get(sessionId);
    const scopes = {
      turn: !!(entry?.root === cwd && entry.turn),
      session: !!(entry?.root === cwd && entry.start),
      branch: branch?.label || null,
    };
    const base = await scopeBase(cwd, record, scope, sessionId);
    if (!base) return { ...empty, top, prefix, scopes, error: 'This comparison is not available yet.' };

    const { files: all, now } = await compare(cwd, record, base);
    const conflicts = new Set(status.filter((row) => CONFLICTS.has(row.code)).map((row) => row.path));
    const indexByPath = new Map(all.map((row, idx) => [row.path, idx]));
    const annotated = all.map((row) => (conflicts.has(row.path) ? { ...row, conflict: true } : row));
    const ordered = [...annotated.filter((row) => row.conflict), ...annotated.filter((row) => !row.conflict)];
    const files = file === null ? ordered.slice(0, MAX_FILES) : ordered.filter((row) => row.path === file);

    let patch = '';
    let truncated = false;
    if (wantPatch && files.length) {
      const paths = files.flatMap((row) => [row.path, row.originalPath].filter(Boolean))
        .map((name) => `:(top,literal)${name}`);
      try {
        const args = ['diff', ...patchOptions, '-M', base.tree, now.tree];
        // Name every path only when the list was cut or one file was asked for.
        if (file !== null || all.length > files.length) args.push('--', ...paths);
        patch = (await cached(record, `patch:${base.tree}:${now.tree}:${file ?? 'all'}:${patchLimit}`,
          () => git(cwd, args, { maxBuffer: patchLimit }))).stdout;
        // `git diff` always emits chunks in sorted path order, while `files`
        // lists conflicts first. Reorder chunks to match `files` when needed.
        if (patch && files.some((row) => row.conflict)) {
          const chunks = patch.split(/^(?=diff --git )/m).filter((chunk) => chunk.startsWith('diff --git '));
          if (chunks.length === files.length) {
            const diffOrder = [...files].sort((a, b) => indexByPath.get(a.path) - indexByPath.get(b.path));
            const byPath = new Map(diffOrder.map((row, idx) => [row.path, chunks[idx]]));
            patch = files.map((row) => byPath.get(row.path) || '').join('');
          }
        }
      } catch (err) {
        if (err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw err;
        truncated = true;
      }
    }
    return { files, total: all.length, patch, truncated, top, prefix, scopes, skipped: now.skipped,
      ...(counts ? { counts: lineCounts(all) } : {}) };
  } catch (err) {
    return { ...empty, error: errorText(err, 'Git changes unavailable.') };
  }
}

function lineCounts(files) {
  return {
    files: files.length,
    added: files.reduce((sum, row) => sum + (row.added || 0), 0),
    removed: files.reduce((sum, row) => sum + (row.removed || 0), 0),
  };
}

/** Line totals for a session: since it started when known, else uncommitted. */
async function summary(cwd, sessionId, { scope, branch = false, refresh = false } = {}) {
  if (!cwd) return { error: 'Folder unavailable.' };
  const record = folderRecord(cwd);
  try {
    if (refresh) record.cache.clear();
    scope ??= baselines.get(sessionId)?.root === cwd && baselines.get(sessionId).start ? 'session' : 'uncommitted';
    const base = await scopeBase(cwd, record, scope, sessionId);
    if (!base) return { error: 'This comparison is not available yet.' };
    const { files } = await compare(cwd, record, base);
    const ref = branch ? await git(cwd, ['branch', '--show-current']) : null;
    return { scope, ...lineCounts(files), ...(branch ? { branch: ref.stdout.trim() || null } : {}) };
  } catch (err) {
    return { error: errorText(err, 'Git changes unavailable.') };
  }
}

/** Absolute repository top-level for a folder, or null. */
async function repoTop(cwd) {
  if (!cwd) return null;
  try {
    return (await repoInfo(cwd, folderRecord(cwd))).top;
  } catch {
    return null;
  }
}

module.exports = {
  review, summary, repoTop, markSessionStart, markTurn, forgetSession,
  parseStatus, parseNumstat, parseNameStatus,
};
