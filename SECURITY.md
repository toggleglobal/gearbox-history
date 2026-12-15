# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's **Report a vulnerability** button on the [Security tab](https://github.com/toggleglobal/gearbox-history/security/advisories/new). Do not open a public issue.

We aim to acknowledge reports within 3 working days.

## Scope

This plugin stores Claude Code conversation history on the user's machine. Reports we especially want:

- Credentials or secrets written to the history store despite redaction.
- Reading files outside Claude Code's transcript directory.
- Writing outside the configured storage directory.
- Stored content being replayed into a later session in a way that bypasses the "untrusted tool output" labelling.
- Any network transmission of history.

## Design guarantees

- History is off until the user enables it.
- No network calls are made.
- Files are created with `0600` permissions and directories with `0700`.
- Redaction is pattern-based and can miss secrets with no recognisable shape. Users should exclude sensitive projects with `excludeProjects`.
