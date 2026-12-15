/**
 * Incremental capture of Claude Code transcripts into the history store.
 *
 * Claude Code already writes every session as an append-only JSONL file
 * (`transcript_path`). We do NOT re-serialise that file. We read only the bytes
 * appended since our last cursor, keep the message-level events we need for
 * restoration and summarisation, redact and truncate them, and store them once.
 */
import { openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { redactDeep, redactString } from './redact.mjs';
import { stripInjected } from './sanitize.mjs';
import { isAllowedTranscript } from './config.mjs';

/** Upper bound per capture so one huge transcript cannot exhaust memory in a hook. */
export const MAX_READ_BYTES = 64 * 1024 * 1024;

const MAX_SEEN = 20000; // bounded de-dup memory per conversation

/** Turns one transcript record into zero or more history events. */
export function recordToEvents(rec, { maxToolResultChars = 2000, maxEventChars = 8000 } = {}) {
  const out = [];
  if (!rec || (rec.type !== 'user' && rec.type !== 'assistant')) return out;
  const role = rec.type;
  const ts = rec.timestamp || new Date().toISOString();
  const msg = rec.message || {};
  const content = msg.content;
  const base = { uuid: rec.uuid, ts, agentId: rec.isSidechain ? rec.agentId || 'sidechain' : null };

  const cap = (s, n) => (s.length > n ? s.slice(0, n) + `…[+${s.length - n} chars]` : s);

  if (typeof content === 'string') {
    const clean = role === 'user' ? stripInjected(content) : content;
    if (clean.trim()) out.push({ ...base, type: role, text: cap(redactString(clean), maxEventChars) });
    return out;
  }
  if (!Array.isArray(content)) return out;

  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      const clean = role === 'user' ? stripInjected(block.text) : block.text;
      if (clean.trim()) out.push({ ...base, type: role, text: cap(redactString(clean), maxEventChars) });
    } else if (block.type === 'tool_use') {
      out.push({
        ...base,
        type: 'tool_use',
        tool: String(block.name || 'unknown'),
        toolUseId: block.id,
        input: cap(JSON.stringify(redactDeep(block.input ?? {})), maxToolResultChars),
      });
    } else if (block.type === 'tool_result') {
      const text = Array.isArray(block.content)
        ? block.content.map((c) => (c && c.type === 'text' ? c.text : '')).join('\n')
        : String(block.content ?? '');
      out.push({
        ...base,
        type: 'tool_result',
        toolUseId: block.tool_use_id,
        isError: Boolean(block.is_error),
        text: cap(redactString(text), maxToolResultChars),
      });
    }
    // thinking / images / other block kinds are intentionally not captured.
  }
  return out;
}

/** Reads complete lines from `file` starting at byte `offset`. */
export function readAppendedLines(file, offset, maxReadBytes = MAX_READ_BYTES) {
  // Claude Code writes the transcript asynchronously; on the very first prompt it may not exist yet.
  // Open directly and handle ENOENT instead of checking first, which would be a TOCTOU race.
  let fd;
  try {
    fd = openSync(file, 'r');
  } catch (err) {
    if (err.code === 'ENOENT') return { lines: [], nextOffset: offset, reset: false };
    throw err;
  }
  try {
    const size = fstatSync(fd).size;
    // Transcript was truncated or replaced: start over.
    const start = offset > size ? 0 : offset;
    const len = Math.min(size - start, maxReadBytes);
    if (len <= 0) return { lines: [], nextOffset: start, reset: start !== offset };
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl === -1) {
      // A full read buffer with no newline means a single record exceeds the cap. Skip it
      // so capture keeps advancing; a partial line shorter than the cap is retried later.
      if (len === maxReadBytes) return { lines: [], nextOffset: start + len, reset: start !== offset };
      return { lines: [], nextOffset: start, reset: start !== offset };
    }
    const complete = buf.subarray(0, lastNl + 1).toString('utf8');
    return {
      lines: complete.split('\n').filter(Boolean),
      nextOffset: start + lastNl + 1,
      reset: start !== offset,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Captures everything new in a transcript since the stored cursor.
 *
 * @param {object} p
 * @param {import('./store.mjs').LocalStore} p.store
 * @param {object} p.cfg  validated config
 * @param {string} p.conversationId
 * @param {string} p.transcriptPath
 * @param {string} [p.agentId]  subagent identifier when capturing a sidechain transcript
 * @returns {{ appended: number, reset: boolean }}
 */
export function captureTranscript({ store, cfg, conversationId, transcriptPath, agentId = null }) {
  if (!isAllowedTranscript(transcriptPath, cfg)) {
    throw new Error('transcript path outside Claude Code project directory; refusing to read');
  }
  return withConversationLock(store, conversationId, () => captureLocked({ store, cfg, conversationId, transcriptPath, agentId }));
}

/**
 * Serialises read-modify-write of a conversation's meta and events. Main-thread and
 * subagent hooks can fire concurrently; without a lock both could read the same cursor
 * and append duplicate events. Uses an O_EXCL lock directory with stale-lock recovery.
 */
export function withConversationLock(store, conversationId, fn, { staleMs = 15000, timeoutMs = 5000 } = {}) {
  const dir = path.join(store.ensureConversation(conversationId), '.lock');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(dir);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(dir).mtimeMs > staleMs) {
          rmSync(dir, { recursive: true, force: true }); // holder crashed; reclaim
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) throw new Error('conversation lock timeout');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); // synchronous 10 ms back-off
    }
  }
  try {
    return fn();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function captureLocked({ store, cfg, conversationId, transcriptPath, agentId }) {
  const meta = store.readMeta(conversationId);
  if (!meta) throw new Error(`conversation ${conversationId} not initialised`);
  const cursors = meta.cursors || {};
  const key = agentId ? `agent:${agentId}` : 'main';
  const cursor = cursors[key] || { path: transcriptPath, offset: 0, seen: [] };
  const seen = new Set(cursor.seen || []);

  const { lines, nextOffset, reset } = readAppendedLines(transcriptPath, cursor.path === transcriptPath ? cursor.offset : 0);
  const events = [];
  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.uuid && seen.has(rec.uuid)) continue;
    for (const ev of recordToEvents(rec, cfg)) {
      // A subagent transcript is tagged with the hook's agent id, so its events can
      // never be mistaken for main-thread turns even if the record lacks isSidechain.
      if (agentId) ev.agentId = agentId;
      events.push({ id: `${rec.uuid || 'x'}:${events.length}`, ...ev });
    }
    if (rec.uuid) seen.add(rec.uuid);
  }

  store.appendEvents(conversationId, events);

  const seenArr = [...seen];
  cursors[key] = {
    path: transcriptPath,
    offset: nextOffset,
    seen: seenArr.length > MAX_SEEN ? seenArr.slice(-MAX_SEEN) : seenArr,
  };
  store.writeMeta(conversationId, {
    ...meta,
    cursors,
    updatedAt: new Date().toISOString(),
  });
  return { appended: events.length, reset };
}
