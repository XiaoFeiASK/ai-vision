#!/bin/sh
# Generated for the verified release kit by aiv release prepare.
set -eu
die() { printf '%s\n' "$*" >&2; exit 1; }
verify=false
if [ "${1:-}" = "--check" ]; then verify=true; shift; fi
[ "$#" = 1 ] || die 'Usage: sh install-prepared-cli.sh [--check] /absolute/path/to/aiv'
target=$1
case "$target" in /*/aiv|/aiv) ;; *) die 'Supply the full permanent path ending in /aiv.' ;; esac
expected='aiv @VERSION@'
target_dir=$(dirname "$target")
kit=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
check_path() {
  resolved=$(command -v aiv) || die "aiv is missing from PATH; expected $target"
  [ "$(dirname "$resolved")" -ef "$target_dir" ] && [ "$resolved" -ef "$target" ] || die "PATH selects $resolved; expected $target. Fix PATH and repeat --check."
  actual=$(aiv --version) || die "Cannot run $resolved --version."
  [ "$actual" = "$expected" ] || die "$resolved reports $actual; expected $expected"
  printf 'Verified %s at %s\n' "$actual" "$resolved"
}
if "$verify"; then check_path; exit 0; fi
[ ! -L "$target" ] || die "Use the original package or symlink manager for $target."
[ ! -e "$target" ] || [ -f "$target" ] || die "Expected a regular CLI file at $target."
[ ! "$target" -ef "$kit/aiv" ] || die 'Choose the permanent installation path outside this kit.'
# Check the directory entry that will win after rename. Two different
# executable paths can be hard links to the same old inode.
check_install_path() {
  remaining=${PATH-}:
  while [ -n "$remaining" ]; do
    entry=${remaining%%:*}
    remaining=${remaining#*:}
    entry=${entry:-.}
    if [ "$entry" -ef "$target_dir" ]; then return; fi
    if [ -f "$entry/aiv" ] && [ -x "$entry/aiv" ]; then
      die "PATH selects $entry/aiv; expected $target. Fix PATH before installing."
    fi
  done
  die "$target_dir is missing from PATH. Fix PATH before installing."
}
check_install_path
work=$(mktemp -d "$(dirname "$target")/.aiv-install.XXXXXX") || die "The permanent directory must exist and be writable: $(dirname "$target")"
replacing=false
cleanup() {
  # A completed rename consumes the staged file. Restore only if this
  # invocation replaced the destination and then failed verification.
  if "$replacing" && [ ! -e "$work/aiv" ]; then
    if [ -f "$work/previous-aiv" ]; then
      mv -f "$work/previous-aiv" "$target" || die "Restore the previous CLI from $work/previous-aiv."
    else
      rm -f "$target"
    fi
    printf '%s\n' 'Installation reverted.' >&2
  fi
  rm -f "$work/aiv"
  rmdir "$work" 2>/dev/null || :
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
cp "$kit/aiv" "$work/aiv"
if command -v sha256sum >/dev/null 2>&1; then sum=$(sha256sum < "$work/aiv")
else sum=$(shasum -a 256 < "$work/aiv"); fi
[ "${sum%% *}" = '@SHA256@' ] || die 'Prepared CLI SHA-256 mismatch.'
chmod 0755 "$work/aiv"
[ "$("$work/aiv" --version)" = "$expected" ] || die "The prepared CLI does not report $expected."
if [ -f "$target" ]; then
  if cmp -s "$work/aiv" "$target"; then check_path; exit 0; fi
  cp -p "$target" "$work/previous-aiv"
  printf 'Previous CLI backup: %s\n' "$work/previous-aiv"
fi
replacing=true
mv -f "$work/aiv" "$target"
check_path
printf 'In a new terminal run command -v aiv and repeat this script with --check and the same path.\n'
replacing=false
