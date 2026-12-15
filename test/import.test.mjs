import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { DEFAULTS } from '../src/config.mjs';
import { LocalStore } from '../src/store.mjs';
import { importSessions, firstCwd, listTranscripts } from '../src/importer.mjs';
import { captureTranscript } from '../src/capture.mjs';

const line = (type, uuid, content, cwd) =>
  JSON.stringify({ type, uuid, cwd, timestamp: '2026-12-01T00:00:00.000Z', message: { role: type, content } }) + '\n';

function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), 'gbx-import-'));
  const projects = path.join(home, '.claude', 'projects');
  const mk = (proj, session, body, ageDays = 0) => {
    const dir = path.join(projects, proj);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${session}.jsonl`);
    writeFileSync(file, body);
    if (ageDays) {
      const t = new Date(Date.now() - ageDays * 86400000);
      utimesSync(file, t, t);
    }
    return file;
  };
  const a = mk('-work-app', 'sess-a', line('user', 'a1', 'Use Postgres. key sk-ant-api03-IMPORTSECRET000', '/work/app') + line('assistant', 'a2', [{ type: 'text', text: 'We decided to use pgx.' }], '/work/app'));
  mk('-work-secret', 'sess-b', line('user', 'b1', 'confidential', '/work/secret'));
  mk('-work-old', 'sess-c', line('user', 'c1', 'old', '/work/old'), 90);
  mk('-work-nocwd', 'sess-d', '{"type":"summary","summary":"x"}\n');
  mkdirSync(path.join(projects, '-work-app', 'sess-a', 'subagents'), { recursive: true });
  writeFileSync(path.join(projects, '-work-app', 'sess-a', 'subagents', 'agent-1.jsonl'), line('user', 's1', 'subagent', '/work/app'));
  const cfg = { ...DEFAULTS, enabled: true, storageDir: path.join(home, 'store'), excludeProjects: ['/work/secret'], retentionDays: 30, transcriptRoots: [projects] };
  return { home, projects, cfg, store: new LocalStore({ root: cfg.storageDir }), a };
}

test('lists only main-thread transcripts, not subagent files', () => {
  const { home, projects } = fixture();
  const ids = listTranscripts(projects).map((t) => t.sessionId).sort();
  assert.deepEqual(ids, ['sess-a', 'sess-b', 'sess-c', 'sess-d']);
  rmSync(home, { recursive: true, force: true });
});

test('firstCwd reads the project path from the transcript', () => {
  const { home, a } = fixture();
  assert.equal(firstCwd(a), '/work/app');
  rmSync(home, { recursive: true, force: true });
});

test('dry run reports what would be imported and writes nothing', () => {
  const { home, projects, cfg, store } = fixture();
  const r = importSessions({ store, cfg, projectsDir: projects, dryRun: true });
  assert.deepEqual({ ...r }, { sessions: 4, imported: 1, skippedExcluded: 1, skippedRetention: 1, skippedEmpty: 1, events: 0, dryRun: true });
  assert.equal(existsSync(cfg.storageDir), false);
  rmSync(home, { recursive: true, force: true });
});

test('import respects exclusions and retention, redacts, and is idempotent', () => {
  const { home, projects, cfg, store } = fixture();
  const r = importSessions({ store, cfg, projectsDir: projects });
  assert.equal(r.imported, 1);
  assert.equal(r.events, 2);
  assert.equal(store.readMeta('sess-a').cwd, '/work/app');
  assert.equal(store.readMeta('sess-a').imported, true);
  assert.equal(store.readMeta('sess-b'), null, 'excluded project must not be imported');
  assert.equal(store.readMeta('sess-c'), null, 'sessions past retention must not be imported');
  const text = store.readEvents('sess-a').map((e) => e.text).join('\n');
  assert.doesNotMatch(text, /IMPORTSECRET/);
  assert.equal(importSessions({ store, cfg, projectsDir: projects }).events, 0, 'second import adds nothing');
  rmSync(home, { recursive: true, force: true });
});

test('live capture after import continues from the same cursor without duplicates', () => {
  const { home, projects, cfg, store, a } = fixture();
  importSessions({ store, cfg, projectsDir: projects });
  appendFileSync(a, line('user', 'a3', 'New turn after import.', '/work/app'));
  const r = captureTranscript({ store, cfg, conversationId: 'sess-a', transcriptPath: a });
  assert.equal(r.appended, 1);
  assert.equal(store.readEvents('sess-a').length, 3);
  rmSync(home, { recursive: true, force: true });
});

test('CLI import refuses when history is disabled', async () => {
  const { run } = await import('../bin/gearbox-history.mjs');
  const { home } = fixture();
  const lines = [];
  const env = { GEARBOX_HISTORY_CONFIG: path.join(home, 'none.json'), GEARBOX_HISTORY_DIR: path.join(home, 'store') };
  assert.equal(run(['import'], { env, home, log: (s) => lines.push(s) }), 1);
  assert.match(lines.at(-1), /disabled/);
  rmSync(home, { recursive: true, force: true });
});

test('CLI import --dry-run then import against a home directory', async () => {
  const { run } = await import('../bin/gearbox-history.mjs');
  const { home } = fixture();
  const lines = [];
  const log = (s) => lines.push(String(s));
  const env = { GEARBOX_HISTORY_CONFIG: path.join(home, 'cfg.json'), GEARBOX_HISTORY_DIR: path.join(home, 'store') };
  run(['enable', '--exclude', '/work/secret'], { env, home, log });
  assert.equal(run(['import', '--dry-run'], { env, home, log }), 0);
  assert.match(lines.at(-1), /Dry run: would import 1 of 4/);
  assert.equal(run(['import'], { env, home, log }), 0);
  assert.match(lines.at(-1), /Imported 1 of 4 session\(s\), 2 new event/);
  rmSync(home, { recursive: true, force: true });
});

test('firstCwd finds a project path that sits past a very large early record', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'gbx-cwd-'));
  const file = path.join(home, 'big.jsonl');
  // Large content first, then the cwd field, so the path only appears past the first 1 KB.
  writeFileSync(file, '{"type":"user","message":{"content":"' + 'x'.repeat(700 * 1024) + '"},"cwd": "/late/path"}\n');
  assert.equal(firstCwd(file), '/late/path');
  assert.equal(firstCwd(file, 1024), null, 'the scan limit is honoured');
  rmSync(home, { recursive: true, force: true });
});
