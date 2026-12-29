#!/bin/bash
# New, user-scoped install only. Never replace another job or the backup notifier.
set -euo pipefail
umask 077
here="$(cd "$(dirname "$0")" && pwd)"
label=online.sora.map-expiry
bundle="$HOME/Applications/SORAMapAlerts.app"
root="$HOME/.local/share/sora-map-alerts"
plist="$HOME/Library/LaunchAgents/$label.plist"
[ "$(uname -s)" = Darwin ]
for item in "$root" "$plist"; do
    if [ -e "$item" ] || [ -L "$item" ]; then echo "Existing path refused: $item" >&2; exit 2; fi
done
if launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then echo 'Already loaded' >&2; exit 2; fi
if [ ! -e "$bundle" ]; then bash "$here/build.sh" "$bundle"; fi
/usr/bin/codesign --verify --strict "$bundle"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.local/share"
mkdir "$root"
cp "$here/../../scripts/map_expiry_check.py" "$here/../../scripts/map_expiry_monitor.py" "$root/"
/usr/bin/python3 -I -B - "$label" "$root" "$plist" <<'PY'
import plistlib,sys
label,root,path=sys.argv[1:]
with open(path, 'xb') as f:
    plistlib.dump(dict(Label=label, RunAtLoad=True, StartInterval=21600, ProcessType='Background',
                       ProgramArguments=['/usr/bin/python3','-I','-B',root+'/map_expiry_monitor.py','--run']),f)
PY
/usr/bin/plutil -lint "$plist"
/bin/launchctl bootstrap "gui/$(id -u)" "$plist"
