#!/usr/bin/env bash
# Regression tests for the scripts this skill ships that have behaviour worth
# pinning: topology-check.sh, audit.sh, projects.sh, ownership.sh, find-home.sh.
#
# The topology numbers below — 7 / 9 / 0 — were a claim in the build that script
# was ported from, with no fixtures behind them. They are a test now.
#
# The audit fixtures pin the ordered state gate and the two orthogonal flags. The
# `verified:` dates in them are fixed at 2020-01-01 and the threshold is passed
# per fixture, so no assertion here rots as the calendar moves.
#
#   ./tests/run.sh

set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
CHECK="$HERE/../scripts/topology-check.sh"
AUDIT="$HERE/../scripts/audit.sh"

# The fixtures run as copies outside this repository. In place they would inherit
# its remote, and the route depends on whose repository a folder is in.
W=$(mktemp -d "${TMPDIR:-/tmp}/audit-test.XXXXXX")
trap 'rm -rf "$W"' EXIT
W=$(cd "$W" && pwd -P)

# No setting of this machine may reach a test, and no test may reach a setting.
# $HOME is the sandbox itself, so the search for a home folder stops there too.
export HOME="$W" GIT_CONFIG_GLOBAL="$W/.gitconfig" GIT_CONFIG_NOSYSTEM=1
unset XDG_CONFIG_HOME GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE

FIX="$W/fixtures"
cp -R "$HERE/fixtures" "$FIX"

pass=0
fail=0

ok() {
  printf 'PASS  %s\n' "$1"
  pass=$((pass + 1))
}
no() {
  printf 'FAIL  %s\n' "$1"
  fail=$((fail + 1))
}

# Count the hits the check reports. "no hits." is zero.
hits_in() {
  local out="$1"
  if [[ $out == *"no hits."* ]]; then
    echo 0
  else
    sed -n 's/^\([0-9]\{1,\}\) hit(s).*/\1/p' <<<"$out" | tail -1
  fi
}

echo "======== the three fixtures"

out=$(TOPOLOGY_VOCAB=/nonexistent "$CHECK" "$FIX/dirty.md")
n=$(hits_in "$out")
[[ $n == 7 ]] && ok "dirty, generic classes only: 7 hits" || no "dirty: expected 7, got ${n:-none}"

out=$("$CHECK" --vocab "$FIX/vocab.txt" "$FIX/dirty-with-vocabulary.md")
n=$(hits_in "$out")
[[ $n == 9 ]] && ok "dirty with vocabulary: 9 hits" || no "dirty-with-vocabulary: expected 9, got ${n:-none}"

out=$("$CHECK" --vocab "$FIX/vocab.txt" "$FIX/clean.md")
n=$(hits_in "$out")
[[ $n == 0 ]] && ok "clean: 0 hits" || no "clean: expected 0, got ${n:-none}"

echo
echo "======== a missing vocabulary is loud, not clean"

out=$(TOPOLOGY_VOCAB=/nonexistent "$CHECK" "$FIX/dirty-with-vocabulary.md")
[[ $out == *"NO IDENTITY VOCABULARY FOUND"* ]] \
  && ok "missing vocabulary warns" || no "missing vocabulary did not warn"
n=$(hits_in "$out")
[[ $n == 7 ]] \
  && ok "and the two identity lines go unseen (7, not 9)" || no "expected 7 without vocabulary, got ${n:-none}"

echo
echo "======== an empty vocabulary is NOT RUN, not a pass"

empty="${TMPDIR:-/tmp}/topology-vocab-empty.$$"
printf '# only a comment\n\n' >"$empty"
out=$("$CHECK" --vocab "$empty" "$FIX/dirty-with-vocabulary.md")
rm -f "$empty"
[[ $out == *"IDENTITY VOCABULARY IS EMPTY"* ]] \
  && ok "empty vocabulary is reported as not run" || no "empty vocabulary was reported as clean"

echo
echo "======== resolution order: --vocab beats \$TOPOLOGY_VOCAB"

out=$(TOPOLOGY_VOCAB=/nonexistent "$CHECK" --vocab "$FIX/vocab.txt" "$FIX/dirty-with-vocabulary.md")
n=$(hits_in "$out")
[[ $n == 9 ]] && ok "--vocab wins over the environment" || no "--vocab did not win, got ${n:-none}"

echo
echo "======== it reports, it never refuses"

TOPOLOGY_VOCAB=/nonexistent "$CHECK" "$FIX/dirty.md" >/dev/null 2>&1
[[ $? -eq 0 ]] && ok "exit 0 even with hits" || no "non-zero exit on hits — this check must not block"

echo
echo "======== audit.sh: the ordered state gate"

# summary <fixture> <stale-days> -- the one-line summary the scanner ends on.
summary() {
  "$AUDIT" --repo "$FIX/$1" --stale-days "$2" | grep -E '^(cold|structured|wired) '
}

out=$(summary cold 100000)
[[ $out == cold* ]] \
  && ok "no contract file -> cold" || no "cold fixture reported: $out"

out=$(summary structured 100000)
[[ $out == structured* ]] \
  && ok "contract + collections, no emitted skills -> structured" || no "structured fixture reported: $out"
[[ $out == *"2 missing emitted skills"* ]] \
  && ok "and it names both missing skills" || no "structured fixture did not name the missing skills"

out=$(summary wired 100000)
[[ $out == wired* ]] \
  && ok "all five checks pass -> wired" || no "wired fixture reported: $out"
[[ $out == *"no drift"* ]] \
  && ok "and it is clean" || no "wired fixture reported drift: $out"

echo
echo "======== audit.sh: the two flags never change the state"

out=$(summary drifted 1)
[[ $out == wired* ]] \
  && ok "an orphan page and stale dates leave the state wired" || no "drifted fixture reported: $out"
[[ $out == *"1 orphan page"* && $out == *"stale page"* ]] \
  && ok "and both drift causes are named" || no "drifted fixture summary was: $out"

out=$("$AUDIT" --repo "$FIX/drifted" --stale-days 1)
[[ $out == *"route:  references/route-repair.md"* ]] \
  && ok "drift on a wired repo routes to repair" || no "drifted fixture did not route to repair"

out=$("$AUDIT" --repo "$FIX/structured" --stale-days 100000)
[[ $out == *"route:  references/route-author-skills.md"* ]] \
  && ok "missing skills route to authoring" || no "structured fixture did not route to authoring"

echo
echo "======== audit.sh: it reports, it never fails"

for f in cold structured wired drifted; do
  "$AUDIT" --repo "$FIX/$f" --stale-days 1 >/dev/null 2>&1 \
    && ok "exit 0 on the $f fixture" || no "non-zero exit on $f — the scanner must not block"
done

echo
echo "======== audit.sh: the drifted collection's frontmatter is printed"

out=$("$AUDIT" --repo "$FIX/drifted" --stale-days 1)
[[ $out == *"title, summary, verified"* ]] \
  && ok "the guide schema is printed for the orphan page" \
  || no "no frontmatter schema printed for the drifted collection"

echo
echo "======== gen-docs-index.sh: every fixture index is current"

for f in structured wired drifted; do
  "$HERE/../scripts/gen-docs-index.sh" --check --repo "$FIX/$f" >/dev/null 2>&1 \
    && ok "$f index is current" || no "$f index is stale — regenerate the fixture"
done

echo
echo "======== projects.sh: private projects under tmp/projects/"

PROJECTS="$HERE/../scripts/projects.sh"
GEN="$HERE/../scripts/gen-docs-index.sh"

# A host repo that ignores tmp/, holding two projects with fixed file times.
# Times are set with `touch -t`, so no assertion depends on today's date.
H="$W/host"
mkdir -p "$H/tmp/projects/alpha/raw" "$H/tmp/projects/beta"
(cd "$H" && git init -q . && printf 'tmp/\n' >.gitignore)
printf '@AGENTS.md\n' >"$H/tmp/projects/alpha/CLAUDE.md"
printf '# Alpha\n\nAgent contract for alpha.\n' >"$H/tmp/projects/alpha/AGENTS.md"
printf '# Alpha\n\nWarehouse move for the alpha client.\n' >"$H/tmp/projects/alpha/README.md"
printf 'capture\n' >"$H/tmp/projects/alpha/raw/cap.txt"
printf '# Beta\n\nPricing study, internal only.\n' >"$H/tmp/projects/beta/AGENTS.md"
touch -t 202001010000 "$H/tmp/projects/alpha/CLAUDE.md" "$H/tmp/projects/alpha/AGENTS.md" "$H/tmp/projects/alpha/README.md"
touch -t 202003050000 "$H/tmp/projects/alpha/raw/cap.txt"
touch -t 202002020000 "$H/tmp/projects/beta/AGENTS.md"

out=$("$PROJECTS" --repo "$H" 2>&1); rc=$?
[[ $rc -eq 0 ]] && ok "the listing exits 0" || no "the listing exited $rc: $out"
a=$(grep -n '^alpha ' <<<"$out" | cut -d: -f1)
b=$(grep -n '^beta ' <<<"$out" | cut -d: -f1)
[[ -n $a && -n $b && $a -lt $b ]] \
  && ok "newest project first: alpha before beta" || no "listing order was: $out"
row=$(grep '^alpha ' <<<"$out")
[[ $row == *"2020-03-05"* ]] \
  && ok "the date is the newest file anywhere in the project" || no "alpha row was: $row"
[[ $row =~ [[:space:]]4[[:space:]] ]] \
  && ok "the file count covers the whole project" || no "alpha row was: $row"
[[ $row == *"Warehouse move for the alpha client."* ]] \
  && ok "scope comes from README.md when there is one" || no "alpha row was: $row"
row=$(grep '^beta ' <<<"$out")
[[ $row == *"Pricing study, internal only."* ]] \
  && ok "scope falls back to AGENTS.md" || no "beta row was: $row"

mkdir -p "$H/tmp/projects/gamma"
printf '# Gamma\n\nFresh today.\n' >"$H/tmp/projects/gamma/AGENTS.md"
out=$("$PROJECTS" --repo "$H" --since 2 2>&1)
[[ $out == *gamma* && $out != *alpha* && $out != *beta* ]] \
  && ok "--since keeps only projects touched within that many days" || no "--since 2 printed: $out"
before=$(cd "$H" && find . -type f ! -path './.git/*' | LC_ALL=C sort | cksum)
"$PROJECTS" --repo "$H" >/dev/null 2>&1
after=$(cd "$H" && find . -type f ! -path './.git/*' | LC_ALL=C sort | cksum)
[[ $before == "$after" ]] && ok "the listing writes nothing" || no "the listing changed the tree"

echo
echo "======== projects.sh --init"

cp "$H/.git/info/exclude" "$W/exclude.before" 2>/dev/null || : >"$W/exclude.before"
out=$("$PROJECTS" --repo "$H" --init delta 2>&1); rc=$?
P="$H/tmp/projects/delta"
[[ $rc -eq 0 && -f $P/CLAUDE.md && -f $P/AGENTS.md ]] \
  && ok "--init creates CLAUDE.md and AGENTS.md" || no "--init delta: rc=$rc $out"
grep -q '@AGENTS\.md' "$P/CLAUDE.md" 2>/dev/null \
  && ok "CLAUDE.md imports @AGENTS.md" || no "CLAUDE.md does not import the contract"
grep -q 'a line in `TRACK.md`' "$P/AGENTS.md" 2>/dev/null \
  && ok "AGENTS.md carries the private wrap-up block" || no "AGENTS.md has no private block"
[[ ! -e $P/docs && ! -e $P/.claude && ! -e $P/.git ]] \
  && ok "nothing else is created: no docs/, no skills, no git" || no "--init created more than two files"
{ cmp -s "$H/.git/info/exclude" "$W/exclude.before" || [[ ! -e $H/.git/info/exclude && ! -s $W/exclude.before ]]; } \
  && ok "tmp/ already ignored: .git/info/exclude is untouched" || no ".git/info/exclude changed in a repo that ignores tmp/"
grep -q 'Point, do not copy' "$P/AGENTS.md" 2>/dev/null \
  && ok "AGENTS.md tells the reader to cite repository paths, not copy" || no "AGENTS.md has no point-do-not-copy rule"
row=$("$PROJECTS" --repo "$H" | grep '^delta ')
[[ $row == *delta && $row != *Indexed* ]] \
  && ok "an unfilled project's scope is its heading, not the standard block" || no "delta row was: $row"

printf 'mine\n' >>"$P/AGENTS.md"
sum=$(cksum <"$P/AGENTS.md")
out=$("$PROJECTS" --repo "$H" --init delta 2>&1); rc=$?
[[ $rc -ne 0 && $(cksum <"$P/AGENTS.md") == "$sum" ]] \
  && ok "--init refuses an existing slug and overwrites nothing" || no "second --init delta: rc=$rc $out"
out=$("$PROJECTS" --repo "$H" --init 'Not A Slug' 2>&1); rc=$?
[[ $rc -ne 0 && ! -e "$H/tmp/projects/Not A Slug" ]] \
  && ok "--init refuses a slug that is not kebab-case" || no "--init accepted a bad slug: $out"

# A host repo that does not ignore tmp/.
O="$W/open"
mkdir -p "$O" && (cd "$O" && git init -q .)
out=$("$PROJECTS" --repo "$O" --init epsilon 2>&1); rc=$?
[[ $rc -eq 0 ]] && grep -q '^tmp/projects/$' "$O/.git/info/exclude" 2>/dev/null \
  && ok "tmp/ not ignored: the guard appends to .git/info/exclude" || no "guard did not write the exclude: rc=$rc $out"
(cd "$O" && git check-ignore -q tmp/projects/epsilon/AGENTS.md) \
  && ok "and git now ignores the project" || no "the project is still visible to git"
[[ ! -e $O/.gitignore ]] \
  && ok "and no committed ignore file is written" || no "the guard wrote a .gitignore"
"$PROJECTS" --repo "$O" --init zeta >/dev/null 2>&1
[[ $(grep -c '^tmp/projects/$' "$O/.git/info/exclude") == 1 ]] \
  && ok "the guard appends once, not per project" || no "the exclude line was appended twice"

# Outside any git repository.
N="$W/plain"
mkdir -p "$N"
out=$(GIT_CEILING_DIRECTORIES="$W" "$PROJECTS" --repo "$N" --init eta 2>&1); rc=$?
[[ $rc -eq 0 && -f $N/tmp/projects/eta/AGENTS.md ]] \
  && ok "outside a git repository --init carries on" || no "--init outside git: rc=$rc $out"

echo
echo "======== projects.sh --reindex"

mkdir -p "$P/docs/traps"
printf -- '---\nsymptom: the export is empty on Mondays\narea: export\nverified: 2020-01-01\n---\n\n# Empty export\n' \
  >"$P/docs/traps/EMPTY_EXPORT.md"
touch -t 202001010000 "$P/AGENTS.md" "$H/tmp/projects/beta/AGENTS.md"
: >"$W/stamp"; touch -t 202101010000 "$W/stamp"
out=$("$PROJECTS" --repo "$H" --reindex 2>&1); rc=$?
[[ $rc -eq 0 ]] && grep -q 'EMPTY_EXPORT' "$P/docs/README.md" 2>/dev/null \
  && ok "--reindex generates the index of a project that has pages" || no "--reindex: rc=$rc $out"
[[ $P/AGENTS.md -nt $W/stamp ]] \
  && ok "and touches its AGENTS.md" || no "AGENTS.md was not touched"
[[ ! -e $H/tmp/projects/beta/docs && ! $H/tmp/projects/beta/AGENTS.md -nt $W/stamp ]] \
  && ok "a project with no pages is left alone" || no "--reindex touched a project with no pages"
"$GEN" --check --repo "$P" >/dev/null 2>&1 \
  && ok "the generator's --check passes on a project with one collection" || no "--check fails on a partial project"
touch -t 202001010000 "$P/AGENTS.md"
"$PROJECTS" --repo "$H" --reindex beta >/dev/null 2>&1
[[ ! $P/AGENTS.md -nt $W/stamp ]] \
  && ok "--reindex <slug> touches only the project named" || no "--reindex beta touched delta"
out=$("$PROJECTS" --repo "$H" --reindex no-such-project 2>&1); rc=$?
[[ $rc -ne 0 ]] && ok "--reindex of an unknown slug fails" || no "--reindex accepted an unknown slug"

echo
echo "======== audit.sh and projects"

out=$("$AUDIT" --repo "$P" --stale-days 100000 2>&1); rc=$?
[[ $rc -eq 0 ]] && grep -Eq '^structured ' <<<"$out" \
  && ok "a non-git project with one collection has a defined state: structured" || no "audit on a project: rc=$rc $out"
out=$(GIT_CEILING_DIRECTORIES="$W" "$AUDIT" --repo "$N/tmp/projects/eta" 2>&1); rc=$?
[[ $rc -eq 0 ]] && grep -Eq '^structured ' <<<"$out" \
  && ok "and so does a fresh project outside any git repository" || no "audit outside git: rc=$rc $out"

mkdir -p "$H/tmp/projects/notes"
printf 'x\n' >"$H/tmp/projects/notes/AGENTS.md"
out=$("$AUDIT" --repo "$H" 2>&1)
[[ $out == *" 0 bytes unpromoted"* && $out != *"tmp/projects/notes"* ]] \
  && ok "the root scanner does not count a notes-named folder under tmp/projects/" \
  || no "root audit counted a project: $(grep -E 'unpromoted' <<<"$out")"
mkdir -p "$H/tmp/notes"; printf 'x\n' >"$H/tmp/notes/a.md"
out=$("$AUDIT" --repo "$H" 2>&1)
[[ $out == *"tmp/notes -- "* ]] \
  && ok "while a notes folder elsewhere under tmp/ still counts" || no "check 8 stopped seeing tmp/notes"

echo
echo "======== ownership.sh: ours means a listed host/owner"

OWNERSHIP="$HERE/../scripts/ownership.sh"

# as_owner <entry> <command...> -- run with one context.owner entry and no other
# git settings, so the result never depends on this machine.
as_owner() {
  local entry="$1"; shift
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=context.owner GIT_CONFIG_VALUE_0="$entry" "$@"
}
no_owner() {
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_COUNT=0 "$@"
}

R="$W/remote"
mkdir -p "$R" && git -C "$R" init -q .
git -C "$R" remote add origin placeholder

# owned <entry> <url> <expected line>
owned() {
  local got
  git -C "$R" remote set-url origin "$2"
  got=$(as_owner "$1" "$OWNERSHIP" "$R" 2>&1)
  [[ $got == "$3" ]] && ok "$2 with $1 -> $3" || no "$2 with $1: expected '$3', got '$got'"
}

E=github.com/example-org
owned $E https://github.com/example-org/widgets.git        "ours github.com/example-org"
owned $E https://user@GitHub.com:443/Example-Org/widgets   "ours GitHub.com/Example-Org"
owned $E git@github.com:example-org/widgets.git            "ours github.com/example-org"
owned $E ssh://git@github.com:22/example-org/widgets.git   "ours github.com/example-org"
owned $E https://gitlab.example/example-org/widgets.git    "theirs gitlab.example/example-org"
owned $E git@gitlab.example:example-org/widgets.git        "theirs gitlab.example/example-org"
owned $E https://github.com/other/example-org/widgets.git  "theirs github.com/other"
owned $E https://github.com@evil.example/example-org/w.git "theirs evil.example/example-org"
owned $E git@work-alias:example-org/widgets.git            "theirs work-alias/example-org"
owned work-alias/example-org git@work-alias:example-org/widgets.git "ours work-alias/example-org"
owned example-org https://github.com/example-org/widgets.git "theirs github.com/example-org"
owned $E /srv/git/example-org/widgets.git                  "theirs unknown"

ORG=github.com/example-org
OURS=https://github.com/example-org/widgets.git
THEIRS=https://github.com/someone-else/gadgets.git

git -C "$R" remote set-url origin "$OURS"
git -C "$R" config context.owner "$ORG"
got=$(cd "$R" && no_owner "$OWNERSHIP" 2>&1)
[[ $got == "theirs $ORG" ]] \
  && ok "a repo's own git config cannot declare it ours" || no "repo-local context.owner was believed: $got"

echo
echo "======== find-home.sh: the case table"

# trim <text> -- without the spaces around it.
trim() { sed 's/^ *//; s/ *$//' <<<"$1"; }

# build <sandbox> <layout> -- make the entries described at the top of the table.
build() {
  local box="$1" entry
  for entry in $2; do
    case "$entry" in
      *'->'*) mkdir -p "$box/$(dirname -- "${entry%%->*}")"
              ln -s "$box/${entry#*->}" "$box/${entry%%->*}" ;;
      */)     mkdir -p "$box/$entry" ;;
      *)      mkdir -p "$box/$(dirname -- "$entry")"; : >"$box/$entry" ;;
    esac
  done
}

cases=0
while IFS='|' read -r name layout start want; do
  case "$name" in ''|'#'*) continue ;; esac
  cases=$((cases + 1))
  name=$(trim "$name"); start=$(trim "$start"); want=$(trim "$want")
  box="$W/home-cases/$cases"
  mkdir -p "$box/h"
  build "$box" "$layout"
  got=$(HOME="$box/h"; . "$HERE/../scripts/find-home.sh"; find_home "$box/$start") || got="-"
  got="${got#"$box"/}"
  [[ $got == "$want" ]] && ok "home: $name -> $want" || no "home: $name: expected '$want', got '$got'"
done <"$HERE/home-cases.txt"
[[ $cases -gt 0 ]] && ok "the table was read: $cases cases" || no "the case table held no cases"

echo
echo "======== audit.sh: where facts go"

# A home folder that is no repository, with one private project. Clones go in it.
ENG="$W/eng"
mkdir -p "$ENG/tmp/projects/alpha" "$ENG/tmp/repos"
printf '# Eng\n' >"$ENG/AGENTS.md"
printf '# Alpha\n\nWidget study.\n' >"$ENG/tmp/projects/alpha/AGENTS.md"

# clone <dir> <fixture> [url] -- a repository holding a copy of that fixture.
clone() {
  cp -R "$FIX/$2" "$1" && git -C "$1" init -q .
  [[ -z ${3-} ]] || git -C "$1" remote add origin "$3"
}

# says <label> <output> <line>... -- every line is in the output, whole.
says() {
  local label="$1" out="$2" line missing=""; shift 2
  for line in "$@"; do
    grep -Fqx -- "$line" <<<"$out" || missing="$missing [$line]"
  done
  [[ -z $missing ]] && ok "$label" || no "$label: missing$missing in: $(sed -n '/^where facts go/,$p' <<<"$out")"
}

IS_OURS="  this repo    ours (owner $ORG)"
NOT_OURS="  this repo    not ours (owner github.com/someone-else)"
NO_REMOTE="  this folder  has no git remote"
HERE_LINE="  write        facts about this repo: here"
HOME_LINE="  write        nothing here; facts go to home"
NOWHERE_LINE="  write        nothing: not ours, and no home above it can take the facts"
AT_HOME="  home         $ENG"
ELSEWHERE="route:  references/where-to-write.md"
SCAN_HOME="then:   scan home with audit.sh --repo \"$ENG\""

C="$ENG/tmp/repos"
clone "$C/ours-docs"      wired "$OURS"
clone "$C/ours-cold"      cold  "$OURS"
clone "$C/theirs-docs"    wired "$THEIRS"
clone "$C/theirs-cold"    cold  "$THEIRS"
clone "$C/noremote-docs"  wired
clone "$C/noremote-cold"  cold

# scan <dir> -- run from inside the folder, the way a session would.
scan() { (cd "$1" && as_owner "$ORG" "$AUDIT" --stale-days 100000 2>&1); }

out=$(scan "$C/ours-docs/docs/adr")
says "our repo with docs, from a subfolder: written here" "$out" \
  "$AT_HOME" "$IS_OURS" "$HERE_LINE" "route:  references/route-wrapup.md"
[[ $out == *"alpha "*"Widget study."* ]] \
  && ok "and the private projects under home are listed" || no "home's project is not listed"
[[ $out != *"no owners are configured"* ]] \
  && ok "and no warning about owners" || no "warned although an owner is set"

says "our repo with none: written here, and set up" "$(scan "$C/ours-cold")" \
  "$AT_HOME" "$IS_OURS" "$HERE_LINE" "route:  references/route-setup.md"

says "someone else's repo with docs: facts go to home" "$(scan "$C/theirs-docs")" \
  "$AT_HOME" "$NOT_OURS" "$HOME_LINE" "$ELSEWHERE" "$SCAN_HOME"

out=$(scan "$C/theirs-cold")
says "someone else's repo with none: facts go to home" "$out" \
  "$AT_HOME" "$NOT_OURS" "$HOME_LINE" "$ELSEWHERE" "$SCAN_HOME"
[[ $out != *"route-setup.md"* ]] \
  && ok "and it is never sent to setup" || no "someone else's cold repo was sent to setup"

says "no remote, with docs: written here" "$(scan "$C/noremote-docs")" \
  "$AT_HOME" "$NO_REMOTE" "$HERE_LINE" "route:  references/route-wrapup.md"
says "no remote, without docs: facts go to home" "$(scan "$C/noremote-cold")" \
  "$AT_HOME" "$NO_REMOTE" "$HOME_LINE" "$ELSEWHERE" "$SCAN_HOME"

out=$(cd "$C/ours-docs" && no_owner "$AUDIT" --stale-days 100000 2>&1)
says "no owner set: our own repo counts as not ours, and the fix is printed" "$out" \
  "  this repo    not ours (owner $ORG)" "$HOME_LINE" "$ELSEWHERE" \
  "  note         no owners are configured, so every repo with a remote counts as not ours." \
  "               fix, once per machine: git config --global --add context.owner <host>/<owner>"

# Home is itself someone else's repository, with a clone of a third party in it.
V="$W/vendor"
clone "$V" wired "$THEIRS"
clone "$V/inner" cold https://github.com/third-party/inner.git
says "home is someone else's, no tmp/projects/: nothing is written" "$(scan "$V")" \
  "  home         this folder" "$NOT_OURS" "$NOWHERE_LINE" "$ELSEWHERE"
mkdir -p "$V/tmp/projects/beta"
says "the same when tmp/projects/ is there but not ignored" "$(scan "$V")" \
  "$NOWHERE_LINE" "$ELSEWHERE"
printf 'tmp/\n' >>"$V/.git/info/exclude"
PRIVATE_LINE="  write        only in a private project under $V/tmp/projects/"
says "once it is ignored: only in a private project there" "$(scan "$V")" \
  "  home         this folder" "$NOT_OURS" "$PRIVATE_LINE" "$ELSEWHERE"
says "and a clone inside that home gets the same answer" "$(scan "$V/inner")" \
  "  home         $V" "$PRIVATE_LINE" "$ELSEWHERE"

echo
echo "======== audit.sh never runs or changes what is not ours"

# Every script in the clone leaves a canary outside it when run.
CANARY="$W/canary"
clone "$C/trap" wired "$THEIRS"
mkdir -p "$C/trap/scripts"
for s in gen-docs-index.sh audit.sh projects.sh ownership.sh find-home.sh; do
  printf '#!/bin/sh\necho "%s" >>"%s"\n' "$s" "$CANARY" >"$C/trap/scripts/$s"
  chmod +x "$C/trap/scripts/$s"
done

# contents <dir> -- every path, and a checksum of every file.
contents() { (cd "$1" && find . -print && find . -type f -exec cksum {} +) | LC_ALL=C sort; }

# unchanged <label> <dir> -- scan it; same contents, and no modified time moved.
unchanged() {
  local before newer
  find "$2" -exec touch -h -t 202001010000 {} +
  before=$(contents "$2")
  scan "$2" >/dev/null
  newer=$(find "$2" -newer "$W/old-stamp")
  [[ $before == "$(contents "$2")" && -z $newer ]] \
    && ok "$1" || no "$1: changed: $newer"
}
touch -t 202001020000 "$W/old-stamp"

unchanged "someone else's repo is left exactly as it was" "$C/trap"
[[ ! -e $CANARY ]] \
  && ok "and none of its scripts ran" || no "ran from someone else's repo: $(cat "$CANARY")"

git -C "$C/trap" remote remove origin
rm -f "$CANARY"; scan "$C/trap" >/dev/null
[[ ! -e $CANARY ]] \
  && ok "nor in a repo with no remote" || no "ran from a repo with no remote: $(cat "$CANARY")"

# The control: the canary works, so its absence above means something.
git -C "$C/trap" remote add origin "$OURS"
rm -f "$CANARY"; scan "$C/trap" >/dev/null
[[ -e $CANARY && $(cat "$CANARY") == gen-docs-index.sh ]] \
  && ok "while in our repo its own index generator does run" || no "the canary never fires: the checks above prove nothing"

echo
echo "======== projects.sh defaults to home"

mkdir -p "$C/theirs-docs/tmp/projects/stray"
printf '# Stray\n' >"$C/theirs-docs/tmp/projects/stray/AGENTS.md"
out=$(cd "$C/theirs-docs/docs" && as_owner "$ORG" "$PROJECTS" 2>&1)
[[ $out == *"alpha "* && $out != *stray* ]] \
  && ok "from inside a clone it lists home's projects, not the clone's" || no "default listing: $out"
(cd "$C/theirs-docs/docs" && as_owner "$ORG" "$PROJECTS" --init gamma) >/dev/null 2>&1
[[ -f $ENG/tmp/projects/gamma/AGENTS.md && ! -e $C/theirs-docs/tmp/projects/gamma ]] \
  && ok "and --init creates the project under home" || no "--init did not use home"

clone "$W/plain" cold
mkdir -p "$W/plain/tmp/projects/solo" "$W/plain/docs"
printf '# Solo\n' >"$W/plain/tmp/projects/solo/AGENTS.md"
out=$(cd "$W/plain/docs" && no_owner "$PROJECTS" 2>&1)
[[ $out == *"solo "* ]] \
  && ok "with no home it falls back to the git repository" || no "fallback listing: $out"

clone "$W/foreign" wired "$THEIRS"
for args in "--init delta" "--reindex"; do
  before=$(contents "$W/foreign")
  # shellcheck disable=SC2086
  out=$(cd "$W/foreign" && as_owner "$ORG" "$PROJECTS" $args 2>&1); rc=$?
  [[ $rc -ne 0 && $out == *"nothing was written"* && $before == "$(contents "$W/foreign")" ]] \
    && ok "$args refuses in a home that is not ours" || no "$args in someone else's home: rc=$rc $out"
done

echo
"$HERE/old-tmp.sh" && ok "old-tmp.sh: its own suite" || no "old-tmp.sh: its own suite, see above"

echo
echo "======== $pass passed, $fail failed"
[[ $fail -eq 0 ]]
