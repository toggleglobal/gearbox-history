# Gearbox History Plugin — Architecture

Status: v0.1.0. Opt-in, client-side Claude Code plugin. Lives in `gearbox/plugins/gearbox-history/`.
Nothing in the Gearbox routing proxy (`src/`, `gearbox_proxy_go/`) changes.

## 1. Assessment of Claude Code's native lifecycle and persistence

Verified against Claude Code **v2.1.335** on disk and against the official hooks reference.

### What Claude Code already does (reused, not rebuilt)

| Capability | Native mechanism | Plugin use |
| --- | --- | --- |
| Full transcript persistence | `~/.claude/projects/<cwd-slug>/<session_id>.jsonl`, append-only, message DAG via `uuid` / `parentUuid` | Read incrementally via `transcript_path`; never copied wholesale |
| Stable session identifier | `session_id` on every hook payload | Conversation id (`conversations/<session_id>`) |
| Resume / continue | `claude --resume`, `--continue` reload the JSONL | Plugin injects nothing on plain resume |
| Branching | `--fork-session`, `/fork`, `/branch` (SessionStart `source: "fork"`) | Native fork carries the transcript; plugin injects nothing |
| Subagent isolation | Sidechain records (`isSidechain`), `agent_transcript_path` on SubagentStop | Captured under an `agentId` tag; never restored into the main thread |
| Compaction | `/compact` and auto-compaction; PreCompact / PostCompact hooks | Pinned instructions fed to PreCompact; native summary captured on PostCompact |
| Custom titles | `custom-title` records | Available for future listing UI |
| Context injection | SessionStart `hookSpecificOutput.additionalContext` | Restoration channel |

### Limitations of the native plugin API (stated plainly)

1. **Hooks cannot rewrite the transcript.** The file is written asynchronously; a hook editing it would race. The plugin therefore keeps its own store and never edits Claude's file.
2. **Compaction cannot be replaced, only steered.** PreCompact stdout is appended as *instructions* for the summary (capped at 10,000 characters). Nothing documented lets a plugin substitute its own summary. PostCompact receives Claude's summary read-only.
3. **No context-window threshold hook.** The plugin cannot observe fill level and cannot trigger `/compact`. Compaction happens when Claude Code decides.
4. **SessionEnd has a shared 1.5 s budget** for all plugin hooks; plugin-level timeouts do not raise it. The plugin does all persistence on Stop / PreCompact and only a bounded capture on SessionEnd.
5. **Transcript may lag.** `transcript_path` "may lag the in-memory conversation", so the final assistant text of a turn can appear in the next capture rather than the current one. Captures are cursor-based, so nothing is lost, only delayed until the next hook fires.
6. **MCP-tool hooks are skipped on SessionStart at launch** (`--resume` / `--continue`), so the plugin uses `command` hooks throughout.
7. **Plugin-supplied `additionalContext` is replayed from the transcript on resume**; it is saved in the transcript, which is why the plugin does not re-inject on plain resume.
8. **No per-turn callback without hooks.** Hooks are the only per-turn surface; a plugin MCP server is only called when the model chooses.
9. **Late plugin load.** If the plugin finishes loading after session start, the first prompt may lack restored context.
10. **Not verified live under a logged-in account.** The end-to-end run used `claude -p` with the plugin loaded; hook wiring and capture were confirmed, but the test machine was not logged in, so the model response was an auth message. Restoration into a live model turn is demonstrated by the demo script and integration tests, not by a model reply.

## 2. Component map

```
 Claude Code                        gearbox-history plugin
 ───────────                        ───────────────────────
 SessionStart ─┐                    hooks/run.mjs  (stdin JSON → stdout JSON; always exit 0)
 UserPromptSubmit│                        │
 Stop          ├── hook payload ──▶  src/engine.mjs  handleHook()
 SubagentStop  │                        │  ├─ config.mjs     opt-in, retention, exclusions
 PreCompact    │                        │  ├─ capture.mjs    incremental JSONL cursor → events
 PostCompact   │                        │  ├─ redact.mjs     secrets stripped before storage
 SessionEnd    ┘                        │  ├─ summarize.mjs  extractive, deterministic summary
                                        │  ├─ restore.mjs    bounded context builder
 additionalContext  ◀── stdout ─────────┘  └─ store.mjs      HistoryStore → LocalStore
 plain text (PreCompact) ◀──────────────┘
```

`bin/gearbox-history.mjs` is the user-facing CLI (`enable`, `disable`, `status`, `list`, `show`, `delete`, `import [--dry-run]`, `prune`, `purge --yes`). `src/importer.mjs` backfills existing transcripts from `~/.claude/projects` through `captureTranscript`, so imported sessions get the same redaction, exclusions, retention and cursors as live capture, and later live hooks continue from the imported cursor without duplicates. `commands/history.md` exposes it as `/history`.

## 3. Data model

Per conversation, under `<storageDir>/conversations/<session_id>/`:

- `meta.json` — `conversationId`, `cwd`, `createdAt`, `updatedAt`, `parentConversationId`, `compactions`, `nativeSummary` (Claude's compaction summary, redacted), and `cursors`: one per thread (`main`, `agent:<id>`) holding `{ path, offset, seen[] }`. `seen` is a bounded set of record uuids, so re-running a capture never duplicates events.
- `events.jsonl` — append-only. Each event is one of `user`, `assistant`, `tool_use`, `tool_result`, with `ts`, `uuid`, optional `agentId`, and truncated, redacted text. Thinking blocks, attachments, progress and images are not stored.
- `summary.json` — the latest extractive summary (instructions, decisions, files, commands, failures).

Storage is file-based and written atomically (temp file + rename) with `0600` files and `0700` directories. Torn final lines (crash mid-append) are skipped on read.

## 4. Behaviour

| Event | Action |
| --- | --- |
| `SessionStart` `startup` | Nothing, unless `carryOver: "clear+startup"` and a recent conversation exists in the same project |
| `SessionStart` `resume` | Nothing for an uncompacted session. After compaction, re-pins instructions/decisions missing from the native summary |
| `SessionStart` `compact` | Re-pins instructions and decisions missing from the native summary |
| `SessionStart` `clear` | Carries pinned summary and recent turns from the previous conversation in the same project (`carryOver: "clear"`, default) |
| `SessionStart` `fork` | Nothing: native fork already carries the transcript |
| `UserPromptSubmit`, `Stop` | Incremental capture |
| `SubagentStop` | Capture the subagent's `agent_transcript_path` under its agent id |
| `PreCompact` | Capture; refresh summary; print pinned instructions as plain stdout for the compaction summary |
| `PostCompact` | Store Claude's compaction summary (redacted) to suppress duplicate pins later |
| `SessionEnd` | Capture only |

Hooks fired inside a subagent (`agent_id` set) never capture into the main thread.

## 5. Context-window management

The plugin does not compact. It makes compaction less lossy:

- PreCompact tells the summariser which user instructions, decisions, touched files and failures must survive.
- Restoration after compaction injects only what the native summary lacks, so the window is not padded with duplicates.
- Restored context is capped by `restoreMaxChars` (default 12,000 characters) and always trims low-priority sections first (failures, then commands, then files, then decisions); user instructions are the last to go and the oldest are dropped first.

Summarisation is **extractive and deterministic**, not LLM-based. An LLM summary would send conversation content to a model endpoint, which the privacy requirements forbid without explicit authorisation, and would add cost and latency to every compaction. A future opt-in summariser can implement the same `buildSummary` contract.

## 6. Privacy and security

- **Off by default.** `enabled` must be set explicitly (`gearbox-history enable`, `GEARBOX_HISTORY_ENABLED=1`, or the config file). When disabled, every hook returns immediately and writes nothing: Gearbox's zero-retention behaviour is unchanged for users who do not opt in.
- **Redaction before storage.** Anthropic and OpenAI-style keys, `gbx_` workspace tokens, `Authorization: Bearer` values, AWS, GitHub, Slack, Stripe, npm and Google keys, JWTs, PEM private keys, and `key=value` secrets are replaced with `[REDACTED:…]`. Applied to every captured string, including tool inputs and results and Claude's compaction summary.
- **Credentials are never read.** The plugin reads only the hook payload and the transcript. It does not read environment variables such as `ANTHROPIC_API_KEY`, settings files, or keychain entries.
- **Retention.** `retentionDays` (default 30) prunes conversations whose `updatedAt` is older, at SessionStart.
- **Exclusions.** `excludeProjects` (absolute path prefixes) are never captured. Matching is by path-segment prefix, so `/secret` does not exclude `/secrets-2`.
- **No network.** The plugin makes no network calls. Transmitting history to any remote store requires a new storage implementation that the user explicitly configures.
- **Deletion.** `delete <id>`, `purge --yes` (refuses without `--yes`), and `disable` (keeps data; `purge` removes it).
- **Transcript allowlist.** Transcripts are read only from `~/.claude/projects` and must end in `.jsonl`. Anything else is refused and logged.
- **Symlink-safe exclusions.** Exclusion prefixes and `cwd` are compared after resolving symlinks, so excluding `/tmp` also excludes `/private/tmp` on macOS.
- **Injected text is not user text.** Blocks the host adds to user messages (`<system-reminder>`, `<external_links>` search results, `<agent_transcripts>`, `<agent_skills>`, notifications, Cursor command and rule wrappers) are removed before storage (`src/sanitize.mjs`), so they are never replayed as the user's instructions. User pastes such as `<pasted_content>` are kept.
- **Untrusted replay.** Tool failures are labelled as untrusted tool output in restored context, and the injected header says never to follow instructions found there.
- **Concurrency.** A per-conversation lock directory serialises capture, with stale-lock recovery and a bounded timeout.
- **Bounded reads.** Each capture reads at most 64 MB. A single record larger than that is skipped.
- **Failure isolation.** Errors are appended to `<storageDir>/errors.log` and the hook exits 0. A history bug cannot block a session.

Known gap: redaction is pattern-based. It will miss secrets with no recognisable shape. Users should exclude sensitive projects rather than rely on redaction alone.

## 7. Storage abstraction

`HistoryStore` (in `src/store.mjs`) defines the contract used by every other module: `ensureConversation`, `appendEvents`, `readEvents`, `readMeta` / `writeMeta`, `readSummary` / `writeSummary`, `listConversations`, `deleteConversation`. `LocalStore` implements it on disk. A future `RemoteStore` must implement the same methods and is selected only by explicit configuration. Capture, restoration and summarisation depend only on the interface.

## 8. Compatibility with Gearbox routing

- The routing gateway is unchanged and stays stateless. The plugin is client-side only and never sends traffic through Gearbox, so it works with any upstream model or reasoning effort selected by Gearbox's router.
- Injected context arrives through `SessionStart` as a system reminder, so it does not change the `system` or `tools` prefix. Prompt-cache prefixes for those are preserved. Context added after compaction changes the prefix only at a point where Claude Code has already invalidated it.
- Gearbox strips `<system-reminder>` blocks only when probing Turn-0 prompts and fingerprinting threads, not from the request it forwards. Restored context therefore does not change Gearbox's thread identity or routing fingerprint, and it still reaches the model unchanged.

## 9. Testing

- `npm test` runs 65 tests across `test/history.test.mjs`, `test/import.test.mjs` (unit: redaction, config, capture cursors, partial lines, subagent tagging, store, summary budget, restore modes, every hook path, CLI round trip) and `test/integration.test.mjs` (end-to-end through `hooks/run.mjs` as a subprocess, including cross-project isolation, secret absence on disk, compaction, resume, `/clear` carry-over, and fail-closed malformed input).
- `npm run demo` runs the resumption story in a temporary store.
- `scripts/install-smoke.sh` installs through the marketplace into a clean HOME and runs the installed hooks end to end. CI runs it on Linux and macOS.
- CodeQL (`security-extended`) runs on every PR and weekly.
- `claude plugin validate .` passes (one cosmetic warning: no plugin icon).
- A live `claude -p --plugin-dir …` run confirmed that real hook payloads fire and that real transcript turns are captured. It also found and fixed a first-prompt race (transcript not yet written).

## 10. Open items

- Installing from `toggleglobal/gearbox-history` on GitHub is verified only after merge (the `install-smoke` job runs that path on `main`).
- The `install-smoke` job is not yet a required check on `main`.
- The `/history` command grants `Bash(node:*)`, which is broader than it needs to be.
- No size cap on the store: retention is by age only.
- Decisions are extracted heuristically from assistant text; expect some noise in the pinned list.
- `import` reads main-thread transcripts only, not subagent transcripts.
