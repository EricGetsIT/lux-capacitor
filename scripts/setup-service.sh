#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
set -euo pipefail
if (( EUID == 0 )); then
    echo 'Run ./scripts/setup-service.sh as your normal desktop user. It requests sudo for the sleep hook.' >&2
    exit 1
fi
for tool in gjs glib-compile-schemas; do
    command -v "$tool" >/dev/null || { echo "Required tool is missing: $tool" >&2; exit 1; }
done

base=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
source_dir="$base/lux-capacitor@extensions"
share="${XDG_DATA_HOME:-$HOME/.local/share}"
config="${XDG_CONFIG_HOME:-$HOME/.config}"
target="$share/lux-capacitor"
unit="$config/systemd/user/lux-capacitor.service"
desktop="$share/applications/lux-capacitor-settings.desktop"
autostart="$config/autostart/lux-capacitor-autostart.desktop"
save_root="${XDG_STATE_HOME:-$HOME/.local/state}/lux-capacitor"

mkdir -p "$share"
stage=$(mktemp -d "$share/.lux-capacitor-XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir -p "$stage/app/schemas"
cp "$source_dir"/{brightnessModel,lightSource,keyboardController,screenController,genericScreenBackend,kdeScreenBackend,ddcScreenBackend,preferencesPage,schema,daemon,settingsApp}.js "$stage/app/"
cp "$source_dir"/schemas/*.xml "$stage/app/schemas/"
glib-compile-schemas --strict "$stage/app/schemas"

hide_in_gnome=false
if [[ -d "$share/gnome-shell/extensions/lux-capacitor@extensions" ]]; then
    hide_in_gnome=true
fi

# Render desktop entry and systemd unit with escaped paths.
gjs -c '
    imports.gi.versions.Adw = "1";
    const {Adw, GLib} = imports.gi;
    void Adw;
    const file = new GLib.KeyFile();
    file.load_from_file(ARGV[0], GLib.KeyFileFlags.NONE);
    const group = "Desktop Entry";
    const path = ARGV[2].replace(/["`$\\]/g, "\\$&").replace(/%/g, "%%");
    const exec = file.get_string(group, "Exec").replace("@SETTINGS_SCRIPT@", () => path);
    file.set_string(group, "Exec", exec);
    if (ARGV[3] === "true")
        file.set_string(group, "NotShowIn", "GNOME;");
    file.save_to_file(ARGV[1]);
' "$base/service/lux-capacitor-settings.desktop" "$stage/settings.desktop" "$target/settingsApp.js" "$hide_in_gnome"

python3 - "$base/service/lux-capacitor.service" "$stage/lux-capacitor.service" "$target/daemon.js" <<'PY'
from pathlib import Path
import sys
template = Path(sys.argv[1]).read_text()
escaped = sys.argv[3].replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%')
Path(sys.argv[2]).write_text(template.replace('@DAEMON_SCRIPT@', escaped))
PY

# A cancelled sudo prompt must leave the previous installation running.
sudo bash "$base/scripts/install-resume-hook.sh" "$@"
save=
if [[ -e $target || -e $unit || -e $desktop || -e $autostart ]]; then
    mkdir -p "$save_root"
    # A T-separated timestamp keeps service snapshots out of setup.sh's GNOME rotation.
    save=$(mktemp -d "$save_root/$(date +%Y%m%dT%H%M%S)-XXXXXX")
    mkdir "$save/service"
    if [[ -d $target ]]; then cp -a "$target/." "$save/service/"; fi
    if [[ -f $unit ]]; then cp -p "$unit" "$save/service/"; fi
    if [[ -f $desktop ]]; then cp -p "$desktop" "$save/service/"; fi
    if [[ -f $autostart ]]; then cp -p "$autostart" "$save/service/"; fi
    echo "Previous service installation backed up to $save/service"
fi

start=()
if [[ -n ${XDG_CURRENT_DESKTOP:-} ]]; then
    # Start immediately unless GNOME 50/51 is the active session.
    active_gnome=$(gnome-shell --version 2>/dev/null || true)
    if [[ :${XDG_CURRENT_DESKTOP:-}: != *:GNOME:* ]] || [[ ! $active_gnome =~ GNOME\ Shell\ 5[01]([.]|$) ]]; then
        start=(--now)
        if systemctl --user is-active --quiet lux-capacitor.service; then
            systemctl --user stop lux-capacitor.service
        fi
    fi
fi
mkdir -p "$(dirname "$unit")" "$(dirname "$desktop")" "$(dirname "$autostart")"
rm -rf -- "$target"
mv -- "$stage/app" "$target"
install -m 644 "$stage/lux-capacitor.service" "$unit"
install -m 644 "$stage/settings.desktop" "$desktop"
install -m 644 "$base/service/lux-capacitor-autostart.desktop" "$autostart"
systemctl --user daemon-reload
systemctl --user enable "${start[@]}" lux-capacitor.service

if [[ -n $save ]]; then
    # The GNOME installer also keeps backups in save_root. Rotate only service installs.
    find "$save_root" -mindepth 1 -maxdepth 1 -type d -name '20??????T??????-*' \
        \( -exec test -d '{}/service' \; -o -exec test -d '{}/kde' \; \) -printf '%T@ %p\0' | sort -zrn | tail -z -n +6 |
        while IFS= read -r -d '' entry; do
            old=${entry#* }
            rm -rf -- "$old/service" "$old/kde"
            rmdir --ignore-fail-on-non-empty -- "$old"
        done
fi
printf 'Installed the Lux Capacitor background service in %s, the settings launcher, and the system sleep hook.\n' "$target"
echo 'Check the service with: systemctl --user status lux-capacitor'
