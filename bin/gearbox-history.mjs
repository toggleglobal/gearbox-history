#!/usr/bin/env node
/**
 * gearbox-history — manage the optional Gearbox conversation-history plugin.
 *
 *   gearbox-history enable [--retention-days N] [--exclude /abs/path ...]
 *   gearbox-history disable
 *   gearbox-history status
 *   gearbox-history list
 *   gearbox-history show <conversationId>     print the context that would be restored
 *   gearbox-history delete <conversationId>
 *   gearbox-history import [--dry-run]        backfill past Claude Code sessions
 *   gearbox-history prune                     apply retention now
 *   gearbox-history purge --yes               delete ALL stored history
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, defaultConfigPath } from '../src/config.mjs';
import { LocalStore } from '../src/store.mjs';
import { buildRestoreContext } from '../src/restore.mjs';
import { importSessions } from '../src/importer.mjs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const USAGE = 'usage: gearbox-history <enable|disable|status|list|show|delete|import [--dry-run]|prune|purge>';
const UPDATE_COMMAND = 'claude plugin update gearbox-history@gearbox';

/** The installed plugin version, read from the plugin manifest next to this script. */
export function pluginVersion() {
  try {
    const manifest = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.claude-plugin', 'plugin.json');
    return JSON.parse(readFileSync(manifest, 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

export function run(argv, { env = process.env, home, log = console.log } = {}) {
  const [cmd, ...rest] = argv;
  const configPath = env.GEARBOX_HISTORY_CONFIG || defaultConfigPath(home);

  const readFileConfig = () => (existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {});
  const writeFileConfig = (obj) => {
    mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    writeFileSync(configPath, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  };

  switch (cmd) {
    case 'enable': {
      const cfg = readFileConfig();
      cfg.enabled = true;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--retention-days') cfg.retentionDays = Number(rest[++i]);
        else if (rest[i] === '--exclude') (cfg.excludeProjects ||= []).push(path.resolve(rest[++i]));
      }
      writeFileConfig(cfg);
      log(`History enabled. Config: ${configPath}`);
      return 0;
    }
    case 'disable': {
      writeFileConfig({ ...readFileConfig(), enabled: false });
      log('History disabled. Existing data is kept; run `purge --yes` to delete it.');
      return 0;
    }
    case 'status': {
      const cfg = loadConfig({ env, home });
      const store = new LocalStore({ root: cfg.storageDir });
      log(JSON.stringify({
        version: pluginVersion(),
        enabled: cfg.enabled,
        storageDir: cfg.storageDir,
        retentionDays: cfg.retentionDays,
        excludeProjects: cfg.excludeProjects,
        conversations: store.listConversations().length,
        bytes: store.sizeBytes(),
      }, null, 2));
      return 0;
    }
    case 'list': {
      const cfg = loadConfig({ env, home });
      const store = new LocalStore({ root: cfg.storageDir });
      const rows = store.listConversations().sort((a, b) => String(b.meta.updatedAt).localeCompare(String(a.meta.updatedAt)));
      for (const { id, meta } of rows) {
        log(`${id}\t${meta.updatedAt}\t${meta.cwd || '-'}${meta.parentConversationId ? `\t(parent ${meta.parentConversationId})` : ''}`);
      }
      return 0;
    }
    case 'show': {
      const cfg = loadConfig({ env, home });
      const store = new LocalStore({ root: cfg.storageDir });
      log(buildRestoreContext({ store, cfg, conversationId: rest[0], mode: 'carry' }) || '(nothing stored)');
      return 0;
    }
    case 'delete': {
      const cfg = loadConfig({ env, home });
      new LocalStore({ root: cfg.storageDir }).deleteConversation(rest[0]);
      log(`Deleted ${rest[0]}`);
      return 0;
    }
    case 'import': {
      const cfg = loadConfig({ env, home });
      if (!cfg.enabled) {
        log('History is disabled. Run `enable` first, then import.');
        return 1;
      }
      const dryRun = rest.includes('--dry-run');
      const projectsDir = path.join(home || homedir(), '.claude', 'projects');
      const r = importSessions({ store: new LocalStore({ root: cfg.storageDir }), cfg, projectsDir, dryRun });
      log(`${dryRun ? 'Dry run: would import' : 'Imported'} ${r.imported} of ${r.sessions} session(s), ${r.events} new event(s). Skipped: ${r.skippedExcluded} excluded, ${r.skippedRetention} past retention, ${r.skippedEmpty} without a project path.`);
      return 0;
    }
    case 'prune': {
      const cfg = loadConfig({ env, home });
      const removed = new LocalStore({ root: cfg.storageDir }).prune(cfg.retentionDays);
      log(`Pruned ${removed.length} conversation(s).`);
      return 0;
    }
    case 'purge': {
      if (!rest.includes('--yes')) {
        log('Refusing to purge without --yes.');
        return 1;
      }
      const cfg = loadConfig({ env, home });
      rmSync(path.join(cfg.storageDir, 'conversations'), { recursive: true, force: true });
      log('All stored history deleted.');
      return 0;
    }
    default:
      if (!cmd) {
        log(USAGE);
        return 0;
      }
      // An unknown command is most often one added in a newer release: Claude Code keeps an
      // installed plugin on its version until it is updated explicitly, so say how.
      log(`gearbox-history ${pluginVersion()}: unknown command "${cmd}".`);
      log(USAGE);
      log(`If "${cmd}" is in a newer release, update the plugin and restart Claude Code: ${UPDATE_COMMAND}`);
      return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('gearbox-history.mjs')) {
  process.exitCode = run(process.argv.slice(2));
}
