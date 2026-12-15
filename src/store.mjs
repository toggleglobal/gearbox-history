/**
 * Storage abstraction for conversation history.
 *
 * `HistoryStore` is the only interface the rest of the plugin uses. `LocalStore`
 * is the default implementation (files under the user's home directory). A future
 * `RemoteStore` must implement the same methods and is only selected when the user
 * explicitly configures it; nothing in this module transmits data over a network.
 *
 * Layout (per conversation, one directory each):
 *   <root>/conversations/<conversationId>/meta.json      identity, lineage, cursors
 *   <root>/conversations/<conversationId>/events.jsonl   append-only captured events
 *   <root>/conversations/<conversationId>/summary.json   latest compaction summary
 */
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync, rmSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/** @typedef {{ id: string, type: 'user'|'assistant'|'tool_use'|'tool_result'|'summary', uuid?: string, ts: string, agentId?: string|null, text?: string, tool?: string, input?: unknown, isError?: boolean }} HistoryEvent */

export class HistoryStore {
  /** @returns {Promise<void>|void} */ ensureConversation() { throw new Error('not implemented'); }
  appendEvents(_conversationId, _events) { throw new Error('not implemented'); }
  readEvents(_conversationId, _opts) { throw new Error('not implemented'); }
  readMeta(_conversationId) { throw new Error('not implemented'); }
  writeMeta(_conversationId, _meta) { throw new Error('not implemented'); }
  readSummary(_conversationId) { throw new Error('not implemented'); }
  writeSummary(_conversationId, _summary) { throw new Error('not implemented'); }
  listConversations() { throw new Error('not implemented'); }
  deleteConversation(_conversationId) { throw new Error('not implemented'); }
}

function safeId(id) {
  const s = String(id || '');
  if (!/^[A-Za-z0-9_.-]{1,200}$/.test(s) || s === '.' || s === '..') throw new Error(`invalid conversation id: ${id}`);
  return s;
}

function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, file);
}

export class LocalStore extends HistoryStore {
  /** @param {{ root: string }} opts */
  constructor({ root }) {
    super();
    if (!root) throw new Error('LocalStore requires a root directory');
    this.root = path.resolve(root);
  }

  #dir(id) {
    return path.join(this.root, 'conversations', safeId(id));
  }

  ensureConversation(id) {
    const dir = this.#dir(id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  appendEvents(id, events) {
    if (!events.length) return 0;
    const dir = this.ensureConversation(id);
    const lines = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
    appendFileSync(path.join(dir, 'events.jsonl'), lines, { mode: 0o600 });
    return events.length;
  }

  /** @returns {HistoryEvent[]} */
  readEvents(id, { limit } = {}) {
    const file = path.join(this.#dir(id), 'events.jsonl');
    if (!existsSync(file)) return [];
    const out = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // A torn final line (crash mid-append) must not poison the whole history.
      }
    }
    return limit ? out.slice(-limit) : out;
  }

  readMeta(id) {
    const file = path.join(this.#dir(id), 'meta.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  }

  writeMeta(id, meta) {
    const dir = this.ensureConversation(id);
    writeFileAtomic(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  }

  readSummary(id) {
    const file = path.join(this.#dir(id), 'summary.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  }

  writeSummary(id, summary) {
    const dir = this.ensureConversation(id);
    writeFileAtomic(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 2));
  }

  listConversations() {
    const base = path.join(this.root, 'conversations');
    if (!existsSync(base)) return [];
    return readdirSync(base)
      .map((id) => ({ id, meta: this.readMeta(id) }))
      .filter((c) => c.meta);
  }

  deleteConversation(id) {
    rmSync(this.#dir(id), { recursive: true, force: true });
  }

  /** Deletes conversations whose last activity is older than `retentionDays`. Returns removed ids. */
  prune(retentionDays, nowMs = Date.now()) {
    const cutoff = nowMs - retentionDays * 86400000;
    const removed = [];
    for (const { id, meta } of this.listConversations()) {
      const last = Date.parse(meta.updatedAt || meta.createdAt || 0);
      if (!Number.isFinite(last) || last < cutoff) {
        this.deleteConversation(id);
        removed.push(id);
      }
    }
    return removed;
  }

  sizeBytes() {
    const base = path.join(this.root, 'conversations');
    if (!existsSync(base)) return 0;
    let total = 0;
    for (const id of readdirSync(base)) {
      const dir = path.join(base, id);
      for (const f of readdirSync(dir)) total += statSync(path.join(dir, f)).size;
    }
    return total;
  }
}
