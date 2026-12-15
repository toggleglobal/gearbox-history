/**
 * Hook dispatcher. Maps Claude Code lifecycle events onto history operations.
 *
 * Contract: `handleHook` never throws into Claude Code. Any failure is recorded in
 * the plugin's error log and the hook returns an empty result, so a history bug can
 * never block a user's session.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, isExcludedProject } from './config.mjs';
import { LocalStore } from './store.mjs';
import { captureTranscript } from './capture.mjs';
import { buildSummary, renderSummary } from './summarize.mjs';
import { buildRestoreContext } from './restore.mjs';
import { redactString } from './redact.mjs';

const SAFE = /^[A-Za-z0-9_.-]{1,200}$/;

export function conversationIdFor(sessionId) {
  const s = String(sessionId || '');
  if (!SAFE.test(s) || s === '.' || s === '..') throw new Error('missing or invalid session_id');
  return String(sessionId);
}

function logError(root, err, event) {
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    appendFileSync(
      path.join(root, 'errors.log'),
      `${new Date().toISOString()} ${event} ${String(err && err.stack ? err.stack : err).split('\n').slice(0, 3).join(' | ')}\n`,
      { mode: 0o600 },
    );
  } catch {
    /* logging must never throw */
  }
}

/**
 * @param {object} input  parsed hook stdin JSON from Claude Code
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {string} [opts.home]
 * @param {import('./config.mjs').DEFAULTS} [opts.cfg] injected config (tests)
 * @param {LocalStore} [opts.store] injected store (tests)
 * @returns {object} JSON to print on stdout ({} when nothing to say)
 */
export function handleHook(input, { env = process.env, home, cfg: cfgOverride, store: storeOverride } = {}) {
  const event = input?.hook_event_name || '';
  let cfg;
  try {
    cfg = cfgOverride || loadConfig({ env, home });
  } catch (err) {
    logError(path.join(home || process.env.HOME || '.', '.gearbox', 'history'), err, `${event}:config`);
    return {};
  }
  if (!cfg.enabled) return {};
  if (isExcludedProject(input?.cwd, cfg)) return {};

  const store = storeOverride || new LocalStore({ root: cfg.storageDir });
  try {
    switch (event) {
      case 'SessionStart':
        return onSessionStart(input, { cfg, store });
      case 'UserPromptSubmit':
      case 'Stop':
        capture(input, { cfg, store });
        return {};
      case 'SubagentStop':
        captureSubagent(input, { cfg, store });
        return {};
      case 'PreCompact':
        // Plain-text stdout from PreCompact is appended to the compaction summary instructions.
        capture(input, { cfg, store });
        return { plainText: refreshSummary(input, { cfg, store }) };
      case 'PostCompact':
        recordNativeSummary(input, { store });
        return {};
      case 'SessionEnd':
        // SessionEnd shares a 1.5 s budget across plugins, so only persist here.
        capture(input, { cfg, store });
        return {};
      default:
        return {};
    }
  } catch (err) {
    logError(cfg.storageDir, err, event);
    return {};
  }
}

function ensureMeta(store, conversationId, input) {
  const existing = store.readMeta(conversationId);
  if (existing) return existing;
  const now = new Date().toISOString();
  const meta = {
    conversationId,
    cwd: input.cwd || null,
    createdAt: now,
    updatedAt: now,
    parentConversationId: null,
    cursors: {},
  };
  store.writeMeta(conversationId, meta);
  return meta;
}

function capture(input, { cfg, store }) {
  if (!input.transcript_path) return;
  // Main-session hooks also fire inside subagents (with agent_id). Subagent turns are
  // captured only via SubagentStop's agent_transcript_path, never into the main thread.
  if (input.agent_id) return;
  const id = conversationIdFor(input.session_id);
  ensureMeta(store, id, input);
  captureTranscript({ store, cfg, conversationId: id, transcriptPath: input.transcript_path });
}

function captureSubagent(input, { cfg, store }) {
  const transcript = input.agent_transcript_path;
  if (!transcript) return;
  const id = conversationIdFor(input.session_id);
  ensureMeta(store, id, input);
  const agentId = String(input.agent_id || input.subagent_id || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_');
  captureTranscript({ store, cfg, conversationId: id, transcriptPath: transcript, agentId });
}

/**
 * Keeps Claude Code's own compaction summary alongside ours so restoration can skip
 * pinned items the native summary already contains (no duplicated context).
 */
function recordNativeSummary(input, { store }) {
  if (!input.compact_summary) return;
  const id = conversationIdFor(input.session_id);
  ensureMeta(store, id, input);
  const meta = store.readMeta(id);
  store.writeMeta(id, {
    ...meta,
    nativeSummary: redactString(String(input.compact_summary)).slice(0, 50000),
    compactions: (meta.compactions || 0) + 1,
    updatedAt: new Date().toISOString(),
  });
}

/**
 * Refreshes the stored summary and returns compaction instructions (<= 10k chars is
 * enforced by Claude Code; we stay well under it) listing what must survive compaction.
 */
function refreshSummary(input, { cfg, store }) {
  const id = conversationIdFor(input.session_id);
  const summary = buildSummary(store.readEvents(id), { maxChars: Math.floor(cfg.restoreMaxChars * 0.6) });
  store.writeSummary(id, summary);
  const pinned = renderSummary(summary, Math.min(4000, Math.floor(cfg.restoreMaxChars * 0.5)));
  if (!pinned) return '';
  return [
    'Gearbox history: the summary MUST preserve the following pinned user instructions, decisions and file changes verbatim where possible.',
    pinned,
  ].join('\n\n');
}

/**
 * SessionStart: inject context only where native Claude Code restoration falls short.
 *
 *   resume   native transcript is reloaded → inject nothing, unless the session was
 *            compacted (then re-pin what compaction may have dropped)
 *   compact  re-pin instructions/decisions missing from the native summary
 *   fork     native fork carries the transcript → nothing
 *   clear    empty window → carry over the previous conversation in this project
 *            (cfg.carryOver 'clear' or 'clear+startup')
 *   startup  carry over only when cfg.carryOver === 'clear+startup' and the previous
 *            conversation is recent (cfg.carryOverMaxAgeHours)
 */
function onSessionStart(input, { cfg, store }) {
  const source = input.source || 'startup';
  const id = conversationIdFor(input.session_id);

  // Retention runs at session start, where there is a full hook budget.
  store.prune(cfg.retentionDays);

  switch (source) {
    case 'compact': {
      if (!store.readMeta(id)) return {};
      return contextOutput(buildRestoreContext({ store, cfg, conversationId: id, mode: 'pin' }));
    }
    case 'resume': {
      const meta = store.readMeta(id);
      if (!meta || !(meta.compactions > 0)) return {};
      return contextOutput(buildRestoreContext({ store, cfg, conversationId: id, mode: 'pin' }));
    }
    case 'clear':
    case 'startup': {
      const allowed = cfg.carryOver === 'clear+startup' || (source === 'clear' && cfg.carryOver === 'clear');
      if (!allowed) return {};
      const maxAgeMs = source === 'startup' ? cfg.carryOverMaxAgeHours * 3600000 : Infinity;
      const prev = previousConversationFor(store, input.cwd, id, maxAgeMs);
      if (!prev) return {};
      const meta = ensureMeta(store, id, input);
      store.writeMeta(id, { ...meta, parentConversationId: prev, updatedAt: new Date().toISOString() });
      return contextOutput(buildRestoreContext({ store, cfg, conversationId: prev, mode: 'carry' }));
    }
    default:
      return {}; // fork and unknown sources
  }
}

/** Most recently active other conversation in the same project, within maxAgeMs. */
function previousConversationFor(store, cwd, excludeId, maxAgeMs = Infinity, nowMs = Date.now()) {
  const candidates = store
    .listConversations()
    .filter((c) => c.id !== excludeId && c.meta.cwd === (cwd || null))
    .filter((c) => nowMs - Date.parse(c.meta.updatedAt || 0) <= maxAgeMs)
    .sort((a, b) => String(b.meta.updatedAt).localeCompare(String(a.meta.updatedAt)));
  return candidates.length ? candidates[0].id : null;
}

function contextOutput(text) {
  if (!text) return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: text,
    },
  };
}
