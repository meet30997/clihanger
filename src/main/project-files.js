'use strict';

const { constants, promises: fs } = require('node:fs');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { Readable } = require('node:stream');

const PAGE_SIZE = 200;
const PREVIEW_LIMIT = 256 * 1024;
const MEDIA_SCHEME = 'hangar-media';
const mediaTypes = new Map([
  ['.apng', 'image/apng'], ['.avif', 'image/avif'], ['.bmp', 'image/bmp'],
  ['.gif', 'image/gif'], ['.ico', 'image/x-icon'], ['.jpeg', 'image/jpeg'],
  ['.jpg', 'image/jpeg'], ['.png', 'image/png'], ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'], ['.m4v', 'video/mp4'], ['.mov', 'video/quicktime'],
  ['.mp4', 'video/mp4'], ['.ogv', 'video/ogg'], ['.webm', 'video/webm'],
]);
const collator = new Intl.Collator();
const decoder = new TextDecoder('utf-8', { fatal: true });
let activePreview;

class ViewError extends Error {}

function message(error) {
  if (error instanceof ViewError) return error.message;
  switch (error.code) {
    case 'ENOENT': return 'This file or folder is no longer available.';
    case 'ENOTDIR': return 'A folder in this path is no longer available.';
    case 'EACCES':
    case 'EPERM': return 'Permission denied for this file or folder.';
    case 'ELOOP': return 'Symbolic links cannot be opened in Files.';
    default: return 'Could not read this file or folder.';
  }
}

async function resolveEntry(root, relativePath) {
  if (!root || !path.isAbsolute(root)) throw new ViewError('No project folder is available for this session.');
  if (typeof relativePath !== 'string' || relativePath.includes('\0')) {
    throw new ViewError('Invalid project path.');
  }
  const parts = relativePath === '' ? [] : relativePath.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new ViewError('Invalid project path.');
  }
  const base = await fs.realpath(root);
  let target = base;
  let info = await fs.lstat(base);
  for (const part of parts) {
    if (!info.isDirectory()) throw new ViewError('A folder in this path is no longer available.');
    target = path.join(target, part);
    info = await fs.lstat(target);
    if (info.isSymbolicLink()) throw new ViewError('Symbolic links cannot be opened in Files.');
  }
  if (await fs.realpath(target) !== target) throw new ViewError('This path changed. Refresh Files and try again.');
  return { target, info };
}

function kind(entry) {
  if (entry.isDirectory()) return 'folder';
  if (entry.isFile()) return 'file';
  if (entry.isSymbolicLink()) return 'link';
  return 'other';
}

function byName(a, b) {
  const foldersFirst = Number(b.kind === 'folder') - Number(a.kind === 'folder');
  return foldersFirst || collator.compare(a.name, b.name) || Number(a.name > b.name) - Number(a.name < b.name);
}

function sameEntry(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

async function openFile(root, relativePath, { target, info }) {
  const file = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    const current = await resolveEntry(root, relativePath);
    if (!opened.isFile() || !sameEntry(info, opened) || !sameEntry(current.info, opened)) {
      throw new ViewError('This file changed. Try refreshing the preview.');
    }
    return { file, opened };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function list(root, relativePath, offset) {
  try {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new ViewError('Invalid file-list offset.');
    const { target, info } = await resolveEntry(root, relativePath);
    if (!info.isDirectory()) throw new ViewError('This item is not a folder.');
    const children = await fs.readdir(target, { withFileTypes: true });
    const current = await resolveEntry(root, relativePath);
    if (!sameEntry(info, current.info)) throw new ViewError('This folder changed. Refresh Files and try again.');
    // Git's own directory is internal data, not project files.
    const ordered = children.filter((entry) => entry.name !== '.git')
      .map((entry) => ({ name: entry.name, kind: kind(entry) })).sort(byName);
    const entries = ordered.slice(offset, offset + PAGE_SIZE);
    const nextOffset = offset + entries.length < ordered.length ? offset + entries.length : null;
    return { entries, nextOffset };
  } catch (error) {
    return { entries: [], nextOffset: null, error: message(error) };
  }
}

async function preview(root, relativePath, sessionId) {
  const request = {};
  activePreview = request;
  try {
    const entry = await resolveEntry(root, relativePath);
    if (!entry.info.isFile()) throw new ViewError('Only regular files can be previewed.');
    const type = mediaTypes.get(path.extname(entry.target).toLowerCase());
    const tooLarge = 'This file exceeds the 256 KiB preview limit.';
    if (!type && entry.info.size > PREVIEW_LIMIT) throw new ViewError(tooLarge);

    const { file, opened } = await openFile(root, relativePath, entry);
    try {
      if (type) {
        if (!opened.size) throw new ViewError('This file is empty.');
        const url = `${MEDIA_SCHEME}://preview/${randomUUID()}`;
        request.media = { url, type, root, relativePath, sessionId, info: opened };
        return { text: '', media: { url, kind: type.startsWith('image/') ? 'image' : 'video' } };
      }
      if (opened.size > PREVIEW_LIMIT) throw new ViewError(tooLarge);
      const buffer = Buffer.alloc(PREVIEW_LIMIT + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > PREVIEW_LIMIT) throw new ViewError(tooLarge);
      const binary = 'Preview is available for UTF-8 text and supported image and video formats.';
      let text;
      try {
        text = decoder.decode(buffer.subarray(0, size));
      } catch {
        throw new ViewError(binary);
      }
      // Permit the whitespace used in source and logs, but reject binary control bytes.
      if (/[\x00-\x08\x0B\x0E-\x1F\x7F]/.test(text)) throw new ViewError(binary);
      return { text };
    } finally {
      await file.close();
    }
  } catch (error) {
    return { text: '', error: message(error) };
  }
}

/** Resolve a path below a root without following links; `{ error }` when it fails. */
async function locate(root, relativePath) {
  try {
    return await resolveEntry(root, relativePath);
  } catch (error) {
    return { error: message(error) };
  }
}

function clearPreview() {
  activePreview = undefined;
}

function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : null;
}

async function serveMedia(request, filesRoot) {
  const media = activePreview?.media;
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
  if (!media || request.url !== media.url || filesRoot(media.sessionId) !== media.root) {
    return new Response(null, { status: 404 });
  }

  let file;
  try {
    const { root, relativePath, info, type } = media;
    const entry = await resolveEntry(root, relativePath);
    if (!entry.info.isFile() || !sameEntry(entry.info, info)) return new Response(null, { status: 404 });
    const verified = await openFile(root, relativePath, entry);
    file = verified.file;
    const { size, mtimeMs } = verified.opened;
    if (media !== activePreview?.media || size !== info.size || mtimeMs !== info.mtimeMs) {
      return new Response(null, { status: 404 });
    }

    const headers = {
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'Content-Type': type,
      'X-Content-Type-Options': 'nosniff',
    };
    const range = request.headers.get('range');
    const bounds = range === null ? { start: 0, end: size - 1 } : byteRange(range, size);
    if (!bounds) {
      headers['Content-Range'] = `bytes */${size}`;
      return new Response(null, { status: 416, headers });
    }

    const { start, end } = bounds;
    headers['Content-Length'] = String(end - start + 1);
    if (range !== null) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    const status = range === null ? 200 : 206;
    if (request.method === 'HEAD') return new Response(null, { status, headers });

    // The response owns this handle after handoff. Bound the web stream's queue
    // to one chunk so a paused consumer doesn't buffer a whole video in main.
    const stream = file.createReadStream({ start, end });
    const body = Readable.toWeb(stream, { strategy: { highWaterMark: 1 } });
    const response = new Response(body, { status, headers });
    file = undefined;
    return response;
  } catch {
    return new Response(null, { status: 404 });
  } finally {
    await file?.close();
  }
}

module.exports = { list, preview, locate, clearPreview, serveMedia, MEDIA_SCHEME };
