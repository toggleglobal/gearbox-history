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

## Use

Work as usual. History is captured in the background. `/history status`, `/history list`, `/history show <id>`, `/history delete <id>`, `/history disable` and `/history purge --yes` manage it.

See [ARCHITECTURE.md](ARCHITECTURE.md) for design, native API limitations and the privacy model. Developer tests: `npm test`, demo: `npm run demo`, marketplace install check: `scripts/install-smoke.sh`.

## Privacy

- No network calls. History is stored only in `~/.gearbox/history/data`.
- Common key, token and private-key shapes are redacted before storage. Pattern-based redaction can miss secrets, so use `excludeProjects` for sensitive work.
