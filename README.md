# gearbox-history

An optional Claude Code plugin that keeps conversation history across sessions. It is **off until you enable it**.

## Install

Requires Node 22.5+ and Claude Code 2.1+.

```bash
claude plugin marketplace add toggleglobal/gearbox-history
claude plugin install gearbox-history@gearbox
```

Then, inside Claude Code:

```
/history enable
```

## Update

Claude Code keeps an installed plugin on its version until you update it, even after the marketplace has a newer release. `/history status` shows the installed version. To update:

```bash
claude plugin marketplace update gearbox
claude plugin update gearbox-history@gearbox
```

Then restart Claude Code. If `/history <command>` answers `unknown command`, your installed version predates that command; update as above.

## Use

Work as usual. History is captured in the background. `/history status`, `/history list`, `/history show <id>`, `/history delete <id>`, `/history disable` and `/history purge --yes` manage it.

### Import past sessions

History normally starts from the sessions you run after enabling it. To backfill the Claude Code sessions already on your machine:

```
/history import --dry-run
/history import
```

The import reads `~/.claude/projects` through the same path as live capture: injected blocks are stripped, secrets are redacted, excluded projects and sessions older than `retentionDays` are skipped, and running it twice adds nothing. Subagent transcripts are not imported.

See [ARCHITECTURE.md](ARCHITECTURE.md) for design, native API limitations and the privacy model. Developer tests: `npm test`, demo: `npm run demo`, marketplace install check: `scripts/install-smoke.sh`.

## Privacy

- No network calls. History is stored only in `~/.gearbox/history/data`.
- Common key, token and private-key shapes are redacted before storage. Pattern-based redaction can miss secrets, so use `excludeProjects` for sensitive work.
