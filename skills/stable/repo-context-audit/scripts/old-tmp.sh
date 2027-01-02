#!/usr/bin/env bash
#
# old-tmp.sh -- list old content in the gitignored tmp/ of a repo and its home.
#
#   old-tmp.sh [--repo DIR] [--max N] [--summary]
#
#   --max N     lines per list, default 20; 0 prints everything
#   --summary   the two lines audit.sh shows; clones are counted, not inspected
#
# It only reads, and it has no delete mode. Prints nothing when nothing is old
# and everything could be read. What to do with the list: references/route-cleanup.md.
#
# A topic is tmp/YYYYMMDD/<topic>; anything else directly under tmp/ is one topic
# too. Age counts from the last change anywhere in the topic:
#
#   14 days  rebuildable folders (caches, virtual envs), files of 1 MB or more,
#            and git clones and worktrees, which are listed on their own
#   60 days  everything else
#
# Never listed as old: a topic holding an AGENTS.md or CLAUDE.md at any depth,
# files git tracks, and all of tmp/projects/.
#
# Written for bash 3.2 and for GNU, BSD and busybox tools. `--now EPOCH` sets the
# clock for the tests: a file's ctime cannot be set back.

set -euo pipefail
export LC_ALL=C

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=find-home.sh
. "$HERE/find-home.sh"

DAY=86400
REPO="" MAX=20 SUMMARY=no NOW="$(date +%s)"

while [ $# -gt 0 ]; do
  case "$1" in
    --repo|--max|--now) [ $# -ge 2 ] || { echo "$1 needs a value" >&2; exit 2; } ;;
  esac
  case "$1" in
    --repo)    REPO="$2"; shift 2 ;;
    --max)     MAX="$2"; shift 2 ;;
    --now)     NOW="$2"; shift 2 ;;
    --summary) SUMMARY=yes; shift ;;
    -h|--help) sed -n '2,24p' "$0"; exit 0 ;;
    *)         echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$MAX$NOW" in *[!0-9]*) echo "--max and --now take a whole number" >&2; exit 2 ;; esac

# A GIT_DIR left in the environment would answer for another repo.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_NAMESPACE
# Git may not refresh an index, fetch a missing object or ask for a password.
export GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0

[ -n "$REPO" ] || REPO="."
REPO="$(cd -P -- "$REPO" && pwd -P)"
REPO="$(git -C "$REPO" rev-parse --show-toplevel 2>/dev/null || printf '%s' "$REPO")"
HOME_DIR="$(find_home "$REPO")" || HOME_DIR="$REPO"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/old-tmp.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# One line per entry: modified, changed, born, links, size, device, mode, path.
if stat -c %Y / >/dev/null 2>&1; then STAT="-c" FORMAT='@@ %Y %Z %W %h %s %d %A %n'
else                                  STAT="-f" FORMAT='@@ %m %c %B %l %z %d %Sp %N'; fi

PROJECTS='tmp/[Pp][Rr][Oo][Jj][Ee][Cc][Tt][Ss]'

# human <bytes>
human() {
  local n="$1" unit=1 name=B
  if   [ "$n" -ge 1073741824 ]; then unit=1073741824 name=GB
  elif [ "$n" -ge 1048576 ];    then unit=1048576 name=MB
  elif [ "$n" -ge 1024 ];       then unit=1024 name=KB; fi
  if [ "$unit" = 1 ]; then printf '%s B' "$n"
  else printf '%s.%s %s' $((n / unit)) $((n % unit * 10 / unit)) "$name"; fi
}

plural() { [ "$1" -eq 1 ] || printf 's'; }

# ---------------------------------------------------------- one tmp/ folder ---

# may_scan <root> -- succeeds when tmp/ may be looked at; else sets WHY. SILENT is
# yes when the reason says nothing about old content.
may_scan() {
  local root="$1" d code=0
  WHY="" SILENT=yes
  [ -L "$root/tmp" ] && { WHY="tmp/ is a symlink; not followed"; return 1; }
  [ -d "$root/tmp" ] || return 1
  d="$root"
  while d="${d%/*}"; [ -n "$d" ]; do
    if [ "${d##*/}" = tmp ] && git -C "${d%/*}/" check-ignore --no-index -q -- tmp/ 2>/dev/null; then
      WHY="this folder is itself inside $d, and is listed from there"; return 1
    fi
  done
  # --no-index: otherwise one tracked file makes git call tmp/ not ignored.
  git -C "$root" check-ignore --no-index -q -- tmp/ 2>/dev/null || code=$?
  [ "$code" = 1 ] && { WHY="git does not ignore tmp/, so it is not working notes"; return 1; }
  # Without a repository nothing is gitignored, which is an answer, not a failure.
  d="$root"
  while [ -n "$d" ] && [ ! -e "$d/.git" ]; do d="${d%/*}"; done
  [ -n "$d" ] || { WHY="not in a git repository, so tmp/ is not gitignored"; return 1; }
  SILENT=no
  [ "$code" = 0 ] || { WHY="git could not say whether tmp/ is ignored"; return 1; }
  if [ ! -r "$root/tmp" ] || [ ! -x "$root/tmp" ]; then WHY="tmp/ could not be read"; return 1; fi
  git -C "$root" ls-files -z -- ':(icase)tmp' 2>/dev/null | tr '\0' '\n' >"$WORK/tracked" \
    || { WHY="git could not list the tracked files"; return 1; }
}

# entries -- every entry of ./tmp, then the folders that could not be read. find
# follows no symlink and stays on one disk.
entries() {
  local code=0
  find tmp -xdev -path "$PROJECTS" -prune -o -exec stat "$STAT" "$FORMAT" {} + 2>"$WORK/errors" || code=$?
  [ "$code" != 0 ] || [ -s "$WORK/errors" ] || return 0
  # The messages quote names in ways that differ by system, so ask again.
  # shellcheck disable=SC2016
  find tmp -xdev -path "$PROJECTS" -prune -o -type d -exec sh -c '
    for d; do { [ -r "$d" ] && [ -x "$d" ]; } || printf "@! %s\n" "$d"; done' sh {} + 2>/dev/null >"$WORK/unread" || :
  if [ -s "$WORK/unread" ]; then cat "$WORK/unread"; else printf '@?\n'; fi
}

# classify -- turns the entries into tab-separated records:
#   OLD    bytes age files path what      CLONE  bytes age nested holds partial path
#   KEPT   bytes age path why             UNREAD path why
classify() {
  awk -v now="$NOW" -v day="$DAY" -v tracked_list="$WORK/tracked" '
    BEGIN {
      OFS = "\t"; BIG = 1048576
      n = split("node_modules bower_components __pycache__ .venv venv .tox .nox .eggs .cache " \
        ".pytest_cache .mypy_cache .ruff_cache .uv-cache .npm .pnpm-store .parcel-cache .turbo " \
        ".next .gradle .terraform dbt_packages", w, " ")
      for (i = 1; i <= n; i++) rebuildable[w[i]] = 1
      while ((getline line < tracked_list) > 0) if (line != "") { tracked[tolower(line)] = 1; any_tracked = 1 }
    }

    function up(p)   { return match(p, /\/[^\/]*$/) ? substr(p, 1, RSTART - 1) : "" }
    function base(p) { return match(p, /[^\/]*$/) ? substr(p, RSTART) : p }
    function dated(p) { return p ~ /^tmp\/[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]$/ }
    function show(p) { gsub(/[\001-\037\177]/, "?", p); return p }
    function age(t)  { return int((now - t) / day) }

    # The topic a path is in; "" for tmp itself and for a dated folder.
    function topic_of(p, is_dir,   part, n) {
      n = split(p, part, "/")
      if (n == 1) return ""
      if (dated("tmp/" part[2])) {
        if (n > 2) return "tmp/" part[2] "/" part[3]
        return is_dir ? "" : p
      }
      return "tmp/" part[2]
    }

    # The topmost rebuildable folder at or above d, inside its topic; or "".
    function cache_of(d,   c) {
      if (d in cache_memo) return cache_memo[d]
      c = (d in topic_last) ? "" : cache_of(up(d))
      if (c == "" && !(d in lone) && ((base(d) in rebuildable) || (d in cache_mark))) c = d
      return cache_memo[d] = c
    }

    # The nearest clone at or above d; or "".
    function clone_of(d) {
      if (d == "") return ""
      if (d in clone_memo) return clone_memo[d]
      return clone_memo[d] = (d in clone) ? d : clone_of(up(d))
    }

    function mark_above(p, seen) { for (; p != ""; p = up(p)) seen[p]++ }

    function offer(p, t, what,   extra) {
      if (clones_in[p]) extra = clones_in[p] " clone" (clones_in[p] > 1 ? "s" : "")
      if (tracked_in[p]) extra = extra (extra ? " and " : "") tracked_in[p] " tracked file" (tracked_in[p] > 1 ? "s" : "")
      if (extra) what = what "; NOT the " extra " inside it"
      printf "OLD\t%.0f\t%d\t%d\t%s\t%s\n", sum[p], age(topic_last[t]), files[p], show(p), what
    }

    $1 == "@!" { p = substr($0, 4); unread[p] = "could not be read"; next }
    $1 == "@?" { print "UNREAD", "tmp", "some entries could not be read or changed during the scan"; next }

    # The rest of a name that holds a line break.
    $1 != "@@" { if (topic != "") { broken_name[topic] = 1; mark_above(path, part_unread) }; next }

    {
      path = substr($0, length($1 $2 $3 $4 $5 $6 $7 $8) + 9)
      is_dir = substr($8, 1, 1) == "d"
      # Most lines share the folder of the line before, and splitting is slow.
      name = substr(path, skip + 1)
      if (!skip || substr(path, 1, skip) != parent "/" || index(name, "/")) {
        parent = up(path); skip = length(parent) + 1; name = substr(path, skip + 1)
        if (parent == "") { skip = 0; name = path }
        parent_topic = topic_of(parent, 1)
      }
      low = tolower(name)
      topic = parent_topic != "" ? parent_topic : topic_of(path, is_dir)

      # Extracting or moving a file in keeps its old date; ctime shows when it
      # arrived. A folder or a hard link also gets a new ctime for other reasons.
      changed = $2 + 0
      if ($4 + 0 > changed) changed = $4 + 0
      if (!is_dir && $5 + 0 <= 1 && $3 + 0 > changed) changed = $3 + 0

      if (path == "tmp") disk = $7
      else if ($7 != disk) unread[path] = "is another disk or mount"

      if (low == "agents.md" || low == "claude.md") contract[topic == path ? parent : topic] = 1
      else if (low == ".git") { if (path !~ /\/\.git\//) clone[parent] = 1 }
      else if (name == "pyvenv.cfg" || name == "CACHEDIR.TAG") cache_mark[parent] = 1
      else if (name == "HEAD" || name == "objects" || name == "refs") {
        if (++bare[parent] == 3 && (parent "/") !~ /\/\.[Gg][Ii][Tt]\//) clone[parent] = 1
      }

      if (topic != "" && changed > topic_last[topic]) topic_last[topic] = changed
      # A file that is a topic of its own stands in for its folder.
      dir = is_dir ? path : parent
      if (!is_dir && topic == path) { dir = path; lone[path] = 1 }
      if (changed > dir_last[dir]) dir_last[dir] = changed
      if (is_dir) next

      dir_bytes[dir] += $6; dir_files[dir]++
      if (any_tracked && (tolower(path) in tracked)) { mark_above(path, tracked_in); next }
      if ($8 !~ /^[-l]/) next   # a socket or a pipe: something may be using it
      if ($6 >= BIG) { big[path] = $6; big_dir[path] = dir }
      else { small[dir] += $6; small_files[dir]++ }
    }

    END {
      for (c in clone) mark_above(c, clones_in)
      for (p in unread) {
        print "UNREAD", show(p), unread[p]
        mark_above(p, part_unread)
      }
      for (t in broken_name) print "UNREAD", show(t), "a file name inside holds a line break"

      # Totals of each clone, the clones inside it included.
      for (d in dir_last)
        for (c = clone_of(d); c != ""; c = clone_of(up(c))) {
          clone_bytes[c] += dir_bytes[d]
          if (dir_last[d] > clone_last[c]) clone_last[c] = dir_last[d]
        }
      for (c in clone)
        if (now - clone_last[c] >= 14 * day)
          printf "CLONE\t%.0f\t%d\t%d\t%d\t%d\t%s\n", clone_bytes[c], age(clone_last[c]), (clone_of(up(c)) != ""), clones_in[c] - 1, (part_unread[c] > 0), show(c)

      # Everything outside clones, by topic and by cache folder.
      for (d in dir_last) {
        t = topic_of(d, !(d in lone)); if (t == "" || clone_of(d) != "") continue
        sum[t] += small[d]; files[t] += small_files[d]
        k = cache_of(d)
        if (k != "") { if (k != t) { sum[k] += small[d]; files[k] += small_files[d] }; cache_topic[k] = t }
      }
      for (p in big) {
        d = big_dir[p]; t = topic_of(d, !(d in lone)); if (clone_of(d) != "") continue
        sum[t] += big[p]; files[t]++
        k = cache_of(d)
        if (k != "") { if (k != t) { sum[k] += big[p]; files[k]++ } }
        else if (p != t) { sum[p] = big[p]; files[p] = 1; single[p] = t }
        else single[p] = t
      }

      for (t in topic_last) {
        old = now - topic_last[t]
        if (old < 14 * day || !files[t]) continue
        if (contract["tmp"] || contract[up(t)] || contract[t]) { printf "KEPT\t%.0f\t%d\t%s\tholds agent docs\n", sum[t], age(topic_last[t]), show(t); continue }
        if (part_unread[t] || (up(t) in unread)) continue
        ready[t] = 1
        if (old >= 60 * day) { whole[t] = 1; offer(t, t, t in lone ? "file" : "whole topic") }
      }
      for (k in cache_topic) { t = cache_topic[k]; if (ready[t] && !whole[t] && files[k]) offer(k, t, "rebuildable") }
      for (p in single) { t = single[p]; if (ready[t] && !whole[t]) offer(p, t, "large file") }
    }'
}

# ------------------------------------------------------------- git, per clone ---

g() { git -c core.fsmonitor=false -C "$CLONE" "$@" 2>>"$WORK/git-errors"; }
add() { STATE="${STATE:+$STATE, }$1"; }

# main_git <folder> -- the git folder a .git file points to.
main_git() {
  local to
  to="$(sed -n 's/^gitdir: //p' "$1/.git" 2>/dev/null)"
  case "$to" in "") return 1 ;; /*) ;; *) to="$1/$to" ;; esac
  printf '%s' "$to"
}

# kind_of <folder> -- sets KIND and GITDIR.
kind_of() {
  KIND=clone GITDIR=""
  if [ -f "$1/.git" ]; then
    GITDIR="$(main_git "$1")" || { KIND="broken clone"; return 0; }
    if [ ! -d "$GITDIR" ]; then KIND="clone or worktree whose git folder is gone"
    elif [ -f "$GITDIR/commondir" ]; then KIND=worktree
    else KIND="submodule or separate git folder"; fi
  elif [ ! -e "$1/.git" ]; then KIND="bare clone"; fi
}

# A commit in a worktree changes its git folder, which is not under the worktree.
worktree_in_use() {
  local f when
  [ "$KIND" = worktree ] || return 1
  for f in "$GITDIR/HEAD" "$GITDIR/logs/HEAD"; do
    when="$(stat "$STAT" "$(printf '%s' "$FORMAT" | cut -d ' ' -f 2)" "$f" 2>/dev/null)" || continue
    [ $((NOW - when)) -lt $((14 * DAY)) ] && return 0
  done
  return 1
}

# inspect -- sets STATE to what would be lost, and VERDICT to unsaved, unknown or saved.
inspect() {
  local status="" n prefix tips remotes
  STATE="" VERDICT=saved
  : >"$WORK/git-errors"
  # A non-empty prefix means git skipped a broken clone and answered for a repo above.
  if ! prefix="$(g rev-parse --show-prefix)" || [ -n "$prefix" ]; then
    STATE="git state could not be determined" VERDICT=unknown; return 0
  fi

  if [ "$KIND" != "bare clone" ]; then
    if status="$(g status --porcelain --untracked-files=normal --ignore-submodules=none --ignored)"; then
      n="$(printf '%s\n' "$status" | grep -vc -e '^??' -e '^!!' -e '^$' || :)"
      [ "$n" = 0 ] || { add "$n uncommitted"; VERDICT=unsaved; }
      n="$(printf '%s\n' "$status" | grep -c '^??' || :)"
      [ "$n" = 0 ] || { add "$n untracked"; VERDICT=unsaved; }
    else
      add "changes could not be determined"; VERDICT=unknown
    fi
  fi

  # Stashes and branches stay in the main repo when a worktree goes.
  tips="HEAD --branches"
  [ "$KIND" = worktree ] && tips=HEAD
  if [ "$KIND" != worktree ] && g show-ref --verify -q refs/stash; then
    n="$(g rev-list -g --count refs/stash)" || n="an unknown number of"
    add "$n stashed"; VERDICT=unsaved
  fi

  if ! g rev-parse -q --verify HEAD >/dev/null; then
    add "nothing checked out"
    tips=--branches
  fi
  remotes="$(g remote)" || remotes=""
  if [ -z "$remotes" ]; then
    add "no remote at all"; VERDICT=unsaved
  elif [ -z "$(g for-each-ref --count=1 refs/remotes)" ]; then
    add "cannot tell which commits are on the remote"
    [ "$VERDICT" = unsaved ] || VERDICT=unknown
  else
    # shellcheck disable=SC2086
    if n="$(g rev-list --count $tips --not --remotes)"; then
      [ "$n" = 0 ] || { add "$n commit$(plural "$n") on no remote"; VERDICT=unsaved; }
    else
      add "commits could not be compared with the remote"
      [ "$VERDICT" = unsaved ] || VERDICT=unknown
    fi
  fi

  # Git exits 0 after skipping a folder it could not open.
  if [ -s "$WORK/git-errors" ]; then
    add "git warned: $(head -n 1 "$WORK/git-errors" | cut -c 1-90)"
    [ "$VERDICT" = unsaved ] || VERDICT=unknown
  fi
  [ -n "$STATE" ] || STATE="nothing unsaved"

  # Not unsaved work, but it goes too, and git worktree remove does not warn.
  n="$(printf '%s\n' "$status" | grep -c '^!!' || :)"
  [ "$n" = 0 ] || add "$n ignored by git"
  if [ "$KIND" = clone ] && [ -n "$(ls "$CLONE/.git/worktrees" 2>/dev/null)" ]; then
    add "other worktrees depend on it"
  fi
}

# ------------------------------------------------------------------- report ---

# capped <file> -- its lines up to the cap.
capped() { if [ "$MAX" = 0 ]; then cat "$1"; else head -n "$MAX" "$1"; fi; }

# rest <count> <bytes past the cap> <extra>
rest() {
  [ "$MAX" = 0 ] || [ "$1" -le "$MAX" ] || \
    printf '  and %s more, %s%s; --max 0 lists all\n' $(($1 - MAX)) "$(human "$2")" "$3"
}

ALL_OLD=0 ALL_OLD_BYTES=0 ALL_CLONES=0 ALL_CLONE_BYTES=0 ALL_UNREAD=0

scan() {
  local root="$1" tag bytes age a b c path
  local old=0 old_bytes=0 old_rest=0 clones=0 clone_bytes=0 clone_rest=0 kept=0 kept_bytes=0 unread=0
  local unsaved=0 unknown=0 unsaved_rest=0
  # Tested here and not left to set -e, which is off when the caller uses ||.
  if may_scan "$root"; then
    SILENT=no
    cd -- "$root" && entries | classify | sort -t "$(printf '\t')" -k1,1 -k2,2nr -k5,5 >"$WORK/records" \
      || WHY="the scan failed, so old content here is unknown"
  fi
  if [ -n "$WHY" ] || [ ! -d "$root/tmp" ]; then
    [ -n "$WHY" ] || return 0
    [ "$SILENT" = yes ] || ALL_UNREAD=$((ALL_UNREAD + 1))
    [ "$SUMMARY" = yes ] || printf '\n==> old tmp/ content  %s\nnot scanned: %s\n' "$root" "$WHY"
    return 0
  fi

  : >"$WORK/old"; : >"$WORK/clones"; : >"$WORK/unread-list"
  while IFS="$(printf '\t')" read -r tag bytes age a b c path; do
    case "$tag" in
      OLD)   # a=files b=path c=what
        old=$((old + 1)); old_bytes=$((old_bytes + bytes))
        [ "$old" -le "$MAX" ] || old_rest=$((old_rest + bytes))
        printf '  %9s  %4sd  %s  (%s, %s file%s)\n' "$(human "$bytes")" "$age" "$b" "$c" "$a" "$(plural "$a")" >>"$WORK/old" ;;
      KEPT)  kept=$((kept + 1)); kept_bytes=$((kept_bytes + bytes)) ;;
      UNREAD) # bytes=path age=why
        unread=$((unread + 1))
        printf '  %s: %s\n' "$bytes" "$age" >>"$WORK/unread-list" ;;
      CLONE) # a=nested b=clones inside c=partly unread
        CLONE="$root/$path"
        kind_of "$CLONE"
        worktree_in_use && continue
        clones=$((clones + 1))
        [ "$a" = 1 ] || clone_bytes=$((clone_bytes + bytes))
        [ "$SUMMARY" = yes ] && continue
        inspect
        [ "$b" = 0 ] || add "holds $b more clone$(plural "$b"), listed on their own"
        if [ "$c" = 1 ]; then
          add "part of it could not be read"
          [ "$VERDICT" = unsaved ] || VERDICT=unknown
        fi
        case "$VERDICT" in unsaved) unsaved=$((unsaved + 1)) ;; unknown) unknown=$((unknown + 1)) ;; esac
        if [ "$clones" -gt "$MAX" ]; then
          [ "$a" = 1 ] || clone_rest=$((clone_rest + bytes))
          [ "$VERDICT" = saved ] || unsaved_rest=$((unsaved_rest + 1))
        fi
        printf '  %9s  %4sd  %s  (%s)  %s: %s\n' "$(human "$bytes")" "$age" "$path" "$KIND" \
          "$(printf '%s' "$VERDICT" | tr '[:lower:]' '[:upper:]')" "$STATE" >>"$WORK/clones" ;;
    esac
  done <"$WORK/records"

  ALL_OLD=$((ALL_OLD + old)) ALL_OLD_BYTES=$((ALL_OLD_BYTES + old_bytes))
  ALL_CLONES=$((ALL_CLONES + clones)) ALL_CLONE_BYTES=$((ALL_CLONE_BYTES + clone_bytes))
  ALL_UNREAD=$((ALL_UNREAD + unread))
  [ "$SUMMARY" = no ] && [ $((old + clones + unread)) -gt 0 ] || return 0

  printf '\n==> old tmp/ content  %s\n' "$root"
  printf 'old:     %s item%s, %s\n' "$old" "$(plural "$old")" "$(human "$old_bytes")"
  printf 'clones:  %s idle for 14 days or more, %s: %s with unsaved work, %s not determined\n' \
    "$clones" "$(human "$clone_bytes")" "$unsaved" "$unknown"
  [ "$kept" = 0 ] || printf 'kept:    %s old topic%s with agent docs inside, %s, not offered\n' "$kept" "$(plural "$kept")" "$(human "$kept_bytes")"
  [ "$unread" = 0 ] || printf 'unread:  %s place%s, so the lists may be incomplete\n' "$unread" "$(plural "$unread")"
  if [ "$old" -gt 0 ]; then
    printf '\nold, largest first (size, days since the topic last changed):\n'
    capped "$WORK/old"; rest "$old" "$old_rest" ""
  fi
  if [ "$clones" -gt 0 ]; then
    printf '\nclones and worktrees, largest first; never delete one without asking about it by name:\n'
    capped "$WORK/clones"; rest "$clones" "$clone_rest" ", $unsaved_rest of them unsaved or not determined"
  fi
  if [ "$unread" -gt 0 ]; then
    printf '\ncould not be checked, so not offered:\n'
    capped "$WORK/unread-list"; rest "$unread" 0 ""
  fi
}

scan "$REPO"
[ "$HOME_DIR" = "$REPO" ] || scan "$HOME_DIR"

if [ "$SUMMARY" = yes ] && [ $((ALL_OLD + ALL_CLONES + ALL_UNREAD)) -gt 0 ]; then
  printf 'old tmp/ content: %s item%s (%s), %s idle clone%s or worktree%s (%s)' \
    "$ALL_OLD" "$(plural "$ALL_OLD")" "$(human "$ALL_OLD_BYTES")" \
    "$ALL_CLONES" "$(plural "$ALL_CLONES")" "$(plural "$ALL_CLONES")" "$(human "$ALL_CLONE_BYTES")"
  [ "$ALL_UNREAD" = 0 ] || printf ', %s place%s could not be checked' "$ALL_UNREAD" "$(plural "$ALL_UNREAD")"
  printf '\n  suggest a cleanup: references/route-cleanup.md, list with scripts/old-tmp.sh --repo "%s"\n' "$REPO"
fi
exit 0
