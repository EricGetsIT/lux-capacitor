<div align="center">

# Lux Capacitor

**Automatic screen and keyboard brightness for Linux laptops.**  
*Great lux, no flux.*

[![Latest Release](https://img.shields.io/github/v/release/EricGetsIT/lux-capacitor)](https://github.com/EricGetsIT/lux-capacitor/releases/latest)
[![CI](https://github.com/EricGetsIT/lux-capacitor/actions/workflows/checks.yml/badge.svg)](https://github.com/EricGetsIT/lux-capacitor/actions/workflows/checks.yml)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)

[Download](https://github.com/EricGetsIT/lux-capacitor/releases/latest) · [Install](#install) · [Features](#features) · [Screenshots](#screenshots) · [Settings](#settings) · [Compatibility](#compatibility) · [Uninstall](#disable-and-remove)

</div>

---

Lux Capacitor smoothly adjusts your laptop's screen and keyboard backlight to match the room light—and **learns your preferences** whenever you move the brightness slider or press your brightness keys.

- **Works across Linux desktops:** GNOME Shell 50/51 (extension), KDE Plasma 6.2+, older GNOME 46–49, Cinnamon, Xfce, MATE, Budgie, and more (background service).
- **Works across Linux laptops:** Built and hardware-tested on a **Framework Laptop 13 (AMD Ryzen AI 300 Series)**, with dynamic keyboard-backlight discovery and UPower scaling for ThinkPad, Dell, ASUS, HP, and other laptops.
- **Works with external monitors:** GNOME (HDR mode) and KDE Plasma control them directly; other desktops use DDC/CI through `ddcutil` (beta).
- **Works even without a light sensor:** Automatically falls back to **sun position** (or optional **webcam** light sampling) on laptops and PCs with no ambient-light sensor.

> [!NOTE]
> This is a community project, not an official Framework product. On GNOME, Lux Capacitor automatically keeps GNOME's built-in Automatic Brightness turned off so the two controllers never fight (and restores your previous setting if you disable the extension).

---

## Install

Download `Install-Lux-Capacitor.run` from the [latest release](https://github.com/EricGetsIT/lux-capacitor/releases/latest), then run it as your **normal desktop user** (no `sudo`—the installer asks for your password when needed):

```sh
bash Install-Lux-Capacitor.run --check
bash Install-Lux-Capacitor.run
```

Log out and back in afterward. Both screen and keyboard Auto start enabled on a fresh install, and existing brightness preferences are preserved.

- **Distros supported:** Ubuntu, Debian, Fedora, Arch, openSUSE, and derivatives (Linux Mint, EndeavourOS, etc.).
- **Atomic Fedora (beta):** Supports Bazzite, Fedora Silverblue, and Kinoite via `rpm-ostree` (layers missing packages, prompts you to reboot, then finishes setup on the next run).
- **From a source checkout:** Run `bash install.sh`.

<details>
<summary>Install the GNOME extension ZIP manually (without dependencies or resume hook)</summary>

```sh
gnome-extensions install --force lux-capacitor@extensions.shell-extension.zip
# Log out and back in, then:
gnome-extensions enable lux-capacitor@extensions
```

If upgrading from an older release (`v0.2.1` or earlier) by hand, uninstall the previous extension ID first. The guided installer handles upgrades, backups (`~/.local/state/lux-capacitor/`), and settings migration automatically.

</details>

---

## Screenshots

### GNOME Quick Settings (GNOME 50/51)
Click the arrow beside the screen slider or the **Keyboard** tile to toggle **Auto Brightness** independently.

<p align="center">
  <img src="screenshots/screen-auto.png" alt="GNOME Quick Settings with screen Auto Brightness enabled" width="340">
  &nbsp;
  <img src="screenshots/keyboard-auto.png" alt="GNOME Quick Settings with keyboard Auto Brightness enabled" width="340">
</p>

### Settings Window (GNOME & Service Mode)
Configure transitions, sensitivity, battery dimming, light source, keyboard behavior, and inspect or remove individual learned points on the live curve graph.

<p align="center">
  <img src="screenshots/settings-window.png" alt="Lux Capacitor settings window on GNOME with screen options, live learned brightness graph with removable points, light source options, keyboard options and popup options" width="360">
  &nbsp;
  <img src="screenshots/settings-kde.png" alt="Lux Capacitor settings app in service mode with Screen and Keyboard Auto switches, screen options, live learned brightness graph with removable points, light source options, and keyboard options" width="360">
</p>

---

## Features

### Screen Brightness
- **Smooth, asymmetric response:** Brightens quickly (~0.3 s wait) when moving into brighter light and dims patiently (5 s wait + 10 s stability check) so passing shadows are ignored, stopping immediately if the light returns.
- **Learns your preferences:** Adjust the slider or brightness keys while Auto is on and Lux Capacitor remembers your choice at that light level—keeping the curve monotone so brighter rooms never dim the screen.
- **Battery-friendly:** Optional 15% dimming while unplugged (manual adjustments on battery are learned undimmed so plugging back in restores full brightness).
- **Live curve graph:** See the default curve, your learned curve, the current room light ring, and delete individual learned points anytime.

### Keyboard Backlight
- **Automatic dark lighting:** Turns on below your chosen dark threshold (default 10 lux) and off above 2.5× that to prevent flicker.
- **Idle timeout (GNOME):** Optionally fades out Auto's keyboard light after 5 s – 5 min of inactivity and brings it back on your next keystroke or mouse move.
- **Works across laptops:** Discovers `/sys/class/leds/*kbd_backlight` dynamically, scales UPower ranges, and handles Framework's `Fn+Space` (0% / 20% / 50% / 75% / 100%) and EC 99%-cap workaround automatically.

### Works Without a Light Sensor
- **Sun position (automatic fallback):** Uses solar elevation from GNOME Night Light coordinates, your system time zone, or manual latitude/longitude.
- **Webcam mode (opt-in, beta):** Periodically grabs a quick sample in a separate process using V4L2 exposure/gain metadata—never opens while the screen is locked, the lid is closed, or lock/lid state is unconfirmed, and cancels any active capture immediately on lock, lid close, or shutdown.

### Smart & Polite
- **Lock screen safe:** Keeps working while locked so waking up in a dark room never blasts full brightness (Auto switches stay hidden until unlocked).
- **Docked / lid closed:** Releases the light sensor and turns off the keyboard backlight when running with the lid closed, restoring cleanly when opened.
- **Wake & crash recovery:** Systemd sleep hook rebinds Framework's `i2c-FRMW0005:*` sensor and restarts `iio-sensor-proxy` after suspend, plus automatic crash-restart recovery.
- **Clean popups (GNOME):** Optional numeric percentages on brightness, volume, and keyboard OSDs with instant bar tracking.

---

## Compatibility

| Environment | Mode | Status |
| --- | --- | --- |
| **GNOME Shell 50 / 51** (Ubuntu 26.04, Fedora 44/45, Arch, openSUSE) | GNOME Extension | **Hardware-tested** (Framework 13 AMD) |
| **KDE Plasma 6.2+** (Ubuntu, Debian 13, Fedora, Arch, openSUSE) | Background Service (`org.kde.ScreenBrightness`) | **Beta** (hardware-tested on Plasma 6.6) |
| **GNOME 46–49, Cinnamon, Xfce, MATE, Budgie, & others** | Background Service (`systemd-logind`, beta) | **Beta** (CI-verified incl. Ubuntu 24.04 LTS) |
| **Atomic Fedora** (Bazzite, Silverblue, Kinoite) | `rpm-ostree` + `/etc` resume unit | **Beta** (installer-tested) |
| **Non-Framework laptops** (ThinkPad, Dell, ASUS, HP, etc.) | Extension or Service | **Not hardware-tested** (unit-tested) |

- **External monitors (beta, not hardware-tested):** on a PC without a laptop panel, the background service controls monitors through DDC/CI on desktops other than KDE Plasma. Install `ddcutil` from your distribution, turn on **DDC/CI** in the monitor's own menu, and restart. `ddcutil getvcp 10` must work without `sudo`. All monitors follow the same level, and changes made with the first monitor's buttons are learned within about 10 seconds. This doesn't apply to the GNOME 50/51 extension.
- **HDR on GNOME 50/51:** the slider moves the screen in one step shortly after you stop, instead of continuously, because dragging it can [freeze the display](https://gitlab.gnome.org/GNOME/mutter/-/work_items/4107).
- On **GNOME 50/51**, Lux Capacitor runs as a Shell extension.
- On **KDE Plasma** and **all other desktops**, it runs as `lux-capacitor.service` (with an XDG autostart fallback) and adds a **Lux Capacitor** settings app to your application menu. It automatically stays off in GNOME 50/51 sessions so a multi-desktop laptop never runs two controllers.

<details>
<summary>Detailed hardware test history (Framework Laptop 13 AMD Ryzen AI 300)</summary>

- **Ubuntu 26.04.1, GNOME Shell 50:** Verified screen Auto, sensor smoothing & shadow rejection, live curve graph & point removal, wake recovery, docked lid-close/open keyboard handling, lock screen, battery dimming, `Fn+Space` presets, and OSD percentages (v0.2.6 – v0.4.0).
- **Ubuntu 26.04.1, KDE Plasma 6.6:** Verified screen Auto, slider/key learning, keyboard Auto, `Fn+Space`, battery dimming, lock/unlock, and settings app (v0.3.0).
- **Fedora Workstation 44 & 45 (GNOME 50 & 51):** Verified screen/keyboard Auto, Quick Settings, `Fn+Space`, lock/unlock, suspend/resume, and settings window (v0.2.1 – v0.2.5).
- **Automated CI:** Runs unit tests, installer verification, and real package installs across `ubuntu:24.04`, `ubuntu:26.04`, `debian:13`, `fedora:44`, `fedora:45`, `archlinux:latest`, and `opensuse/tumbleweed`. See [TESTING.md](TESTING.md) for full logs.

</details>

---

## Settings

Open **Extensions → Lux Capacitor → Settings** on GNOME 50/51 (or `gnome-extensions prefs lux-capacitor@extensions`), or open **Lux Capacitor** from your application menu on KDE Plasma and other desktops.

### Screen

| Setting | Description | Default |
| --- | --- | --- |
| **Transition speed** | How fast brightness follows light (brighten / dim): **Subtle** (~3 s / 7 s), **Normal** (~1.5 s / 3.5 s), **Fast** (~0.8 s / 2 s). | Normal |
| **Light sensitivity** | How much light must change first: **Low** (~30%), **Normal** (~15%), **High** (~7%). | Normal |
| **Minimum / Maximum brightness** | Bounds for Auto's default curve (0–100%). Manual preferences still apply outside them. | 0% / 100% |
| **Slightly dim on battery** | Reduces Auto brightness to 85% while unplugged. | Off |
| **Learned brightness graph** | Live curve + current light ring + per-point trash buttons + **Reset Learned Screen Brightness**. | — |

### Light Source

| Setting | Description | Default |
| --- | --- | --- |
| **Source** | **Auto** (light sensor if present, else sun position), **Light sensor**, **Sun position**, or **Webcam (beta)**. | Auto |
| **Webcam** | Which webcam to sample when more than one is connected. | Default (`/dev/video0`) |
| **Webcam interval** | Minutes between brief webcam light samples in Webcam mode (1–30). | 5 minutes |
| **Manual location** | Override automatic coordinates (GNOME Night Light or time zone) with manual latitude/longitude. | Off |

### Keyboard & Popups

| Setting | Description | Default |
| --- | --- | --- |
| **Turn off when idle** *(GNOME only)* | Fades out Auto keyboard light after 5 s – 5 min of inactivity; returns on input. | Off |
| **Dark threshold** | Lux below which keyboard Auto turns on (turns off above 2.5× this). | 10 lux |
| **Show percentages** *(GNOME only)* | Shows numeric percentages on brightness, volume, and keyboard popups. | On |

<details>
<summary>Notes on Framework Fn+Space & service-mode differences</summary>

- **Framework `Fn+Space`:** Firmware handles `Fn+Space` directly, so its level may flash briefly (<75 ms, or up to ~0.3 s after 10 s idle) before Lux Capacitor applies the 0/20/50/75/100 step. To avoid a Framework EC quirk where pressing `Fn+Space` from exactly 100% locks the backlight off, Lux Capacitor writes 100% as 99% on `chromeos::kbd_backlight`.
- **Service mode (KDE, Cinnamon, Xfce, GNOME 46–49, etc.):** Exposes **Screen** and **Keyboard** Auto switches at the top of the Settings app. **Turn off when idle** and **Show percentages** are GNOME-extension-only. In generic mode (`systemd-logind`), external brightness changes are learned after holding for 10 seconds while active and unlocked.

</details>

---

## Startup & Recovery

| Event | Behavior |
| --- | --- |
| **Login** | Loads the GNOME extension (GNOME 50/51) or starts `lux-capacitor.service` (other desktops). |
| **Lock / Unlock** | Continues adjusting brightness while locked; hides Auto switches and cancels/blocks webcam captures until unlocked. |
| **Lid closed (docked)** | Releases the light sensor and turns off keyboard backlight until reopened. |
| **Suspend / Resume** | Sleep hook rebinds Framework's `i2c-FRMW0005:*` sensor (if present) and restarts `iio-sensor-proxy`. |
| **Sensor crash** | Systemd drop-in restarts `iio-sensor-proxy` automatically (`Restart=on-failure`, 5 s delay). |

<details>
<summary>Verify your installation</summary>

```sh
gnome-extensions info lux-capacitor@extensions   # GNOME 50/51
systemctl --user status lux-capacitor            # KDE Plasma & other desktops
systemctl show iio-sensor-proxy.service -p ActiveState -p Restart -p RestartUSec -p DropInPaths
if [ -e /run/ostree-booted ]; then
    systemctl is-enabled lux-capacitor-resume.service
else
    test -x /usr/lib/systemd/system-sleep/90-restart-iio-sensor-proxy && echo 'Resume hook installed'
fi
gdbus call --system --dest net.hadess.SensorProxy --object-path /net/hadess/SensorProxy \
  --method org.freedesktop.DBus.Properties.Get net.hadess.SensorProxy HasAmbientLight
```

</details>

---

## Disable and Remove

The easiest way to uninstall everything (extension, background service, and system resume hook) is:

```sh
bash Install-Lux-Capacitor.run --uninstall
```

<details>
<summary>Manual disable / uninstall commands</summary>

**GNOME extension:**
```sh
gnome-extensions disable lux-capacitor@extensions
gnome-extensions uninstall lux-capacitor@extensions
```

**Background service (KDE Plasma & other desktops):**
```sh
systemctl --user disable --now lux-capacitor.service
rm -rf ~/.local/share/lux-capacitor \
       ~/.config/systemd/user/lux-capacitor.service \
       ~/.config/autostart/lux-capacitor-autostart.desktop \
       ~/.local/share/applications/lux-capacitor-settings.desktop
systemctl --user daemon-reload
```

**System resume hook & drop-in (standard distros):**
```sh
sudo rm -f /usr/lib/systemd/system-sleep/90-restart-iio-sensor-proxy
sudo rm -f /usr/lib/systemd/system/iio-sensor-proxy.service.d/50-lux-capacitor-restart.conf
sudo systemctl daemon-reload
```

**System resume unit & drop-in (atomic Fedora / Bazzite / Silverblue):**
```sh
sudo systemctl disable lux-capacitor-resume.service
sudo rm -f /etc/systemd/system/lux-capacitor-resume.service
sudo rm -rf /etc/lux-capacitor
sudo rm -f /etc/systemd/system/iio-sensor-proxy.service.d/50-lux-capacitor-restart.conf
sudo systemctl daemon-reload
```

</details>

---

## Development

Install GJS, Python 3, and GLib tools, then run:

```sh
bash tests/run.sh
python3 build.py
bash dist/Install-Lux-Capacitor.run --check
python3 tests/test-install.py "$PWD/dist/Install-Lux-Capacitor.run"
```

Tests run against mocked hardware, D-Bus, and isolated settings sessions without modifying your system. `build.py` outputs the standalone installer, extension ZIP, and checksums in `dist/`.

## License

Copyright 2026 the Lux Capacitor contributors. Distributed under **GPL-3.0-or-later**. See [LICENSE](LICENSE).
