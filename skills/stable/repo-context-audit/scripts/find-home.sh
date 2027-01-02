# find-home.sh -- sourced, never run. Defines find_home and nothing else.
#
# This is a verbatim copy of the same function in the peek tool, kept together
# with its case table (tests/home-cases.txt, run by tests/run.sh). Change both
# copies and both tables, or neither.

# >>> find_home: self-contained, copied by other tools together with its cases
# in cli/test/home-cases.txt. Keep it free of anything defined elsewhere here.
#
# The home of a folder is the HIGHEST folder at or above it that holds an
# AGENTS.md or CLAUDE.md. Git boundaries do not stop the walk: a clone kept
# inside a larger project belongs to that project. $HOME and the folders above
# it never count, because rules there are personal, not a project's; neither
# does /. Prints the real path, or prints nothing and returns 1.
find_home() {
  local dir stop home="" c
  dir="$(cd -P -- "$1" >/dev/null 2>&1 && pwd -P)" || return 1
  stop="$(cd -P -- "${HOME:-/}" >/dev/null 2>&1 && pwd -P)" || stop="/"
  while [ -n "$dir" ] && [ "$dir" != "/" ]; do
    case "$stop/" in "$dir"/*) break ;; esac
    for c in AGENTS.md CLAUDE.md; do
      [ -f "$dir/$c" ] && home="$dir"
    done
    dir="${dir%/*}"
  done
  [ -n "$home" ] && printf '%s\n' "$home"
}
# <<< find_home
