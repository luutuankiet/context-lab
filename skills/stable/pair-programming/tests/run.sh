#!/usr/bin/env bash
# Plays pair-programming sessions against scratch repos: the hook in
# claude/hooks/pair-programming.mjs, fed the JSON Claude Code would send.
# type-errors.test.mjs also runs the language-server helper against a fake server.
set -euo pipefail
cd "$(dirname "$0")"
exec node --test pair-programming.test.mjs type-errors.test.mjs watch.test.mjs forks.test.mjs
