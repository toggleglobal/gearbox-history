import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN = path.join(PLUGIN, 'hooks', 'run.mjs');

function hook(payload, env) {
  const r = spawnSync(process.execPath, [RUN], { input: JSON.stringify(payload), env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0, `hook must always exit 0 (stderr: ${r.stderr})`);
  return r.stdout ? JSON.parse(r.stdout) : {};
}

const line = (type, uuid, content, extra = {}) =>
  JSON.stringify({ type, uuid, timestamp: new Date().toISOString(), message: { role: type, content }, ...extra }) + '\n';

test('end-to-end: capture across turns, compaction, resume in a second session, isolation between projects', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'gbx-e2e-'));
  const env = {
    HOME: home,
    GEARBOX_HISTORY_ENABLED: '1',
    GEARBOX_HISTORY_DIR: path.join(home, 'store'),
    CLAUDE_PLUGIN_ROOT: PLUGIN,
  };
  const projects = path.join(home, '.claude', 'projects', '-work-app');
  mkdirSync(projects, { recursive: true });
  const transcript = path.join(projects, 'sess-A.jsonl');
  const other = path.join(projects, 'sess-B.jsonl');
  writeFileSync(transcript, line('user', 'u1', 'Always use Postgres, never SQLite. My key is sk-ant-api03-SECRETSECRET123'));
  writeFileSync(other, line('user', 'o1', 'Unrelated project: use Rust.'));

  // Session A: first turn captured on Stop.
  assert.deepEqual(hook({ hook_event_name: 'Stop', session_id: 'sess-A', cwd: '/work/app', transcript_path: transcript }, env), {});
  // Another project's session must not contaminate restoration.
  hook({ hook_event_name: 'Stop', session_id: 'sess-B', cwd: '/work/other', transcript_path: other }, env);

  // Second turn appended by Claude Code itself.
  appendFileSync(transcript, line('assistant', 'a1', [{ type: 'text', text: 'We decided to use the pgx driver for Postgres.' }]));
  appendFileSync(transcript, line('assistant', 'a2', [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/work/app/db.go', old_string: 'x', new_string: 'y' } }]));
  hook({ hook_event_name: 'Stop', session_id: 'sess-A', cwd: '/work/app', transcript_path: transcript }, env);

  // Compaction: plain-text instructions for the summary.
  const pre = spawnSync(process.execPath, [RUN], { input: JSON.stringify({ hook_event_name: 'PreCompact', session_id: 'sess-A', cwd: '/work/app', transcript_path: transcript, trigger: 'auto' }), env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(pre.status, 0);
  assert.match(pre.stdout, /Always use Postgres/);
  assert.doesNotMatch(pre.stdout, /SECRETSECRET/, 'secrets must never reach summaries');
  hook({ hook_event_name: 'PostCompact', session_id: 'sess-A', cwd: '/work/app', trigger: 'auto', compact_summary: 'Summary text' }, env);

  // Session resumed later (new process, same stored state): context restored, scoped to its project.
  const resumed = hook({ hook_event_name: 'SessionStart', session_id: 'sess-A', cwd: '/work/app', source: 'resume' }, env); // compacted above, so pins are re-injected
  const ctx = resumed.hookSpecificOutput.additionalContext;
  assert.match(ctx, /Always use Postgres/);
  assert.match(ctx, /db\.go/);
  assert.doesNotMatch(ctx, /Rust/, 'other project leaked into restored context');
  assert.doesNotMatch(ctx, /SECRETSECRET/);

  // /clear in the same project links to the previous conversation (fresh session id).
  const cleared = hook({ hook_event_name: 'SessionStart', session_id: 'sess-C', cwd: '/work/app', source: 'clear' }, env);
  assert.match(cleared.hookSpecificOutput.additionalContext, /Always use Postgres/);

  // Startup of an unrelated new session injects nothing.
  assert.deepEqual(hook({ hook_event_name: 'SessionStart', session_id: 'sess-D', cwd: '/work/app', source: 'startup' }, env), {});

  // Nothing secret is on disk.
  const stored = readFileSync(path.join(home, 'store', 'conversations', 'sess-A', 'events.jsonl'), 'utf8');
  assert.doesNotMatch(stored, /sk-ant-api03/);

  rmSync(home, { recursive: true, force: true });
});

test('end-to-end: disabled by default writes nothing and emits nothing', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'gbx-off-'));
  const transcript = path.join(home, 't.jsonl');
  writeFileSync(transcript, line('user', 'u1', 'hi'));
  const env = { HOME: home, GEARBOX_HISTORY_CONFIG: path.join(home, 'none.json'), GEARBOX_HISTORY_DIR: path.join(home, 'store') };
  assert.deepEqual(hook({ hook_event_name: 'Stop', session_id: 's', cwd: '/x', transcript_path: transcript }, env), {});
  assert.deepEqual(hook({ hook_event_name: 'SessionStart', session_id: 's', cwd: '/x', source: 'resume' }, env), {});
  rmSync(home, { recursive: true, force: true });
});

test('malformed stdin never breaks the session', () => {
  const r = spawnSync(process.execPath, [RUN], { input: '{not json', encoding: 'utf8' });
  assert.equal(r.status, 0);
});
