#!/usr/bin/env node
/**
 * Single entrypoint for every history hook. Claude Code pipes the hook payload
 * to stdin as JSON; we print the hook response (or nothing) to stdout.
 *
 * Always exits 0 so a history failure can never block the user's session.
 */
import { handleHook } from '../src/engine.mjs';

const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  let input = {};
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    process.exit(0);
  }
  try {
    const out = handleHook(input);
    if (out && typeof out.plainText === 'string') {
      // PreCompact: plain stdout becomes instructions for the compaction summary.
      if (out.plainText) process.stdout.write(out.plainText.slice(0, 9500));
    } else if (out && Object.keys(out).length) {
      process.stdout.write(JSON.stringify(out));
    }
  } catch {
    /* swallow: see engine contract */
  }
  process.exit(0);
});
