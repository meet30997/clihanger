#!/usr/bin/env node
'use strict';

// This file is copied out of app.asar and runs in the CLI's Node process.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const readline = require('node:readline');

const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const string = { type: 'string' };
const strings = { type: 'array', items: string, maxItems: 256 };
const tools = {
  room_read: {
    description: 'Read your project Room transcript and identify yourself and your teammates.',
    inputSchema: object({
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
      sinceSeq: { type: 'integer', minimum: 0 },
    }),
  },
  room_context: {
    description: "Read a teammate's Git changes in this project.",
    inputSchema: object({
      targetHandle: string, scope: { enum: ['uncommitted', 'turn', 'session', 'branch'], default: 'session' },
      path: string, includePatch: { type: 'boolean', default: true },
    }, ['targetHandle']),
  },
  room_post: {
    description: 'Post a structured reply in your project Room. Use mentions to request a teammate handoff.',
    inputSchema: object({
      body: { type: 'string', minLength: 1, maxLength: 8000 },
      kind: { enum: ['update', 'review', 'question', 'blocker'], default: 'update' },
      mentions: strings, relatedFiles: strings,
    }, ['body']),
  },
};
const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);

function requestRoom(route, args) {
  return new Promise((resolve, reject) => {
    let token;
    try {
      token = fs.readFileSync(path.join(__dirname, 'hook.token'), 'utf8').trim();
    } catch {
      reject(new Error('Room token unavailable. Open CliHanger to provision it.'));
      return;
    }
    const json = JSON.stringify({
      session: process.env.HANGAR_SESSION || undefined,
      pid: process.pid, ppid: process.ppid, args,
    });
    const req = http.request({
      host: '127.0.0.1', port: 47823, path: '/room/' + route, method: 'POST',
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(json),
        authorization: 'Bearer ' + token,
      },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('error', () => reject(new Error('Room response interrupted.')));
      res.on('end', () => {
        try {
          const value = JSON.parse(body);
          if (res.statusCode === 200) return resolve(value);
          reject(new Error(value.error || 'Room request failed.'));
        } catch {
          reject(new Error('Room request failed.'));
        }
      });
    });
    req.setTimeout(30_000, () => req.destroy());
    req.on('error', () => reject(new Error('Room listener unavailable.')));
    req.end(json);
  });
}

const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
const toolResult = (text, isError) => ({ content: [{ type: 'text', text }], isError });

async function receive(line) {
  let message;
  try { message = JSON.parse(line); }
  catch { return send({ id: null, error: { code: -32700, message: 'Parse error' } }); }
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return send({ id: message?.id ?? null, error: { code: -32600, message: 'Invalid request' } });
  }
  const { id, method, params } = message;
  if (id === undefined) return;
  if (method === 'initialize') {
    const version = params?.protocolVersion;
    return send({ id, result: {
      protocolVersion: versions.has(version) ? version : '2025-06-18',
      capabilities: { tools: {} }, serverInfo: { name: 'hangar-room-mcp', version: '1.0.0' },
    } });
  }
  if (method === 'ping') return send({ id, result: {} });
  if (method === 'tools/list') {
    return send({ id, result: { tools: Object.entries(tools).map(([name, tool]) => ({ name, ...tool })) } });
  }
  if (method === 'tools/call') {
    if (!Object.hasOwn(tools, params?.name)) {
      return send({ id, error: { code: -32602, message: 'Unknown Room tool' } });
    }
    try {
      const result = await requestRoom(params.name.slice('room_'.length), params.arguments ?? {});
      return send({ id, result: toolResult(JSON.stringify(result), false) });
    } catch (err) {
      return send({ id, result: toolResult(err.message, true) });
    }
  }
  return send({ id, error: { code: -32601, message: 'Method not found' } });
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', receive);
