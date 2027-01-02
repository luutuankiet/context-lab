#!/usr/bin/env bash
# Regression tests for old-tmp.sh and its two lines in audit.sh. Run by run.sh, or
# alone. Every folder is a throwaway one. A file's ctime cannot be set back, so the
# tests move the clock forward with --now instead.
#
#   ./tests/old-tmp.sh        OLD_TMP=<script> tests another copy of the script

set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
OLD_TMP="${OLD_TMP:-$HERE/../scripts/old-tmp.sh}"
W=$(mktemp -d "${TMPDIR:-/tmp}/old-tmp-test.XXXXXX")
trap 'chmod -R u+rwx "$W"; rm -rf "$W"' EXIT
W=$(cd "$W" && pwd -P)
export HOME="$W" GIT_CONFIG_GLOBAL="$W/.gitconfig" GIT_CONFIG_NOSYSTEM=1
unset XDG_CONFIG_HOME GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
git config --global user.name tester
git config --global user.email tester@example.com

pass=0 fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s\n' "$1"; fail=$((fail + 1)); }

NOW=$(date +%s)
# after <days> [option...] -- the list as it will read that many days from now.
after() { local d="$1"; shift; bash "$OLD_TMP" --repo "$R" --now $((NOW + d * 86400 + 600)) "$@" 2>&1; }
# has / hasnt <label> <output> <text>
has()   { case "$2" in *"$3"*) ok "$1" ;; *) no "$1: no '$3' in: $2" ;; esac; }
hasnt() { case "$2" in *"$3"*) no "$1: found '$3' in: $2" ;; *) ok "$1" ;; esac; }
# line <output> <text> -- the lines holding that text.
line() { printf '%s\n' "$1" | grep -F -- "$2"; }
# repo <dir> -- an empty repository that ignores tmp/.
repo() { mkdir -p "$1/tmp"; git -C "$1" init -q .; printf 'tmp/\n' >"$1/.gitignore"; }
big() { dd if=/dev/zero of="$1" bs=1024 count="$2" 2>/dev/null; }

R="$W/main repo"; D="$R/tmp/20260101"
repo "$R"
mkdir -p "$D/plain notes" "$D/cache/node_modules/x" "$D/large" "$D/contract/deep/er" \
  "$D/claude/deep" "$R/tmp/projects/alpha" "$D/links" "$D/tracked" "$W/outside"
echo a >"$D/plain notes/a b.txt"
echo a >"$D/cache/node_modules/x/i.js"; echo a >"$D/cache/keep.txt"
big "$D/large/dump.bin" 1024; big "$D/large/under.bin" 1023
echo a >"$D/contract/deep/er/AGENTS.md"; echo a >"$D/claude/deep/CLAUDE.md"
echo a >"$R/tmp/projects/alpha/old.txt"
echo a >"$W/outside/secret.txt"; ln -s "$W/outside" "$D/links/out"
echo a >"$D/tracked/t.txt"; git -C "$R" add -f tmp/20260101/tracked/t.txt

# A remote, and clones in each state.
git init -q --bare "$W/remote.git"
git clone -q "$W/remote.git" "$W/seed" 2>/dev/null
echo a >"$W/seed/f"; git -C "$W/seed" add f; git -C "$W/seed" commit -qm one
git -C "$W/seed" push -q origin HEAD 2>/dev/null
C="$D/clones"; mkdir -p "$C"
for name in saved dirty untracked stashed unpushed alone "with space" main; do
  git clone -q "$W/remote.git" "$C/$name" 2>/dev/null
  git -C "$C/$name" checkout -q -B work "$(git -C "$W/seed" rev-parse HEAD)" 2>/dev/null \
    || { git -C "$C/$name" fetch -q origin; git -C "$C/$name" checkout -q -B work FETCH_HEAD; }
done
echo b >>"$C/dirty/f"
echo b >"$C/untracked/new"
echo b >>"$C/stashed/f"; git -C "$C/stashed" stash -q
echo b >>"$C/unpushed/f"; git -C "$C/unpushed" commit -qam two
git -C "$C/alone" remote remove origin
git -C "$C/main" worktree add -q "$D/linked" -b side
mkdir -p "$C/broken/.git"; echo a >"$C/broken/f"

echo "======== old-tmp.sh: age limits"
out=$(after 13);  [ -z "$out" ] && ok "nothing old: no output" || no "13 days printed: $out"
out=$(after 15 --max 0)
has   "a cache is old after 14 days"           "$out" "tmp/20260101/cache/node_modules  (rebuildable"
has   "a file of 1 MB is old after 14 days"    "$out" "tmp/20260101/large/dump.bin  (large file"
hasnt "a file just under 1 MB is not"          "$out" "under.bin"
hasnt "ordinary notes are not"                 "$out" "plain notes"
hasnt "ordinary notes are not old at 59 days"  "$(after 59 --max 0)" "plain notes"
old=$(after 61 --max 0)
has   "they are after 60, name with spaces whole" "$old" "tmp/20260101/plain notes  (whole topic, 1 file)"
touch -t "$(date -d "@$((NOW + 50 * 86400))" +%Y%m%d%H%M 2>/dev/null || date -r $((NOW + 50 * 86400)) +%Y%m%d%H%M)" "$D/cache/keep.txt"
hasnt "one newer file keeps the whole topic" "$(after 61 --max 0)" "20260101/cache"

echo "======== old-tmp.sh: protections"
hasnt "a topic with a deep AGENTS.md is not offered" "$old" "20260101/contract"
hasnt "nor one with a deep CLAUDE.md"                "$old" "20260101/claude"
has   "but they are counted as kept"                 "$old" "kept:    2 old topics"
hasnt "tmp/projects/ is never listed"                "$old" "tmp/projects"
hasnt "a symlink is not followed"                    "$old" "secret"
has   "and the link counts as one file"              "$old" "tmp/20260101/links  (whole topic, 1 file)"
hasnt "a tracked file is not offered"                "$old" "20260101/tracked"

echo "======== old-tmp.sh: clones and worktrees"
hasnt "a clone is never an ordinary item" "$(line "$old" "whole topic")" "clones"
has "saved"       "$(line "$out" "clones/saved ")"     "SAVED: nothing unsaved"
has "name with a space" "$(line "$out" "clones/with space ")" "SAVED: nothing unsaved"
has "uncommitted" "$(line "$out" "clones/dirty ")"     "UNSAVED: 1 uncommitted"
has "untracked"   "$(line "$out" "clones/untracked ")" "UNSAVED: 1 untracked"
has "stashed"     "$(line "$out" "clones/stashed ")"   "UNSAVED: 1 stashed"
has "unpushed"    "$(line "$out" "clones/unpushed ")"  "UNSAVED: 1 commit on no remote"
has "no remote"   "$(line "$out" "clones/alone ")"     "UNSAVED: no remote at all"
has "broken: not called clean" "$(line "$out" "clones/broken ")" "UNKNOWN: git state could not be determined"
has "a linked worktree is named as one" "$(line "$out" "20260101/linked ")" "(worktree)"
has "and its main clone says so" "$(line "$out" "clones/main ")" "other worktrees depend on it"

moved=$(date -d "@$((NOW + 10 * 86400))" +%Y%m%d%H%M 2>/dev/null || date -r $((NOW + 10 * 86400)) +%Y%m%d%H%M)
touch -t "$moved" "$C/main/.git/worktrees/linked/HEAD"
hasnt "a worktree whose branch moved 5 days ago is in use" "$(after 15 --max 0)" "20260101/linked "
touch "$C/main/.git/worktrees/linked/HEAD"

echo "======== old-tmp.sh: totals, cap, and no changes"
has "the cap counts the rest" "$(after 15 --max 2)" "  and 8 more, "
[ "$(after 15 --summary | wc -l | tr -d ' ')" = 2 ] && ok "the summary is two lines" || no "summary: $(after 15 --summary)"
state() { (cd "$W" && find . -exec ls -dln {} + && find . -type f -exec cksum {} +) | LC_ALL=C sort | cksum; }
touch "$D/cache/keep.txt"   # its date was in the future
before=$(state); : >"$W/../old-tmp-stamp.$$"; after 90 --max 0 >/dev/null
newer=$(find "$W" -newer "$W/../old-tmp-stamp.$$"); rm -f "$W/../old-tmp-stamp.$$"
[ "$before" = "$(state)" ] && [ -z "$newer" ] && ok "the script changes nothing" || no "changed: $newer"

echo "======== old-tmp.sh: what cannot be checked is not called clean"
mkdir "$W/bin"; printf '#!/bin/sh\nexit 2\n' >"$W/bin/awk"; chmod +x "$W/bin/awk"
has "a failed scan is said in the list"    "$(PATH="$W/bin:$PATH" after 15)" "the scan failed"
has "and in the summary"                   "$(PATH="$W/bin:$PATH" after 15 --summary)" "could not be checked"
if [ "$(id -u)" != 0 ]; then
  mkdir -p "$D/locked/in"; echo a >"$D/locked/f"; chmod 000 "$D/locked/in"
  out=$(after 61 --max 0); chmod 755 "$D/locked/in"
  has   "an unreadable folder is reported" "$out" "tmp/20260101/locked/in: could not be read"
  hasnt "and not offered" "$(line "$out" "whole topic")" "locked"
else echo "SKIP  unreadable folder: root reads everything"; fi
R="$W/open"; mkdir -p "$R/tmp/x"; git -C "$R" init -q .; echo a >"$R/tmp/x/f"
has "a tmp/ git does not ignore is not scanned" "$(after 90)" "git does not ignore tmp/"
[ -z "$(after 90 --summary)" ] && ok "and the summary stays silent" || no "summary spoke on an unignored tmp/"

echo "======== audit.sh shows it only when something is old"
AUDIT="$HERE/../scripts/audit.sh"; R="$W/fresh"; repo "$R"; echo a >"$R/tmp/f"
hasnt "nothing old, no line" "$("$AUDIT" --repo "$R" 2>&1)" "old tmp/ content"
has "a failing check is said" "$(PATH="$W/bin:$PATH" bash "$OLD_TMP" --repo "$R" --summary)" "could not be checked"
# A script beside a copy of audit.sh, with its clock moved.
cp -R "$HERE/../scripts" "$W/scripts"
sed "s/^REPO=\"\" MAX=20 .*/REPO=\"\" MAX=20 SUMMARY=no NOW=$((NOW + 90 * 86400))/" "$OLD_TMP" >"$W/scripts/old-tmp.sh"
has "something old, the line and the route" "$("$W/scripts/audit.sh" --repo "$R" 2>&1)" "suggest a cleanup: references/route-cleanup.md"

echo
echo "======== old-tmp.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
