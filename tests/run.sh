#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"; rm -f tests/extension-fixture.mjs' EXIT
for script in install.sh scripts/packages.sh scripts/setup.sh scripts/setup-service.sh scripts/install-resume-hook.sh; do bash -n "$script"; done
sh -n systemd/90-restart-iio-sensor-proxy
python3 tests/test-resume.py
cp lux-capacitor@extensions/schemas/*.xml "$temporary/"
glib-compile-schemas --strict "$temporary"
python3 - <<'PY'
from pathlib import Path
import json
root = Path('lux-capacitor@extensions')
metadata = json.loads((root / 'metadata.json').read_text())
assert metadata['uuid'] == root.name
assert metadata['shell-version'] == ['50', '51']
assert metadata['session-modes'] == ['user', 'unlock-dialog']
source = (root / 'extension.js').read_text()
for original, replacement in {
    "import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';": 'class Extension {}',
    "import * as Main from 'resource:///org/gnome/shell/ui/main.js';": 'export const Main = {};',
    "import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';": 'const PopupMenu = {};',
    "'./screenController.js'": "'../lux-capacitor@extensions/screenController.js'",
    "'./keyboardController.js'": "'../lux-capacitor@extensions/keyboardController.js'",
}.items():
    assert original in source, original
    source = source.replace(original, replacement)
Path('tests/extension-fixture.mjs').write_text(source)
PY
# GJS logs uncaught main-loop callback exceptions as GLib criticals.
export G_DEBUG="${G_DEBUG:+$G_DEBUG,}fatal-criticals"
export LUX_LIVE_READING_PATH="$temporary/live-reading.json"
gjs -m tests/test-model.mjs
gjs -m tests/test-keyboard.mjs

GSETTINGS_BACKEND=memory GSETTINGS_SCHEMA_DIR="$temporary" gjs -m tests/test-kde.mjs
GSETTINGS_BACKEND=memory GSETTINGS_SCHEMA_DIR="$temporary" gjs -m tests/test-generic.mjs
