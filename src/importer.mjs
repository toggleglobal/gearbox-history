/**
 * Backfills existing Claude Code transcripts into the history store.
 *
 * Reads only main-thread transcripts (`<projects>/<project>/<session>.jsonl`) through the
 * same capture path as live hooks, so redaction, the transcript allowlist, exclusions and
 * retention all apply. Subagent transcripts are not imported.
 */
import { existsSync, readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import path from 'node:path';
import { captureTranscript } from './capture.mjs';
import { isExcludedProject } from './config.mjs';

/** Upper bound on how far into a transcript to look for its project path. */
export const CWD_SCAN_BYTES = 16 * 1024 * 1024;

/**
 * Finds the first `cwd` value in a transcript. Early records can be very large (tool output,
 * attachments), so this scans in chunks, up to CWD_SCAN_BYTES, rather than a fixed prefix.
 */
export function firstCwd(file, maxBytes = CWD_SCAN_BYTES) {
  const fd = openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(256 * 1024);
    let carry = '';
    let pos = 0;
    while (pos < maxBytes) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, maxBytes - pos), pos);
      if (n === 0) break;
      pos += n;
      const text = carry + chunk.subarray(0, n).toString('utf8');
      const lastNl = text.lastIndexOf('\n');
      const complete = lastNl === -1 ? '' : text.slice(0, lastNl);
      carry = lastNl === -1 ? text : text.slice(lastNl + 1);
      const m = complete.match(/"cwd":\s*"((?:[^"\\]|\\.)*)"/);
      if (m) return JSON.parse(`"${m[1]}"`);
    }
    const m = carry.match(/"cwd":\s*"((?:[^"\\]|\\.)*)"/);
    return m ? JSON.parse(`"${m[1]}"`) : null;
  } finally {
    closeSync(fd);
  }
}

/** Lists main-thread transcripts: <projectsDir>/<project>/<session>.jsonl */
export function listTranscripts(projectsDir) {
  if (!existsSync(projectsDir)) return [];
  const out = [];
  for (const project of readdirSync(projectsDir)) {
    const dir = path.join(projectsDir, project);
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      continue; // a file at the top level, not a project directory
    }
    for (const f of entries) {
      if (!f.endsWith('.jsonl')) continue;
      const file = path.join(dir, f);
      out.push({ file, sessionId: f.slice(0, -'.jsonl'.length), mtimeMs: statSync(file).mtimeMs });
    }
  }
  return out;
}

/**
 * @param {object} p
 * @param {import('./store.mjs').LocalStore} p.store
 * @param {object} p.cfg           validated config; transcriptRoots must include projectsDir
 * @param {string} p.projectsDir   Claude Code projects directory
 * @param {boolean} [p.dryRun]
 * @param {number} [p.nowMs]
 * @returns {{ sessions: number, imported: number, skippedExcluded: number, skippedRetention: number, skippedEmpty: number, events: number, dryRun: boolean }}
 */
export function importSessions({ store, cfg, projectsDir, dryRun = false, nowMs = Date.now() }) {
  const cutoff = nowMs - cfg.retentionDays * 86400000;
  const result = { sessions: 0, imported: 0, skippedExcluded: 0, skippedRetention: 0, skippedEmpty: 0, events: 0, dryRun };
  const cfgWithRoot = { ...cfg, transcriptRoots: [...(cfg.transcriptRoots || []), projectsDir] };

  for (const t of listTranscripts(projectsDir)) {
    result.sessions++;
    if (t.mtimeMs < cutoff) {
      result.skippedRetention++;
      continue;
    }
    const cwd = firstCwd(t.file);
    if (!cwd) {
      result.skippedEmpty++;
      continue;
    }
    if (isExcludedProject(cwd, cfg)) {
      result.skippedExcluded++;
      continue;
    }
    if (dryRun) {
      result.imported++;
      continue;
    }
    const now = new Date(nowMs).toISOString();
    if (!store.readMeta(t.sessionId)) {
      store.writeMeta(t.sessionId, { conversationId: t.sessionId, cwd, createdAt: now, updatedAt: now, parentConversationId: null, cursors: {}, imported: true });
    }
    const { appended } = captureTranscript({ store, cfg: cfgWithRoot, conversationId: t.sessionId, transcriptPath: t.file });
    result.events += appended;
    result.imported++;
  }
  return result;
}
