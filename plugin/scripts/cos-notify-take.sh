#!/bin/sh
# Issue 2539: what one start of Command Center.app does about notifications. The app maker copies this file into the signed app.
# Call: /bin/sh cos-notify-take.sh <store>/notify/queue
# Prints one sentence per waiting request. A single "-" means do nothing. No output means: open the window.
# A request names one of the sentences below, so no words from outside are ever shown.
LC_ALL=C
export LC_ALL
umask 077
queue=$1
folder=${queue%/*}
owed=$folder/owed
# A link in place of the folder could point anywhere: nothing there is read or removed.
[ -L "$folder" ] && exit 0

sentence() {
  case $1 in
    routine) echo "Claude started your daily run." ;;
    run) echo "Claude started the run you asked for." ;;
    "items 1") echo "1 new item needs you." ;;
    "items "[2-9] | "items "[1-9][0-9] | "items "[1-9][0-9][0-9]) echo "${1#items } new items need you." ;;
    "items_part 1") echo "1 new item needs you. Part of the run didn't finish." ;;
    "items_part "[2-9] | "items_part "[1-9][0-9] | "items_part "[1-9][0-9][0-9]) echo "${1#items_part } new items need you. Part of the run didn't finish." ;;
    failed) echo "Your run didn't finish. Open Command Center to run it again." ;;
    sending) echo "Claude is posting your message to Slack." ;;
    not_sent) echo "Your Slack message didn't go out. Open Command Center to see it." ;;
    unknown) echo "Can't tell if your run finished. Open Command Center to check." ;;
    maybe_sent) echo "Your Slack message may have posted. Check Slack first." ;;
    test) echo "Notifications are on." ;;
    *) return 1 ;;
  esac
}

taken=0
shown=0
if [ -d "$queue" ] && [ ! -L "$queue" ]; then
  for file in "$queue"/*; do
    [ -L "$file" ] && continue
    [ -f "$file" ] || continue
    if [ -n "$(find "$file" -mmin +10 2>/dev/null)" ]; then
      rm "$file" 2>/dev/null
      continue
    fi
    # Exactly one short line and its newline, or nothing.
    line=
    size=$(($(wc -c <"$file" 2>/dev/null)))
    if [ "$size" -le 32 ] && [ $(($(wc -l <"$file" 2>/dev/null))) -eq 1 ]; then
      IFS= read -r line <"$file"
      [ $((${#line} + 1)) -eq "$size" ] || line=
    fi
    # Only the start that removes a request shows it.
    rm "$file" 2>/dev/null || continue
    taken=$((taken + 1))
    sentence "$line" && shown=$((shown + 1))
  done
fi

# Each request started the app once. When one start takes several, the others are owed, for 10 seconds.
now=$(date +%s)
count=0
since=0
if [ -f "$owed" ] && [ ! -L "$owed" ]; then
  read -r count since <"$owed"
  case "$count:$since" in
    *[!0-9:]* | :* | *:) count=0 since=0 ;;
  esac
  [ $((now - since)) -lt 10 ] || count=0
fi

keep() {
  [ -L "$owed" ] && rm -f "$owed"
  [ -d "$owed" ] && return
  echo "$1 $2" >"$owed.$$" 2>/dev/null && mv -f "$owed.$$" "$owed" 2>/dev/null
}

if [ "$taken" -gt 1 ]; then
  keep $((count + taken - 1)) "$now"
elif [ "$taken" -eq 0 ] && [ "$count" -gt 0 ]; then
  keep $((count - 1)) "$since"
  echo "-"
fi
[ "$taken" -gt 0 ] && [ "$shown" -eq 0 ] && echo "-"
exit 0
