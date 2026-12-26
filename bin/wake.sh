#!/bin/sh
# Run by the plugin in an Orca terminal: wake.sh <event id> <attempt>. The plugin generates both
# arguments; the bot name, the subject and the message are read from files, never from the command line.
umask 077
cd "$(dirname "$0")/outbox" || exit 1
# Orca shows the terminal's live title as the sender; without this it is the shell's last command, "exec"
printf '\033]0;Slack\007'
"${ORCA_CLI_COMMAND:-orca}" orchestration send --to "bot:$(cat "$1.to")" --type handoff --subject "$(cat "$1.subject")" --body-file "$PWD/$1.md" >"$1.log" 2>&1
echo $? >"$1.$2.tmp" && mv "$1.$2.tmp" "$1.$2.rc"
