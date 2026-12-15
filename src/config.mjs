/**
 * Plugin configuration. History management is OFF unless `enabled` is set
 * explicitly, so users who do not opt in keep Gearbox's zero-retention behaviour.
 *
 * Resolution order (later wins): defaults < config file < environment variables.
 *   config file: $GEARBOX_HISTORY_CONFIG or ~/.gearbox/history/config.json
 *   env:         GEARBOX_HISTORY_ENABLED=1, GEARBOX_HISTORY_DIR, GEARBOX_HISTORY_RETENTION_DAYS
 */
import { readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULTS = Object.freeze({
  enabled: false,
  storageDir: null, // resolved below to ~/.gearbox/history/data
  retentionDays: 30,
  excludeProjects: [], // absolute path prefixes; sessions started inside are never captured
  restoreMaxChars: 12000, // budget for injected context on resume / post-compaction
  carryOver: 'clear', // 'off' | 'clear' | 'clear+startup': when a NEW session inherits the previous one in this project
  carryOverMaxAgeHours: 24, // 'startup' carry-over only from conversations active this recently
  recentTurns: 8, // verbatim turns carried into restored context
  maxToolResultChars: 2000, // tool results are truncated before storage
  maxEventChars: 8000,
});

export function defaultConfigPath(home = os.homedir()) {
  return path.join(home, '.gearbox', 'history', 'config.json');
}

export function defaultStorageDir(home = os.homedir()) {
  return path.join(home, '.gearbox', 'history', 'data');
}

function readJsonIfExists(file) {
  if (!file || !existsSync(file)) return {};
  return JSON.parse(readFileSync(file, 'utf8'));
}

function toBool(v) {
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

/**
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [opts]
 */
export function loadConfig({ env = process.env, home = os.homedir() } = {}) {
  const file = env.GEARBOX_HISTORY_CONFIG || defaultConfigPath(home);
  const fromFile = readJsonIfExists(file);
  const cfg = { ...DEFAULTS, storageDir: defaultStorageDir(home), ...fromFile };

  if (env.GEARBOX_HISTORY_ENABLED !== undefined) cfg.enabled = toBool(env.GEARBOX_HISTORY_ENABLED);
  if (env.GEARBOX_HISTORY_DIR) cfg.storageDir = env.GEARBOX_HISTORY_DIR;
  if (env.GEARBOX_HISTORY_RETENTION_DAYS) cfg.retentionDays = Number(env.GEARBOX_HISTORY_RETENTION_DAYS);

  cfg.enabled = Boolean(cfg.enabled);
  cfg.excludeProjects = (cfg.excludeProjects || []).map((p) => path.resolve(String(p)));
  validate(cfg);
  return cfg;
}

export function validate(cfg) {
  if (!['off', 'clear', 'clear+startup'].includes(cfg.carryOver)) {
    throw new Error("history config: carryOver must be 'off', 'clear' or 'clear+startup'");
  }
  const num = ['retentionDays', 'restoreMaxChars', 'recentTurns', 'maxToolResultChars', 'maxEventChars', 'carryOverMaxAgeHours'];
  for (const k of num) {
    if (!Number.isFinite(cfg[k]) || cfg[k] < 0) throw new Error(`history config: ${k} must be a non-negative number`);
  }
  if (typeof cfg.storageDir !== 'string' || !cfg.storageDir) throw new Error('history config: storageDir required');
  return cfg;
}

/** True when a project directory falls under an excluded prefix. */
export function isExcludedProject(cwd, cfg) {
  if (!cwd) return false;
  const abs = path.resolve(cwd);
  return cfg.excludeProjects.some((ex) => abs === ex || abs.startsWith(ex + path.sep));
}
