'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const MAX_MESSAGES = 2000;
const MAX_BYTES = 4 * 1024 * 1024;
const FINAL_STATES = new Set(['completed', 'cancelled', 'failed']);
// Reserve room to record the result of each outstanding dispatch, even at capacity.
const DELIVERY_RESERVE = 256;

const emptyRoom = (meta) => ({
  meta: { routingMode: 'human', lastReadSeq: 0, nextSeq: 1, autoHopCount: 0, ...meta },
  messages: new Map(),
  bytes: 0,
});

function isProjectId(id) {
  return typeof id === 'string' && /^p_[A-Za-z0-9-]{1,64}$/.test(id);
}

const line = (record) => JSON.stringify(record) + '\n';

function apply(room, record) {
  switch (record.type) {
    case 'meta':
      Object.assign(room.meta, record.meta);
      break;
    case 'message':
      room.messages.set(record.message.id, record.message);
      room.meta.nextSeq = Math.max(room.meta.nextSeq, record.message.seq + 1);
      break;
    case 'delivery': {
      const message = room.messages.get(record.messageId);
      if (!message?.deliveries.some((delivery) => delivery.sessionId === record.sessionId)) {
        throw new Error('Room log refers to an unknown delivery');
      }
      const deliveries = message.deliveries.map((delivery) => delivery.sessionId === record.sessionId
        ? { ...delivery, ...record.patch } : delivery);
      room.messages.set(message.id, { ...message, deliveries });
      break;
    }
    case 'transaction':
      for (const change of record.records) apply(room, change);
      break;
    default:
      throw new Error('Unknown Room log record');
  }
}

// Serialize the latest state of each retained message. Only retire records for
// which every delivery is terminal, and always start with the oldest eligible one.
function compact(room, preserveId) {
  const head = line({ type: 'meta', meta: room.meta });
  const entries = [...room.messages.values()].map((message) => {
    const encoded = line({ type: 'message', message });
    const outstanding = message.deliveries.filter((d) => !FINAL_STATES.has(d.state)).length;
    return { id: message.id, encoded, cost: Buffer.byteLength(encoded) + outstanding * DELIVERY_RESERVE,
      removable: outstanding === 0 && message.id !== preserveId };
  });
  let cost = Buffer.byteLength(head) + entries.reduce((sum, entry) => sum + entry.cost, 0);
  for (const entry of entries) {
    if (cost <= MAX_BYTES && room.messages.size <= MAX_MESSAGES) break;
    if (!entry.removable) continue;
    room.messages.delete(entry.id);
    cost -= entry.cost;
  }
  if (cost > MAX_BYTES || room.messages.size > MAX_MESSAGES) throw new Error('room_capacity');
  return head + entries.filter((entry) => room.messages.has(entry.id)).map((entry) => entry.encoded).join('');
}

function recoveryRecords(room) {
  const records = [];
  for (const message of room.messages.values()) {
    for (const delivery of message.deliveries) {
      if (FINAL_STATES.has(delivery.state)) continue;
      const uncertain = delivery.state === 'injecting' || delivery.state === 'delivered';
      records.push({
        type: 'delivery', messageId: message.id, sessionId: delivery.sessionId,
        patch: uncertain
          ? { state: 'failed', reason: 'delivery_outcome_unknown' }
          : { state: 'cancelled', reason: 'app_restart' },
      });
    }
  }
  return records;
}

function createRoomLog(directory) {
  const cache = new Map();
  const { O_NOFOLLOW, O_RDONLY, O_APPEND, O_CREAT, O_WRONLY } = fs.constants;

  function fileFor(projectId) {
    if (!isProjectId(projectId)) throw new Error('Unknown project');
    return path.join(directory, projectId + '.jsonl');
  }

  function privateDirectory() {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(directory).isDirectory()) throw new Error('Invalid Room directory');
    fs.chmodSync(directory, 0o700);
  }

  function write(file, flags, content) {
    const fd = fs.openSync(file, flags | O_NOFOLLOW, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  function replace(file, content) {
    privateDirectory();
    const temp = path.join(directory, '.room-' + randomUUID());
    try {
      write(temp, O_CREAT | O_WRONLY | fs.constants.O_EXCL, content);
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  function commit(projectId, room, records, { rewrite = false, preserveId } = {}) {
    if (!records.length && !rewrite) return room;
    const next = { meta: { ...room.meta }, messages: new Map(room.messages) };
    const record = records.length === 1 ? records[0] : { type: 'transaction', records };
    apply(next, record);
    const encoded = line(record);
    const bytes = room.bytes + Buffer.byteLength(encoded);
    let outstanding = 0;
    for (const message of next.messages.values()) {
      outstanding += message.deliveries.filter((d) => !FINAL_STATES.has(d.state)).length;
    }
    const file = fileFor(projectId);
    if (rewrite || bytes + outstanding * DELIVERY_RESERVE > MAX_BYTES || next.messages.size > MAX_MESSAGES) {
      const content = compact(next, preserveId);
      replace(file, content);
      next.bytes = Buffer.byteLength(content);
    } else {
      privateDirectory();
      try {
        write(file, O_CREAT | O_WRONLY | O_APPEND, encoded);
      } catch (err) {
        cache.delete(projectId);
        throw err;
      }
      next.bytes = bytes;
    }
    cache.set(projectId, next);
    return next;
  }

  function load(projectId) {
    if (cache.has(projectId)) return cache.get(projectId);
    const file = fileFor(projectId);
    const room = emptyRoom();
    let content;
    try {
      if (!fs.lstatSync(directory).isDirectory()) throw new Error('Invalid Room directory');
      const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) throw new Error('Invalid Room log');
        fs.fchmodSync(fd, 0o600);
        content = fs.readFileSync(fd, 'utf8');
        room.bytes = stat.size;
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      cache.set(projectId, room);
      return room;
    }

    // An incomplete final append is the only recoverable parse error. Keep
    // earlier newline-terminated records and leave a corrupt interior intact.
    const end = content.lastIndexOf('\n') + 1;
    const records = content.slice(0, end).split('\n');
    for (const [index, record] of records.entries()) {
      if (!record) continue;
      try {
        apply(room, JSON.parse(record));
      } catch {
        throw new Error(`Invalid Room log record at line ${index + 1}`);
      }
    }
    const recovery = recoveryRecords(room);
    if (recovery.length || end < content.length || room.bytes > MAX_BYTES || room.messages.size > MAX_MESSAGES) {
      return commit(projectId, room, recovery, { rewrite: true });
    }
    cache.set(projectId, room);
    return room;
  }

  function clear(projectId, meta) {
    return commit(projectId, emptyRoom(meta), [], { rewrite: true });
  }

  function remove(projectId) {
    const file = fileFor(projectId);
    try {
      if (!fs.lstatSync(directory).isDirectory()) throw new Error('Invalid Room directory');
      fs.unlinkSync(file);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    cache.delete(projectId);
  }

  return { load, commit, clear, remove };
}

module.exports = { createRoomLog, isProjectId, FINAL_STATES };
