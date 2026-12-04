#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
set -euo pipefail
base=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
trap 'result=$?; if (( result != 0 )); then printf "\nInstallation stopped. Read the message above for the reason.\n"; fi; if [[ -t 0 ]]; then read -r -p "Press Enter to close... " || true; fi' EXIT
if (( EUID == 0 )); then
    echo 'Open this installer as your normal desktop user, without sudo.' >&2
    exit 1
fi
unset ID ID_LIKE
# Tests can point LUX_OS_RELEASE at a temporary os-release file.
source "${LUX_OS_RELEASE:-/etc/os-release}"
source "$base/packages.sh"
echo 'LUX CAPACITOR — guided installation'
gnome_version=$(gnome-shell --version 2>/dev/null) || gnome_version=
plasma_version=$(plasmashell --version 2>/dev/null) || plasma_version=
desktops=
setups=()
packages=("${common[@]}")
install_service=false
if [[ $gnome_version =~ GNOME\ Shell\ 5[01]([.]|$) ]]; then
    desktops=$gnome_version
    setups+=(setup.sh)
    packages+=("${gnome[@]}")
fi
if [[ $plasma_version =~ ^plasmashell[[:space:]]+([0-9]+)\.([0-9]+)(\.|$) ]] &&
    (( BASH_REMATCH[1] > 6 || (BASH_REMATCH[1] == 6 && BASH_REMATCH[2] >= 2) )); then
    desktops+="${desktops:+ and }KDE Plasma ${plasma_version#*[[:space:]]}"
    install_service=true
fi
if [[ -n $gnome_version && ! $gnome_version =~ GNOME\ Shell\ 5[01]([.]|$) ]]; then
    desktops+="${desktops:+ and }$gnome_version (service mode, beta)"
    install_service=true
fi
if [[ -z $desktops ]]; then
    other_desktop=${XDG_CURRENT_DESKTOP:-${DESKTOP_SESSION:-}}
    if [[ -z $other_desktop ]]; then
        for dir in "${LUX_SESSIONS_DIR:-/usr/share/xsessions}" "${LUX_WAYLAND_SESSIONS_DIR:-/usr/share/wayland-sessions}"; do
            if [[ -d $dir ]] && compgen -G "$dir/*.desktop" >/dev/null; then
                other_desktop='your desktop'
                break
            fi
        done
    fi
    if [[ -n $other_desktop ]]; then
        desktops="$other_desktop (service mode, beta)"
        install_service=true
    fi
fi
if $install_service; then
    setups+=(setup-service.sh)
    packages+=("${service[@]}")
fi
if [[ -z $desktops ]]; then
    echo 'No graphical desktop session was found. No changes made.'
    exit 1
fi
command -v sudo >/dev/null || { echo 'Install sudo before running this installer.' >&2; exit 1; }
echo "Lux Capacitor will be installed for $desktops."
atomic_arg=()
missing=()
# Tests can point LUX_OSTREE_BOOTED at a temporary ostree boot marker.
if [[ -e ${LUX_OSTREE_BOOTED:-/run/ostree-booted} ]]; then
    atomic_arg=(--atomic)
    command -v rpm >/dev/null || { echo 'The rpm command is missing. It is required to check installed packages on this atomic system.' >&2; exit 1; }
    for package in "${packages[@]}"; do
        rpm -q "$package" >/dev/null || missing+=("$package")
    done
    if (( ${#missing[@]} )); then
        echo "Missing packages: ${missing[*]}"
        echo 'rpm-ostree will layer these packages onto your system. You must reboot before setup can continue.'
    else
        echo 'All required packages are installed. The installer will set up sensor recovery after sleep or a service crash.'
    fi
else
    echo 'It will install required packages and set up sensor recovery after sleep or a service crash.'
fi
echo 'Your password may be requested. Nothing appears while you type it.'
read -r -p 'Continue? [y/N] ' answer
[[ "$answer" =~ ^[Yy]([Ee][Ss])?$ ]] || exit 0
if (( ${#missing[@]} )); then
    sudo rpm-ostree install "${missing[@]}"
    echo 'Reboot your system, then run the installer again to finish setup.'
    exit 0
elif (( ${#atomic_arg[@]} == 0 )); then
    if [[ ${package_install[0]} == apt-get ]]; then sudo apt-get update; fi
    sudo "${package_install[@]}" "${packages[@]}"
fi
for setup in "${setups[@]}"; do bash "$base/$setup" "${atomic_arg[@]}"; done
echo "Finished installing Lux Capacitor for $desktops. Log out and back in. Then test in bright and dim light, and after sleep."
echo 'Both Auto controls start on for a new installation. Existing brightness preferences are preserved.'
