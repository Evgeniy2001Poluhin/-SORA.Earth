#!/usr/bin/env bash
# Build a new app bundle only. Installation and authorization are separate.
set -euo pipefail
[ "$(uname -s)" = Darwin ] || { echo 'macOS required' >&2; exit 2; }
[ "$#" -eq 1 ] || { echo 'usage: build.sh /absolute/path/SORAPilotAlerts.app' >&2; exit 2; }
case "$1" in /*.app) ;; *) echo 'absolute .app path required' >&2; exit 2 ;; esac
[ ! -e "$1" ] && [ ! -L "$1" ] || { echo 'existing output refused' >&2; exit 2; }
source_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
umask 077
mkdir -p "$1/Contents/MacOS"
/usr/bin/xcrun swiftc -O -framework AppKit -framework UserNotifications "$source_dir/main.swift" -o "$1/Contents/MacOS/SoraPilotAlerts"
/usr/bin/python3 - "$1" <<'PY'
import plistlib,sys
from pathlib import Path
p=Path(sys.argv[1])/'Contents/Info.plist'
p.write_bytes(plistlib.dumps({'CFBundleIdentifier':'online.sora.pilot.alerts','CFBundleExecutable':'SoraPilotAlerts','CFBundleName':'SORA Pilot Alerts','CFBundleDisplayName':'SORA Pilot Alerts','CFBundleVersion':'1','CFBundlePackageType':'APPL','LSUIElement':True,'NSUserNotificationAlertStyle':'banner'}))
PY
/usr/bin/codesign --force --sign - "$1" >/dev/null
/usr/bin/codesign --verify --strict "$1"
echo MAC_ALERT_APP_BUILT
