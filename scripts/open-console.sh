#!/bin/zsh
# Dock launcher (~/Applications/Workstation.app runs this): start the console if it isn't answering, then open it
# in its own window.
# Starting goes through scripts/restart.sh, so the watcher is off and the executor stays dry-run as always.
cd "$(dirname "$0")/.."
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && source "$NVM_DIR/nvm.sh" >/dev/null 2>&1   # apps from the Dock get a bare PATH
URL="http://127.0.0.1:4310/"
notify() { osascript -e "display notification \"$1\" with title \"Workstation\"" >/dev/null 2>&1; }

up() { [ -r data/token ] && curl -s -m 2 -H "Authorization: Bearer $(cat data/token)" "${URL}api/health" | grep -q '"ok":true'; }

if ! up; then
  notify "Starting Workstation…"
  if ! scripts/restart.sh >/dev/null 2>&1; then
    notify "Couldn't start — see /tmp/workstation.log"
    open -a Console /tmp/workstation.log 2>/dev/null
    exit 1
  fi
fi
# Its own window (Chrome app mode: no tabs or address bar). If that one-tab window is already open, bring it forward
# instead (a console tab inside a normal browser window does not count).
FOUND=$(osascript 2>/dev/null <<OSA
if application "Google Chrome" is running then
  tell application "Google Chrome"
    repeat with w in windows
      if (count of tabs of w) is 1 and (URL of active tab of w) starts with "$URL" then
        set index of w to 1
        activate
        return "yes"
      end if
    end repeat
  end tell
end if
return "no"
OSA
)
[ "$FOUND" = "yes" ] && exit 0
if [ -d "/Applications/Google Chrome.app" ]; then open -na "Google Chrome" --args --app="$URL"; else open "$URL"; fi
