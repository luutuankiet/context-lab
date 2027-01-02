#!/usr/bin/env bash
#
# ownership.sh -- is this repository ours, and where may facts be written?
#
#   ownership.sh [DIR]          one line: ours|theirs|no-remote, then host/owner
#   ownership.sh --where [DIR]  one line: where facts about DIR go, then the path
#
# "Ours" means the remote's host and owner are listed in the git setting
# context.owner, one entry per account, such as github.com/example-org:
#
#   git config --global --add context.owner <host>/<owner>
#
# The owner is the first path segment of the remote address. Host and owner are
# compared without case; a user name and a port are dropped. origin is used, or
# the only remote there is. The host is taken as written, so an ssh alias needs
# an entry of its own. The same account name on another host is not ours.
# Anything not listed, or that cannot be read, is theirs, so an empty list makes
# every repository with a remote theirs. An entry with no host is ignored.
#
# --where answers with one of:
#
#   repo      DIR itself may hold agent docs
#   project   DIR is a private project folder; write in it
#   home      not in DIR; the path is the home folder that takes the facts
#   private   only the existing, ignored tmp/projects/ under the path
#   nowhere   write nothing, and say so
#
# It reads git settings and tests files. It writes nothing and runs nothing that
# belongs to DIR. Sourced by audit.sh and projects.sh. Written for bash 3.2.

set -euo pipefail

# shellcheck source=find-home.sh
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/find-home.sh"

# owner_list -- the configured host/owner entries. Read from / and without an
# inherited GIT_DIR, so that a repository's own .git/config can never declare the
# repository ours.
owner_list() {
  (unset GIT_DIR GIT_COMMON_DIR
   git -C / config --get-all context.owner 2>/dev/null | grep '^[^/][^/]*/.') || true
}

# remote_owner <url> -- host/owner, or nothing for a local path.
remote_owner() {
  local url="$1" host path
  case "$url" in
    file://*)   return 0 ;;
    *://*/*)    path="${url#*://}"; host="${path%%/*}"; path="${path#*/}"
                host="${host##*@}"; host="${host%:*}" ;;
    /*|.*|\~*)  return 0 ;;
    *://*)      return 0 ;;
    *:*)        host="${url%%:*}"; path="${url#*:}"; host="${host##*@}" ;;
    *)          return 0 ;;
  esac
  while [ "${path#/}" != "$path" ]; do path="${path#/}"; done
  # An address with no slash left names a repository and no owner.
  case "$path" in */*) [ -z "$host" ] || printf '%s/%s\n' "$host" "${path%%/*}" ;; esac
}

lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

# ownership <dir> -- "ours <host>/<owner>", "theirs <host>/<owner>" or "no-remote -".
ownership() {
  local dir="$1" remotes name url owner line
  remotes="$(git -C "$dir" remote 2>/dev/null || true)"
  if [ -z "$remotes" ]; then echo "no-remote -"; return 0; fi
  if printf '%s\n' "$remotes" | grep -qx origin; then name=origin
  elif [ "$(printf '%s\n' "$remotes" | grep -c .)" -eq 1 ]; then name="$remotes"
  else echo "theirs unknown"; return 0; fi
  url="$(git -C "$dir" remote get-url "$name" 2>/dev/null || true)"
  owner="$(remote_owner "$url")"
  if [ -z "$owner" ]; then echo "theirs unknown"; return 0; fi
  while IFS= read -r line; do
    if [ -n "$line" ] && [ "$(lower "$line")" = "$(lower "$owner")" ]; then
      echo "ours $owner"; return 0
    fi
  done <<OWNERS
$(owner_list)
OWNERS
  echo "theirs $owner"
}

# private_ready <dir> -- true when tmp/projects/ exists there and git ignores it.
private_ready() {
  [ -d "$1/tmp/projects" ] \
    && git -C "$1" check-ignore -q "$1/tmp/projects/.probe" 2>/dev/null
}

# is_project <dir> -- true for tmp/projects/<slug> that is no repository itself.
is_project() {
  case "${1%/*}" in */tmp/projects) ;; *) return 1 ;; esac
  [ ! -e "$1/.git" ]
}

# in_someone_elses <dir> -- "<kind> <dir>" for a folder whose repo is theirs.
in_someone_elses() {
  if private_ready "$1"; then echo "private $1"; else echo "nowhere -"; fi
}

# where_to_write <dir> -- <dir> must be a real path, as from `pwd -P`.
where_to_write() {
  local dir="$1" own home host
  if is_project "$dir"; then
    host="${dir%/tmp/projects/*}"
    own="$(ownership "$host")"
    if [ "${own%% *}" = theirs ] && ! private_ready "$host"; then echo "nowhere -"
    else echo "project $dir"; fi
    return 0
  fi
  own="$(ownership "$dir")"; own="${own%% *}"
  home="$(find_home "$dir")" || home="$dir"
  case "$own" in
    ours) echo "repo $dir"; return 0 ;;
    no-remote)
      if [ "$home" = "$dir" ] || [ -f "$dir/AGENTS.md" ] || [ -f "$dir/CLAUDE.md" ]; then
        echo "repo $dir"; return 0
      fi ;;
  esac
  # Facts go to home, unless home is itself a repository that is not ours.
  own="$(ownership "$home")"
  if [ "${own%% *}" = theirs ]; then in_someone_elses "$home"
  else echo "home $home"; fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  MODE=ownership
  case "${1-}" in
    -h|--help) sed -n '2,28p' "$0"; exit 0 ;;
    --where)   MODE=where_to_write; shift ;;
    -*)        echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  "$MODE" "$(cd -P -- "${1:-.}" && pwd -P)"
fi
