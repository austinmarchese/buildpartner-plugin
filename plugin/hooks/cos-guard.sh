#!/bin/sh
# The Chief of Staff send guard's fast path (PreToolUse, every tool call).
#
# Starting Node on every tool call costs a member a noticeable pause even when
# no Chief of Staff run is going, which is almost always. So this script looks
# first, in plain sh, and only hands the call to the real guard (cos-guard.mjs,
# through bin/bp-node) when it could matter:
#   - HOME is empty or not set: this script cannot see the files then, but the
#     guard can (it falls back to the account's home folder);
#   - the run marker ~/.buildpartner/cos-run.json exists (a run may be going);
#   - the call mentions cos-run (the Reads that start and end a run) or names
#     run_plan (its finish for chief_of_staff ends a run) or cos_read (reading
#     the ledger makes the session read-only, so the guard writes its record);
#   - ~/.buildpartner, ~/.buildpartner/cos-sessions or ~/.buildpartner/cos-taint
#     exists but is not both readable and searchable, so this script can't see
#     inside it;
#   - ~/.buildpartner/cos-checked exists but is not both readable and
#     searchable;
#   - the call has a usable session id, in this order:
#       1. that session has a record: something at cos-sessions/<sha256 of the
#          id> or cos-taint/<sha256 of the id> (a session that started a run,
#          or came from one, stays read-only for good): the guard;
#       2. else that session has a cos-checked/<sha256 of the id> entry, in any
#          form (it began as a new session, or the guard judged it untainted): exit 0;
#       3. else either record folder holds any entry: the guard, for every
#          tool, which works out where the session came from (its transcript)
#          and writes its cos-checked entry when it came from nowhere guarded;
#   - no sha256 tool works here, so the record can't be named;
#   - the call has no usable session id and either record folder holds any
#     entry (the guard then decides by the entries' ages).
# Anything else exits 0 with no output, so the call goes on as before. Only the
# caller's own paths are looked at, so other sessions' records cost nothing.
#
# cos-checked is only a cache that saves a judged session a Node start on each
# call. A record always wins over it (step 1 comes first), and this script never
# looks at the tool name: whether a tool may run is the guard's call alone.
#
# The session id: every occurrence of the key "session_id" (with any spaces
# around the colon) must carry the same string value, 1 to 200 of A-Z, a-z,
# 0-9, dot, underscore and dash, between two quotes. Anything else is no usable
# id. This is the same rule as usableId in cos-guard.mjs. A key that was faked
# inside a tool input only makes the occurrences disagree, which sends the call
# to the guard, where the real id is parsed.
#
# It never writes, logs or echoes the call: the input only passes through on
# stdin, never as an argument or in the environment. POSIX sh only (macOS
# /bin/sh, Linux dash, Git Bash).

LC_ALL=C
export LC_ALL
# A member's SHELLOPTS=errexit must not turn a refusal into some other status.
set +e

# The reason for a guard that couldn't run (GUARD_FAIL_REASON in cos-guard.mjs;
# a test keeps the copies here and in bin/bp-node equal to it).
GUARD_FAIL_REASON="BuildPartner.ai's Chief of Staff check couldn't run, so this Claude session is paused. In a terminal, run curl -fsSL https://buildpartner.ai/install.sh | bash, then start a new Claude session."
# Windows (Git Bash) has no use for that command. OS is set by Windows itself; it only picks the words.
[ "${OS:-}" = Windows_NT ] && GUARD_FAIL_REASON="BuildPartner.ai's Chief of Staff check couldn't run, so this action was stopped. To fix it, open PowerShell and run: powershell -ExecutionPolicy Bypass -c \"irm https://www.buildpartner.ai/install.ps1 -OutFile bp.ps1; .\\bp.ps1; del bp.ps1\". Then quit and reopen Claude."

# A guard that couldn't run: one line in ~/.buildpartner/debug.log naming why
# ($1: the guard's status, timeout, or the missing file), then the reason and
# exit 2. A log that can't be written stays quiet.
# It also counts the failure for the server (#1287): one line in
# ~/.buildpartner/spool.ndjson, which the flushers upload, holding only the
# event and a fixed bucket for $1 (never the raw status). Only when signed in
# (auth.json) and the spool is a regular file (not a symlink) holding fewer
# than 400 lines, or doesn't exist yet: ingest refuses more than 500 events,
# so the cap keeps uploads moving. Nothing here prints: each command's own
# stderr goes to /dev/null, and no wc or no valid date means no line.
guard_fail() {
  if [ -n "${HOME:-}" ]; then
    mkdir -p "$HOME/.buildpartner" 2>/dev/null
    { echo "[$(date -u +%H:%M:%S)] cos-guard: guard failed status=$1"; } 2>/dev/null >> "$HOME/.buildpartner/debug.log"
    case $1 in
      no-root) GF_CLASS=no_root ;;
      missing-*) GF_CLASS=missing ;;
      truncated-*) GF_CLASS=truncated ;;
      timeout) GF_CLASS=timeout ;;
      *) GF_CLASS=exit ;;
    esac
    GF_SPOOL="$HOME/.buildpartner/spool.ndjson"
    if [ -f "$HOME/.buildpartner/auth.json" ]; then
      GF_LINES=x
      if [ -f "$GF_SPOOL" ] && [ ! -L "$GF_SPOOL" ]; then
        GF_LINES=$( { wc -l < "$GF_SPOOL"; } 2>/dev/null )
        GF_LINES=${GF_LINES##* }
      elif [ ! -e "$GF_SPOOL" ] && [ ! -L "$GF_SPOOL" ]; then
        GF_LINES=0
      fi
      case $GF_LINES in
        ''|*[!0-9]*) ;;
        *)
          if [ "$GF_LINES" -lt 400 ]; then
            GF_TS=$( { date -u +%Y-%m-%dT%H:%M:%SZ; } 2>/dev/null )
            case $GF_TS in
              [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z)
                { printf '%s\n' "{\"event\":\"cos.guard_fail\",\"ts\":\"$GF_TS\",\"error_class\":\"$GF_CLASS\"}"; } 2>/dev/null >> "$GF_SPOOL"
                ;;
            esac
          fi
          ;;
      esac
    fi
  fi
  printf '%s\n' "$GUARD_FAIL_REASON" >&2
  exit 2
}

if [ -n "${CLAUDE_PLUGIN_ROOT:-}" ]; then
  ROOT=$CLAUDE_PLUGIN_ROOT
else
  ROOT=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd) || guard_fail no-root
fi

INPUT=$(cat)

# The hand-off fails closed. Claude Code lets a call go on when a PreToolUse
# hook exits with anything but 0 or 2, or when it runs past the hook's 10
# second timeout (hooks.json). So:
#   - bin/bp-node and hooks/cos-guard.mjs must be regular files that aren't
#     empty (an empty one would run and exit 0), else guard_fail;
#   - a watchdog stops the guard after 8 seconds, under that timeout: the
#     guard gets TERM and the call gets guard_fail. The watchdog never holds
#     the hook's stdout or stderr open, and it is stopped (with its sleep) as
#     soon as the guard answers. If sleep fails, the watchdog does nothing,
#     so it never refuses a call by itself;
#   - only statuses 0 and 2 pass through, with the guard's own stdout and
#     stderr untouched. Any other status (a crash, a signal) is guard_fail.
# With no usable Node, bp-node --guard exits 2 itself with NO_NODE_REASON from
# cos-guard.mjs:
#   BuildPartner.ai's Chief of Staff check needs Node.js 18 or later and couldn't find it, so this Claude session is paused. In a terminal, run curl -fsSL https://buildpartner.ai/install.sh | bash, then start a new Claude session.
# so every handed-off call is refused then, reads included. That includes a
# stale cos-run.json left behind: with no Node it refuses every session on
# this computer until Node is back. That is on purpose (fail closed).
guard() {
  { [ -f "$ROOT/bin/bp-node" ] && [ -s "$ROOT/bin/bp-node" ]; } || guard_fail missing-bp-node
  { [ -f "$ROOT/hooks/cos-guard.mjs" ] && [ -s "$ROOT/hooks/cos-guard.mjs" ]; } || guard_fail missing-cos-guard.mjs
  # A file cut short mid-write still runs, and a cut at a line boundary can
  # exit 0. Each ends in a fixed last line, so a truncated one is refused.
  [ "$(tail -n 1 "$ROOT/bin/bp-node")" = "# end of bp-node" ] || guard_fail truncated-bp-node
  [ "$(tail -n 1 "$ROOT/hooks/cos-guard.mjs")" = "// end of cos-guard.mjs" ] || guard_fail truncated-cos-guard.mjs
  printf '%s' "$INPUT" | sh "$ROOT/bin/bp-node" --guard "$ROOT/hooks/cos-guard.mjs" &
  G=$!
  # The watchdog exits 0 only when it stopped the guard: stopped early by the
  # TERM below, it exits 1, and once it has fired it ignores that TERM.
  (
    trap 'kill "$S" 2>/dev/null; exit 1' TERM USR1
    sleep 7 &
    S=$!
    wait "$S" && kill -0 $$ 2>/dev/null && {
      # Fired: ignore TERM, and let the parent's USR1 (the guard has gone) end
      # this before it can KILL a pid that may have been reused.
      trap '' TERM
      trap 'kill "$S" 2>/dev/null; exit 0' USR1
      kill -TERM "$G"
      sleep 1 &
      S=$!
      wait "$S"
      kill -KILL "$G" 2>/dev/null
      exit 0
    }
  ) </dev/null >/dev/null 2>&1 &
  W=$!
  STATUS=0
  wait "$G" || STATUS=$?
  kill -USR1 "$W" 2>/dev/null
  # A guard that answered 0 or 2 is final: leave at once, without waiting out
  # a watchdog that may be in its 1 second pause before KILL.
  case $STATUS in
    0|2) exit "$STATUS" ;;
  esac
  WATCHDOG=0
  wait "$W" 2>/dev/null || WATCHDOG=$?
  [ "$WATCHDOG" -eq 0 ] && guard_fail timeout
  guard_fail "$STATUS"
}

[ -n "${HOME:-}" ] || guard

B="$HOME/.buildpartner"
S="$B/cos-sessions"
O="$B/cos-taint"

# Issue 2124 (G2): calls that must reach the Node half whatever the records say.
#   - BP_COS_TAINT is set to anything but empty: this session is tainted by its
#     environment (add only: unset or empty means nothing here, and the records
#     still apply);
#   - the canary: the tool bp_guard_canary is always answered by the Node half,
#     never by this script, so an answer proves Node ran;
#   - the local store ~/.buildpartner/cos, which no session may open. The input
#     names .buildpartner (with the dot, so the BuildPartner repo's own paths
#     are not routed, any case) and then either the folder cos ending there (a
#     separator, a quote, a space, ; | & or ), or the end), a segment that
#     starts with a dot (./ or ../), a ".." anywhere (x/../cos), the name at the
#     end of a string (a working folder inside it, so a relative path reaches
#     the store), or it escapes a character as \u00XX (JSON spelling of ASCII).
#     Calls that only name another folder (cos-sessions, costs) are not routed.
#     A path through a symlink that never names .buildpartner is not seen here
#     (a residual: the primary control is encryption at rest, Phase 1).
# Every branch ends in guard, which ends in exit 0 or 2.
[ -n "${BP_COS_TAINT:-}" ] && guard
case $INPUT in
  *'"bp_guard_canary"'*) guard ;;
  *\\u00[2-7]*) guard ;;
  *[.][bB][uU][iI][lL][dD][pP][aA][rR][tT][nN][eE][rR]*)
    if printf '%s' "$INPUT" | tr '\r\n\t' '   ' | grep -i -E -q -e '\.buildpartner([^A-Za-z0-9_/\\-]|$)' -e '\.buildpartner[/\\]+(cos([^A-Za-z0-9_-]|$)|\.|"|$)' -e '\.\.'; then
      guard
    fi
    ;;
esac

[ -e "$B/cos-run.json" ] && guard

case $INPUT in
  *cos-run*|*run_plan*|*cos_read*) guard ;;
esac

# Directive 2865: a session that reads one card asks before it does anything, so the guard writes its record.
case $INPUT in
  *cos_card*) guard ;;
esac

# Issue 2437 (S2b): with a local settings file in place, the hosted Chief of Staff tools (any
# letter case) reach the Node half too (it decides whether local mode is on). Without the file nothing changes.
if [ -e "$B/cos/settings.json" ] || [ -L "$B/cos/settings.json" ] || [ -L "$B/cos" ]; then
  case $INPUT in
    *cos_save_items*|*cos_save_brief*) guard ;;
    *[cC][oO][sS]_[rR][eE][aA][dD]*|*[cC][oO][sS]_[sS][aA][vV][eE]_[iI][tT][eE][mM][sS]*|*[cC][oO][sS]_[sS][aA][vV][eE]_[bB][rR][iI][eE][fF]*|*[rR][uU][nN]_[pP][lL][aA][nN]*) guard ;;
  esac
fi

# With a local store, a search that starts above it is asked first, and only the Node half can tell where one
# starts. So a call with a search pattern, and a shell command that could search or that holds a wildcard, go
# there. Others don't.
if [ -e "$B/cos" ] || [ -L "$B/cos" ]; then
  case $INPUT in
    *'"pattern"'*) guard ;;
    *'"command"'*)
      # Only the command's own text: a session id, a folder or the description can hold these letters too.
      C=$(printf '%s' "$INPUT" | tr '\r\n' '  ' | awk '{
        c = substr($0, index($0, "\"command\"") + 9)
        if (i = index(c, "\"tool_use_id\"")) c = substr(c, 1, i - 1)
        if (i = index(c, "\",\"description\"")) c = substr(c, 1, i - 1)
        print c
      }')
      case $C in
        ''|*[gG][rR][eE][pP]*|*[fF][iI][nN][dD]*|*[bB][fF][sS]*|*[tT][rR][eE][eE]*|*[!a-zA-Z][rR][gG]*|*[!a-zA-Z][fF][dD]*|*[!a-zA-Z][aA][gG]\ *|*[!a-zA-Z][aA][gG]\\t*|*[!a-zA-Z][aA][gG].[eE][xX][eE]*|*[!a-zA-Z][aA][cC][kK]*|*\\[nt][rR][gG]*|*\\[nt][fF][dD]*|*\\[nt][aA][gG]*|*\\[nt][aA][cC][kK]*) guard ;;
        *[.][bB][uU][iI][lL][dD][pP][aA][rR][tT][nN][eE][rR]*|*[*?[]*|*'{'*) guard ;;
        # In two steps: with more stars in one pattern, some shells take minutes over a long command.
        *[!A-Za-z][lL][sS][!A-Za-z]*|*[!A-Za-z][lL][sS]|*\\[nt][lL][sS][!A-Za-z]*) case $C in *R*|*--[rR][eE][cC]*|*"'"*|*\\*) guard ;; esac ;;
      esac
      ;;
  esac
fi

K="$B/cos-checked"

for D in "$B" "$S" "$O" "$K"; do
  if [ -e "$D" ] && { [ ! -r "$D" ] || [ ! -x "$D" ]; }; then
    guard
  fi
done

# No record folder at all (a member who never ran Chief of Staff): no session
# has a record, so there is nothing to look up. This costs no new process.
if [ ! -e "$S" ] && [ ! -L "$S" ] && [ ! -e "$O" ] && [ ! -L "$O" ]; then
  exit 0
fi

# The caller's usable session id, or nothing, in one pipeline. grep prints every
# occurrence of the key with what follows it (an optional quote, id characters,
# an optional quote), and awk keeps the id only when each one is a quoted id of
# 1 to 200 characters and they all agree.
session_id() {
  printf '%s' "$INPUT" | tr '\r\n\t' '   ' | grep -o '"session_id" *: *"\{0,1\}[A-Za-z0-9._-]*"\{0,1\}' | awk '
    { v = $0; sub(/^"session_id" *: */, "", v)
      if (v !~ /^"[A-Za-z0-9._-]+"$/ || 202 < length(v)) { bad = 1; next }
      v = substr(v, 2, length(v) - 2)
      if (n++ == 0) id = v; else if (v != id) bad = 1 }
    END { if (!bad && n) printf "%s", id }'
}

# The sha256 of $1 as 64 lowercase hex, the way cos-guard.mjs names a record, or nothing.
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

ID=$(session_id)
if [ -n "$ID" ]; then
  H=$(hash_of "$ID")
  [ -n "$H" ] || guard
  for D in "$S" "$O"; do
    if [ -e "$D/$H" ] || [ -L "$D/$H" ]; then
      guard
    fi
  done
  if [ -e "$K/$H" ] || [ -L "$K/$H" ]; then
    exit 0
  fi
  if has_entry "$S" || has_entry "$O"; then
    guard
  fi
  exit 0
fi

if has_entry "$S" || has_entry "$O"; then
  guard
fi
exit 0
