'use strict';

const http = require('node:http');
const { timingSafeEqual } = require('node:crypto');

const PORT = 47823;
const MAX_BODY_BYTES = 128 * 1024;
const ROOM_ROUTES = new Set(['/room/read', '/room/context', '/room/post']);

function authorized(req, token) {
  if (!token || typeof req.headers.authorization !== 'string') return false;
  const expected = Buffer.from('Bearer ' + token);
  const given = Buffer.from(req.headers.authorization);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

function createHookServer({ getToken, setStatus, handleRoom }) {
  return http.createServer((req, res) => {
    req.on('error', () => {});
    if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
    if (!authorized(req, getToken())) return send(res, 401, { error: 'unauthorized' });
    const isRoom = ROOM_ROUTES.has(req.url);
    if (req.url !== '/' && !isRoom) return send(res, 404, { error: 'unknown_route' });

    let bytes = 0;
    const chunks = [];
    if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
      return send(res, 413, { error: 'body_too_large' });
    }
    req.on('data', (chunk) => {
      if (res.writableEnded) return;
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        chunks.length = 0;
        send(res, 413, { error: 'body_too_large' });
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
      } catch {
        send(res, 400, { error: 'invalid_body' });
        return;
      }
      if (!isRoom) {
        if (setStatus(body)) res.writeHead(204).end();
        else send(res, 400, { error: 'invalid_status' });
        return;
      }
      try {
        const { remotePort, localPort } = req.socket;
        const { status, result } = await handleRoom(req.url.slice('/room/'.length), body, { remotePort, localPort });
        send(res, status, result);
      } catch {
        send(res, 500, { error: 'room_unavailable' });
      }
    });
  });
}

module.exports = { PORT, createHookServer };
