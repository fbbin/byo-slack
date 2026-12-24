#!/bin/sh
# Run by the plugin in an Orca terminal: wake.sh <event id> <attempt>. The plugin generates both
# arguments; the bot name and the message are read from files, never from the command line.
umask 077
cd "$(dirname "$0")/outbox" || exit 1
"${ORCA_CLI_COMMAND:-orca}" orchestration send --to "bot:$(cat "$1.to")" --type handoff --subject "Slack message $1" --body-file "$PWD/$1.md" >"$1.log" 2>&1
echo $? >"$1.$2.tmp" && mv "$1.$2.tmp" "$1.$2.rc"
