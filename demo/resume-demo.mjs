#!/usr/bin/env node
/**
 * Demonstrates seamless resumption across sessions without needing API access.
 *
 * It drives the real hook entrypoint (hooks/run.mjs) in separate processes exactly as
 * Claude Code does: hook JSON on stdin, transcript JSONL on disk in Claude Code's
 * format. Everything runs in a temporary directory and is deleted afterwards.
 *
 *   node demo/resume-demo.mjs
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(path.join(tmpdir(), 'gbx-demo-'));
const env = { ...process.env, HOME: home, GEARBOX_HISTORY_ENABLED: '1', GEARBOX_HISTORY_DIR: path.join(home, 'store') };
const project = '/work/payments-api';
const projectsDir = path.join(home, '.claude', 'projects', '-work-payments-api');
mkdirSync(projectsDir, { recursive: true });
const transcript = path.join(projectsDir, 'session-1.jsonl');

let n = 0;
const line = (type, content) =>
  JSON.stringify({ type, uuid: `demo-${++n}`, timestamp: new Date().toISOString(), message: { role: type, content } }) + '\n';

function hook(payload) {
  const r = spawnSync(process.execPath, [path.join(PLUGIN, 'hooks', 'run.mjs')], { input: JSON.stringify(payload), env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`hook failed: ${r.stderr}`);
  return r.stdout;
}

const banner = (t) => console.log(`\n\x1b[1m━━ ${t}\x1b[0m`);

banner('Session 1 — the user works normally; hooks capture in the background');
writeFileSync(transcript, line('user', 'Add idempotency keys to POST /payments. Use Postgres advisory locks, never Redis. API key is sk-ant-api03-DEMOSECRET0000.'));
hook({ hook_event_name: 'UserPromptSubmit', session_id: 'session-1', cwd: project, transcript_path: transcript, prompt: '…' });
appendFileSync(transcript, line('assistant', [
  { type: 'text', text: 'We decided to store keys in an idempotency_keys table with a 24h TTL.' },
  { type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: `${project}/internal/payments/handler.go`, old_string: 'a', new_string: 'b' } },
]));
appendFileSync(transcript, line('user', [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }]));
appendFileSync(transcript, line('assistant', [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'go test ./internal/payments/...' } }]));
appendFileSync(transcript, line('user', [{ type: 'tool_result', tool_use_id: 'tu2', content: 'FAIL TestConcurrentRetry: lock not released', is_error: true }]));
hook({ hook_event_name: 'Stop', session_id: 'session-1', cwd: project, transcript_path: transcript });
console.log('captured turn 1 (secrets redacted before storage)');

banner('Context fills up → auto-compaction. PreCompact steers the native summary:');
console.log(hook({ hook_event_name: 'PreCompact', session_id: 'session-1', cwd: project, transcript_path: transcript, trigger: 'auto' }));
hook({ hook_event_name: 'PostCompact', session_id: 'session-1', cwd: project, trigger: 'auto', compact_summary: 'Working on idempotency for POST /payments.' });
hook({ hook_event_name: 'SessionEnd', session_id: 'session-1', cwd: project, transcript_path: transcript, reason: 'prompt_input_exit' });
console.log('\n(session 1 exits — the claude process is gone)');

banner('Next day — `claude --resume` → SessionStart(resume) injects:');
const resumed = JSON.parse(hook({ hook_event_name: 'SessionStart', session_id: 'session-1', cwd: project, source: 'resume' }));
console.log(resumed.hookSpecificOutput.additionalContext);

banner('User runs /clear (new session id) → context carries over from the same project:');
const cleared = JSON.parse(hook({ hook_event_name: 'SessionStart', session_id: 'session-2', cwd: project, source: 'clear' }));
console.log(cleared.hookSpecificOutput.additionalContext.split('\n').slice(0, 6).join('\n') + '\n…');

banner('A fresh session in a different project gets nothing (no contamination):');
console.log(JSON.stringify(hook({ hook_event_name: 'SessionStart', session_id: 'session-3', cwd: '/work/other', source: 'startup' }) || '(no output)'));

rmSync(home, { recursive: true, force: true });
console.log('\n✔ demo complete; temporary store deleted');
