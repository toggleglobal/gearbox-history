/**
 * Secret redaction applied to every string before it is persisted.
 * Credentials must never reach disk, so this runs on all captured text,
 * including tool inputs and tool results.
 */

const PATTERNS = [
  // Anthropic / OpenAI style keys
  [/sk-ant-[A-Za-z0-9_-]{8,}/g, '[REDACTED:anthropic-key]'],
  [/sk-[A-Za-z0-9_-]{20,}/g, '[REDACTED:api-key]'],
  // Gearbox workspace / live tokens
  [/gbx_(?:live|test)_[A-Za-z0-9]{6,}/g, '[REDACTED:gearbox-token]'],
  // Bearer / Authorization headers
  [/(Authorization:\s*Bearer\s+)[^\s'"]+/gi, '$1[REDACTED]'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g, '$1[REDACTED]'],
  // Slack, Stripe, npm, Google API keys, JWTs
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[REDACTED:slack-token]'],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, '[REDACTED:stripe-key]'],
  [/\bnpm_[A-Za-z0-9]{30,}\b/g, '[REDACTED:npm-token]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED:google-key]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED:jwt]'],
  // AWS access key ids
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws-key-id]'],
  // GitHub tokens
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED:github-token]'],
  // key=value style secrets (env exports, JSON fields, CLI flags)
  [
    /((?:api[_-]?key|secret|token|password|passwd|auth[_-]?token|access[_-]?key)["']?\s*[:=]\s*["']?)([^\s"',;}]{6,})/gi,
    '$1[REDACTED]',
  ],
  // PEM private keys
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED:private-key]'],
];

export function redactString(text) {
  let out = String(text);
  for (const [re, repl] of PATTERNS) out = out.replace(re, repl);
  return out;
}

/** Deep-redacts every string inside a JSON-compatible value. */
export function redactDeep(value) {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
    return out;
  }
  return value;
}
