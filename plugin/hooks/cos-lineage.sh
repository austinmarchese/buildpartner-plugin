#!/bin/sh
# The Chief of Staff fork check (SessionStart, no matcher).
#
# A session that started a Chief of Staff run stays read-only for good. A
# session forked, resumed or compacted from it carries the same text in its
# context under a new session id, so the guard (cos-guard.mjs) reads the new
# session's transcript and gives it a record too when it came from a session
# that has one.
#
# This script decides, in this order:
#   - the source is startup or clear (the key "source" occurs once, with that
#     value): a new session, which came from nowhere. Whenever ~/.buildpartner
#     exists, with or without any record, it marks the session as checked: an
#     empty file at ~/.buildpartner/cos-checked/<sha256 of the id>, made with
#     noclobber in a 0700 folder, so none of its tool calls needs Node
#     (cos-guard.sh), even after a first Chief of Staff run on this machine
#     (decision #1739). It starts no Node, and a failure (no usable id, no
#     sha256 tool, a folder that can't be written) only means its calls get
#     judged by the guard. With no ~/.buildpartner nothing is made;
#   - both record folders are empty or missing: no session has a record, so
#     there is nothing to inherit, exit 0;
#   - anything else (another source, an unknown one, HOME unset, a folder that
#     can't be listed): Node (cos-guard.mjs lineage), which writes a record when
#     the session came from a session with one, and nothing else.
# It never blocks the session and never prints: it always exits 0. It never
# writes, logs or echoes the input, which only passes through on stdin, and it
# never writes into a record folder. POSIX sh only (macOS /bin/sh, Linux dash,
# Git Bash).

LC_ALL=C
export LC_ALL

if [ -n "${CLAUDE_PLUGIN_ROOT:-}" ]; then
  ROOT=$CLAUDE_PLUGIN_ROOT
else
  ROOT=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd) || exit 0
fi

INPUT=$(cat)

# The caller's usable session id, or nothing: the same rule as cos-guard.sh and
# usableId in cos-guard.mjs (every "session_id" key carries the same quoted id
# of 1 to 200 of A-Z, a-z, 0-9, dot, underscore and dash).
session_id() {
  printf '%s' "$INPUT" | tr '\r\n\t' '   ' | grep -o '"session_id" *: *"\{0,1\}[A-Za-z0-9._-]*"\{0,1\}' | awk '
    { v = $0; sub(/^"session_id" *: */, "", v)
      if (v !~ /^"[A-Za-z0-9._-]+"$/ || 202 < length(v)) { bad = 1; next }
      v = substr(v, 2, length(v) - 2)
      if (n++ == 0) id = v; else if (v != id) bad = 1 }
    END { if (!bad && n) printf "%s", id }'
}

# The sha256 of $1 as 64 lowercase hex, the way cos-guard.mjs names a file, or nothing.
hash_of() {
  for TOOL in sha256sum shasum openssl; do
    command -v "$TOOL" >/dev/null 2>&1 || continue
    case $TOOL in
      sha256sum) H=$(printf '%s' "$1" | sha256sum 2>/dev/null) ;;
      shasum) H=$(printf '%s' "$1" | shasum -a 256 2>/dev/null) ;;
      openssl) H=$(printf '%s' "$1" | openssl dgst -sha256 -r 2>/dev/null) ;;
    esac
    H=${H%% *}
    case $H in
      *[!0-9a-f]*|'') continue ;;
    esac
    [ "${#H}" -eq 64 ] || continue
    printf '%s' "$H"
    return 0
  done
}

# Whether the folder $1 holds any entry, dot files and dangling links included.
has_entry() {
  for F in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    if [ -e "$F" ] || [ -L "$F" ]; then
      return 0
    fi
  done
  return 1
}

# A new session: mark it checked whenever ~/.buildpartner exists, silently.
# That folder is looked at first, so a machine without BuildPartner.ai pays no
# more than before (no hash, no folder made).
born() {
  [ -n "${HOME:-}" ] || return 0
  [ -d "$HOME/.buildpartner" ] || return 0
  ID=$(session_id)
  [ -n "$ID" ] || return 0
  H=$(hash_of "$ID")
  [ -n "$H" ] || return 0
  # Anything already there stays as it is (and a FIFO there is never opened).
  if [ -e "$HOME/.buildpartner/cos-checked/$H" ] || [ -L "$HOME/.buildpartner/cos-checked/$H" ]; then
    return 0
  fi
  (
    umask 077
    mkdir -p "$HOME/.buildpartner/cos-checked" && set -C && : > "$HOME/.buildpartner/cos-checked/$H"
  ) >/dev/null 2>&1
  return 0
}

check() {
  printf '%s' "$INPUT" | sh "$ROOT/bin/bp-node" "$ROOT/hooks/cos-guard.mjs" lineage >/dev/null 2>&1
  exit 0
}

# Issue 2124 (G2): BP_COS_TAINT set to anything but empty means this session is
# tainted by its environment, whatever its source: Node writes its permanent
# record (startup and clear included). Add only: unset or empty changes nothing
# below, byte for byte.
[ -n "${BP_COS_TAINT:-}" ] && check

KEYS=$(printf '%s' "$INPUT" | tr '\r\n\t' '   ' | grep -o '"source" *:' | wc -l | tr -d ' ')
VALS=$(printf '%s' "$INPUT" | tr '\r\n\t' '   ' | grep -o '"source" *: *"[a-z]*"' | sed 's/^"source" *: *"//; s/"$//' | sort -u)
case $KEYS:$VALS in
  1:startup|1:clear) born; exit 0 ;;
esac

[ -n "${HOME:-}" ] || check

B="$HOME/.buildpartner"
S="$B/cos-sessions"
O="$B/cos-taint"

for D in "$B" "$S" "$O"; do
  if [ -e "$D" ] && { [ ! -r "$D" ] || [ ! -x "$D" ]; }; then
    check
  fi
done

has_entry "$S" || has_entry "$O" || exit 0
check
