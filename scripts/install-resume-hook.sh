#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
set -euo pipefail
if (( EUID != 0 )); then exec sudo -- "$0" "$@"; fi
systemctl cat iio-sensor-proxy.service >/dev/null
hook_dir=/usr/lib/systemd/system-sleep
system_dir=/usr/lib/systemd/system
unit=
if [[ ${1:-} == --atomic || -e ${LUX_OSTREE_BOOTED:-/run/ostree-booted} ]]; then
    hook_dir=/etc/lux-capacitor
    system_dir=/etc/systemd/system
    unit=$system_dir/lux-capacitor-resume.service
fi
hook=$hook_dir/90-restart-iio-sensor-proxy
if [[ -e "$hook" ]]; then
    backup=$(mktemp "$hook.backup-$(date +%Y%m%d-%H%M%S)-XXXXXX")
    cp -p "$hook" "$backup"
    chmod -x "$backup"
fi
install -d -m 755 "$hook_dir"
base=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
install -m 755 "$base/systemd/90-restart-iio-sensor-proxy" "$hook"
dropin=$system_dir/iio-sensor-proxy.service.d/50-lux-capacitor-restart.conf
install -D -m 644 "$base/systemd/50-lux-capacitor-restart.conf" "$dropin"
files=("$hook" "$dropin")
if [[ -n $unit ]]; then
    install -m 644 "$base/systemd/lux-capacitor-resume.service" "$unit"
    files+=("$unit")
fi
if command -v restorecon >/dev/null; then restorecon "${files[@]}"; fi
sh -n "$hook"
systemctl daemon-reload
if [[ -n $unit ]]; then systemctl enable lux-capacitor-resume.service; fi
systemctl restart iio-sensor-proxy.service || true
if systemctl is-active iio-sensor-proxy.service; then
    echo 'Installed sensor recovery after sleep and service crashes. The sensor service is active.'
else
    echo 'Installed sensor recovery after sleep and service crashes. No active IIO sensor service was found; it will start automatically if hardware is present.'
fi
