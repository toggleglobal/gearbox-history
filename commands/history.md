---
description: Show or manage Gearbox conversation history (status, list, enable, disable, delete, purge)
argument-hint: "[status|list|show <id>|enable|disable|delete <id>|prune|purge --yes]"
allowed-tools: Bash(node:*)
---
Run the Gearbox history CLI with the user's arguments and report the result plainly:

!`node "${CLAUDE_PLUGIN_ROOT}/bin/gearbox-history.mjs" $ARGUMENTS`
