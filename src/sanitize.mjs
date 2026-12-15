/**
 * Removes text that Claude Code or its host injects into user messages. This text was not
 * typed by the user: it is search results, agent or skill catalogues, reminders and
 * notifications. Stored as user instructions it would be replayed as if the user had said it,
 * so it is dropped before redaction and storage.
 */

// Top-level wrappers the host adds. Keep this list narrow: real user pastes use
// <pasted_content> and similar tags, which are kept.
export const INJECTED_TAGS = [
  'system-reminder',
  'external_links',
  'agent_transcripts',
  'agent_skills',
  'side-sessions-event',
  'task-notification',
  'autonomous-loop',
  'autonomous-loop-dynamic',
  'local-command-stdout',
  'local-command-stderr',
  'local-command-caveat',
  'ide_selection',
  'ide_opened_file',
  'user-prompt-submit-hook',
  'cursor_commands',
  'cursor_rules',
];

const BLOCKS = INJECTED_TAGS.map(
  // A block with no closing tag runs to the end of the message: the host's wrapper was cut off.
  (tag) => new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?(?:<\\/${tag}>|$)`, 'g'),
);

/** Returns `text` with every injected wrapper block removed, and surrounding whitespace trimmed. */
export function stripInjected(text) {
  let out = String(text);
  for (const re of BLOCKS) out = out.replace(re, '');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}
