#!/usr/bin/env bash
# Plays a pair-programming session against a scratch repo: the hook in
# claude/hooks/pair-programming.mjs, fed the JSON Claude Code would send.
set -euo pipefail
cd "$(dirname "$0")"
exec node --test pair-programming.test.mjs
