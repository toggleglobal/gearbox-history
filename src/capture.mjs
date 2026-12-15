/**
 * Incremental capture of Claude Code transcripts into the history store.
 *
 * Claude Code already writes every session as an append-only JSONL file
 * (`transcript_path`). We do NOT re-serialise that file. We read only the bytes
 * appended since our last cursor, keep the message-level events we need for
 * restoration and summarisation, redact and truncate them, and store them once.
 */
import { openSync, readSync, fstatSync, closeSync, existsSync } from 'node:fs';
import { redactDeep, redactString } from './redact.mjs';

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
    if (content.trim()) out.push({ ...base, type: role, text: cap(redactString(content), maxEventChars) });
    return out;
  }
  if (!Array.isArray(content)) return out;

  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      out.push({ ...base, type: role, text: cap(redactString(block.text), maxEventChars) });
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
export function readAppendedLines(file, offset) {
  // Claude Code writes the transcript asynchronously; on the very first prompt it may not exist yet.
  if (!existsSync(file)) return { lines: [], nextOffset: offset, reset: false };
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    // Transcript was truncated or replaced: start over.
    const start = offset > size ? 0 : offset;
    const len = size - start;
    if (len <= 0) return { lines: [], nextOffset: start, reset: start !== offset };
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl === -1) return { lines: [], nextOffset: start, reset: start !== offset }; // partial line, wait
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
