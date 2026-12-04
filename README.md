# Lux Capacitor

**Automatic screen and keyboard brightness for Linux laptops running GNOME Shell, KDE Plasma, Cinnamon, Xfce, MATE, Budgie, and other desktops on Ubuntu, Debian, Fedora, Arch or openSUSE.** Great lux, no flux.

[Download the latest release](https://github.com/EricGetsIT/lux-capacitor/releases/latest) · [Installation instructions](#install) · [Startup and recovery](#startup-and-recovery) · [Quick Settings screenshots](#quick-settings-controls) · [KDE Plasma & other desktops](#kde-plasma-and-other-desktops)

I built this for my **Framework Laptop 13 (AMD Ryzen AI 300 Series)** and tested it on Ubuntu and Fedora. It handles ambient light sensors, keyboard backlights, and Framework suspend recovery, and also supports other Linux laptops (including laptops without an ambient light sensor via sun-position or opt-in webcam estimates). This is my community project, not an official Framework product.

Lux Capacitor adjusts brightness to ambient light, adds separate screen and keyboard Auto controls, and restores sensor readings after suspend on supported Framework laptops. On GNOME Shell 50 and 51 it runs as a Shell extension; on KDE Plasma 6.2+, older GNOME (46–49), Cinnamon, Xfce, MATE, Budgie, and other desktops it runs as a small background service with its own settings app. Both share the same settings and learned brightness, and both use an optional system resume hook.

**GNOME's built-in Automatic Brightness must stay off while Lux Capacitor is enabled.** The extension turns it off automatically and keeps it off to prevent two controllers from competing. Use the extension's screen Auto switch instead. Disabling the extension restores the previous native setting; if it was already off, it stays off. Turning only the extension's screen Auto switch off does not hand control back to native automatic brightness.

## Compatibility

| System | Validation |
| --- | --- |
| Framework Laptop 13 (AMD Ryzen AI 300 Series), Fedora Workstation 45, GNOME Shell 51 | v0.2.5: I recorded the Keyboard tile, the keyboard slider, Fn+Space and keyboard Auto on my laptop. v0.2.4: I checked screen Auto and learning, the brightness keys, volume, Quick Settings, lock, suspend and resume, and the settings window. The automated checks pass on Fedora 45. |
| Framework Laptop 13 (AMD Ryzen AI 300 Series), Fedora Workstation 44, GNOME Shell 50 | v0.2.1: I recorded keyboard Auto and Fn+Space on my laptop and confirmed them. Earlier versions: screen brightness, keyboard controls, and recovery after suspend. |
| Framework Laptop 13 (AMD Ryzen AI 300 Series), Ubuntu 26.04.1, KDE Plasma 6.6 | v0.3.0 (beta): I checked screen Auto following the light and learning from Plasma's slider and brightness keys, keyboard Auto, Fn+Space, battery dimming, lock and unlock, and the settings app. |
| Framework Laptop 13 (AMD Ryzen AI 300 Series), Ubuntu 26.04.1, GNOME Shell 50 | v0.3.2: covering and uncovering the sensor dimmed after about 4 s, stopped the moment light returned, and brightened about 1.5 s later; the settings window showed the current light and removed single learned points. v0.3.1: after waking with the lid open, the screen held its level while the sensor started up, then eased to the room light instead of dipping. v0.3.0: after the shared code split for KDE, I rechecked screen Auto and learning, the brightness keys, Fn+Space, lock and unlock, and the settings window. v0.2.9: I checked the Show percentages switch on the brightness, volume and keyboard popups. I checked the v0.2.7 keyboard controller on GNOME 50.1. Changing the keyboard level while docked kept the backlight off until I opened the lid. Keyboard Auto resumed on opening, and one Fn+Space press after idle stepped from 20% to 50%. Earlier checks include battery dimming and the lock screen on v0.2.6. |
| Other Framework models | I haven't tested these yet. They need compatible light-sensor and keyboard-backlight interfaces. |
| Debian 13, Ubuntu 24.04 LTS, Arch, openSUSE, and Fedora KDE | Not hardware-tested. The installer supports them, and the automated checks (including real package installs) pass in Ubuntu 24.04, Ubuntu 26.04, Debian 13, Fedora 44/45, Arch, and openSUSE Tumbleweed containers. |
| GNOME 46–49, Cinnamon, Xfce, MATE, Budgie, and other desktops | Beta (standalone service mode using `systemd-logind` backlight control and DRM-connected backlight discovery). |
| Other Linux laptops (ThinkPad, Dell, ASUS, HP, etc.) | Not hardware-tested. Discovers `/sys/class/leds/*kbd_backlight` dynamically, scales UPower keyboard ranges, and falls back to sun position (or opt-in webcam) when no hardware ambient light sensor is present. |

I installed this repeatedly on the same Framework laptop while switching between Ubuntu and Fedora, and checked the hardware behavior myself. The automated checks (Ubuntu, Debian, Fedora, Arch and openSUSE containers) test the software, not the physical sensor or suspend. See [TESTING.md](TESTING.md) for what I've checked and what still needs testing.

## Features

- Smooth screen brightness changes and learned manual preferences at observed light levels. Short shadows are ignored: the screen brightens about 1 s after the light rises and dims only after about 3 s of darker light, and a fade stops as soon as the light changes back. Learned preferences never make the screen dimmer as the room gets brighter, and a newer choice replaces a nearby one that contradicts it.
- Small light-sensor fluctuations are ignored, so the screen only moves when the light really changes.
- Learned preferences persist across logins and reboots. Turning screen Auto off resets them to the default curve.
- Separate screen and keyboard Auto controls.
- Works across Linux desktops: GNOME Shell 50/51 extension, KDE Plasma 6.2+ (`org.kde.ScreenBrightness`), and a standalone background service (beta) for GNOME 46–49, Cinnamon, Xfce, MATE, Budgie, and other desktops via `systemd-logind` with DRM-connected backlight discovery, a safe non-zero minimum floor, and XDG autostart support.
- Works on non-Framework laptops too: dynamically discovers `/sys/class/leds/*kbd_backlight`, scales UPower keyboard ranges, adapts GNOME brightness key steps for coarse backlights, and scopes the Framework 99% EC-lock workaround to `chromeos::kbd_backlight`.
- Works even without a hardware ambient light sensor: **Auto** falls back to solar elevation (using GNOME Night Light coordinates, your system time zone, or manual latitude/longitude), or you can opt into periodic **Webcam (beta)** light sampling with V4L2 exposure/gain reading (automatically skipped while the screen is locked or the lid is closed).
- Beta installer support for atomic Fedora derivatives (Bazzite, Silverblue, Kinoite) via `rpm-ostree` and `/etc/systemd/system/lux-capacitor-resume.service`.
- Keeps working on the lock screen, so waking the laptop in a dark room never lights the screen up at full brightness. The Auto switches are hidden until you unlock.
- Knows when the lid is closed. When the laptop keeps running with the lid shut (for example, docked to an external monitor), it releases the light sensor, which would otherwise read the darkness under the lid, and turns the keyboard light off. While docked, the keyboard slider and tile let you choose the level to apply when you open the lid.
- A settings window (Extensions app → Lux Capacitor → Settings on GNOME 50/51, or **Lux Capacitor** from the app menu on other desktops) with transition speed, light sensitivity, minimum and maximum Auto brightness, slight dimming on battery, a live learned-curve graph with removable learned points, light-source controls, and reset buttons.
- Keyboard settings: turn the light off after a chosen idle time (only when Auto turned it on), and the light level below which keyboard Auto lights the keyboard. Fn+Space and the keyboard slider still switch to a manual level and turn keyboard Auto off.
- Fn+Space steps through 0%, 20%, 50%, 75%, and 100%, and turns keyboard Auto off. The laptop's firmware handles Fn+Space itself with its own levels, so its level can flash for a moment (under about 75 ms) before Lux Capacitor sets the step. After 10 seconds without input or a keyboard light change, Lux Capacitor checks the keyboard less often to save power, so the first press after that can flash for up to about 0.3 s.
- Numeric brightness and volume displays (can be turned off in Settings), with brightness and volume OSD bars updating immediately as the Quick Settings sliders move.
- Desktop idle dimming preserves keyboard Auto and is ignored by KDE screen learning.
- Resume recovery reinitializes the Framework `i2c-FRMW0005:*` sensor and restarts `iio-sensor-proxy`. On other hardware the hook only restarts the sensor service, and installation succeeds even when no IIO sensor is present.

## Quick Settings controls

These screenshots are from my Framework laptop on Ubuntu. Click the arrow beside the screen brightness slider to show screen Auto Brightness, or the arrow beside the Keyboard tile to show keyboard Auto Brightness and its slider. Each Auto switch works independently.

<p>
  <img src="screenshots/screen-auto.png" alt="GNOME Quick Settings with screen Auto Brightness enabled" width="360">
  <img src="screenshots/keyboard-auto.png" alt="GNOME Quick Settings with keyboard Auto Brightness enabled and the keyboard currently at 0 percent" width="360">
</p>

Keyboard Auto can leave the backlight at 0% when the room is bright enough. The screenshots show the controls; the keyboard percentage reflects the current backlight level.

## KDE Plasma and other desktops

On KDE Plasma 6.2+, older GNOME (46–49), Cinnamon, Xfce, MATE, Budgie, and other desktops, Lux Capacitor runs as the systemd user service `lux-capacitor.service` (with an XDG autostart fallback for desktops that don't activate `graphical-session.target`). It skips starting when GNOME Shell 50 or 51 is active, so a laptop with both GNOME and another desktop never runs two controllers.

- **On KDE Plasma:** sets brightness through Plasma's `org.kde.ScreenBrightness` service so Plasma's slider, keys, and popups stay in step, and ignores PowerDevil's idle dimming (`DimDisplay`).
- **On other desktops (generic mode, beta):** picks the active DRM-connected backlight in `/sys/class/backlight/`, keeps a safe non-zero minimum floor so 0% never turns the panel off, writes via `systemd-logind` without root, and learns manual brightness changes that hold for 10 seconds while active and unlocked. On GNOME 46–49 it also turns off GNOME's built-in automatic brightness while running and restores it on stop.

Open **Lux Capacitor** from the application menu to change settings. It has the same options as on GNOME, plus **Screen** and **Keyboard** Auto switches. Two GNOME-extension-only options are not available in service mode: **Turn off when idle** and **Show percentages**.

<p>
  <img src="screenshots/settings-kde.png" alt="Lux Capacitor settings app in service mode with Screen and Keyboard Auto switches, screen options, live learned brightness graph with removable points, light source options, and keyboard options" width="420">
</p>

## Settings

On GNOME, open Extensions, then Lux Capacitor → Settings, or run `gnome-extensions prefs lux-capacitor@extensions`. On Plasma, open **Lux Capacitor** from the application menu. This screenshot uses two example adjustments in the graph.

<p>
  <img src="screenshots/settings-window.png" alt="Lux Capacitor settings window on GNOME with screen options, live learned brightness graph with removable points, light source options, keyboard options and popup options" width="420">
</p>

### Screen

| Setting | What it does | Default |
| --- | --- | --- |
| Transition speed | How quickly the screen follows a change in light. Brightening is always quicker than dimming. **Normal** settles in about 2 s when brightening and about 3.5 s when dimming; **Subtle** takes twice as long (about 4 s and 7 s); **Fast** takes half as long (about 1 s and 2 s). Fades start and end gently and look even at low brightness. Affects the screen only. | Normal |
| Light sensitivity | How much the light must change before the screen moves, so small sensor fluctuations are ignored: about 30% (**Low**), 15% (**Normal**), or 7% (**High**). A change must also last: about 1 s to brighten and 3 s to dim, and dimming needs a 1.5× larger change. | Normal |
| Minimum brightness | Lower limit for Auto's default curve, in percent. Brightness you set yourself is still used exactly, even below it. Raising it above the maximum moves the maximum up too. | 0% |
| Maximum brightness | Upper limit for Auto's default curve, in percent. Brightness you set yourself is still used exactly, even above it. Lowering it below the minimum moves the minimum down too. | 100% |
| Slightly dim on battery | While unplugged, Auto brightness is reduced to 85%. Brightness you set on battery is learned without that reduction, so plugging in brings back your full level. | Off |
| Learned brightness graph | Light level in lux across (log scale, 1 to 1000+), brightness up. The dashed line is the default curve within your limits, the solid line is what Auto actually uses, and each dot is one of your adjustments. A ring marks the current light and Auto's brightness for it. Below the graph, each learned point can be removed on its own. | — |
| Reset Learned Screen Brightness | Forgets all your adjustments and returns to the default curve. Turning screen Auto off in Quick Settings does the same. | — |

To teach screen Auto, keep it on and move the brightness slider or press the brightness keys. Auto remembers that level for the current light, keeps following the light, and never makes the screen dimmer as the room gets brighter.

### Light source

| Setting | What it does | Default |
| --- | --- | --- |
| Source | Choose **Auto** (ambient light sensor when available, otherwise sun position), **Ambient light sensor**, **Sun position**, or **Webcam (beta)**. Works on laptops and PCs with no hardware light sensor. | Auto |
| Webcam interval | Minutes between brief webcam light samples in Webcam mode (1–30). Briefly triggers the camera indicator light and falls back to sun position if the camera is busy or unavailable. | 5 minutes |
| Manual location | Override the automatic location (GNOME Night Light coordinates or system time zone) with manual latitude and longitude for sun-based brightness. | Off |

### Keyboard

| Setting | What it does | Default |
| --- | --- | --- |
| Turn off when idle | When keyboard Auto has the light on and you stop typing and using the mouse for this long (5 s, 10 s, 30 s, 1 min, or 5 min), the light fades out, and it comes back on your next input. It needs keyboard Auto on and never changes a level you set yourself. | Off |
| Dark threshold | Keyboard Auto turns the light on when the room is darker than this many lux, and off again once it is 2.5 times brighter (25 lux by default); the gap prevents flickering. The keyboard brightness curve scales with it. | 10 lux |
| Reset Keyboard Settings | Sets the idle timeout back to Off and the dark threshold back to 10 lux. | — |

### Popups

| Setting | What it does | Default |
| --- | --- | --- |
| Show percentages | Adds the level as a number to the brightness, volume and keyboard popups. Turn it off to keep GNOME's popups without numbers; the bars still follow the sliders immediately. | On |

Fn+Space steps through 0%, 20%, 50%, 75%, and 100%. Fn+Space, the Quick Settings keyboard slider, and the Keyboard tile all set a manual level and turn keyboard Auto off; turn it back on with the Auto switch in Quick Settings. Clicking the Keyboard tile turns the light off, or back on at the last level you chose (100% until you choose one). The screen and keyboard Auto switches are independent.

The Framework firmware locks the keyboard light off when Fn+Space turns it off from exactly 100%: until the next Fn+Space press it overrides every other change. Lux Capacitor therefore sets 100% as 99%, which looks the same, so the lock doesn't happen. If you press Fn+Space twice very quickly from 75%, the firmware can still reach 100% and lock before Lux Capacitor corrects it; the keyboard then shows as off, and one more Fn+Space press turns it back on.

## Install

Download `Install-Lux-Capacitor.run` (named `Install-Auto-Brightness.run` in releases up to 0.2.5) from the [latest release](https://github.com/EricGetsIT/lux-capacitor/releases/latest), then run it as your normal desktop user:

```sh
bash Install-Lux-Capacitor.run --check
bash Install-Lux-Capacitor.run
```

The installer detects GNOME Shell 50 or 51 (extension), KDE Plasma 6.2+ (service), and GNOME 46–49 or other graphical desktops (service in generic mode, beta), and sets up Lux Capacitor for each one it finds. It installs dependencies with apt on Ubuntu and Debian, dnf on Fedora, pacman on Arch, or zypper on openSUSE (derivatives such as Linux Mint, Bazzite, or EndeavourOS are recognized), and requests sudo to install the system resume hook and sensor-service restart policy. Log out and back in afterward. Both Auto controls start enabled on a fresh installation. The installer preserves existing brightness settings.

The installer has beta support for atomic Fedora derivatives such as Bazzite, Silverblue and Kinoite, where it layers missing packages with `rpm-ostree` and asks you to reboot and run it again.

From a source checkout, run `bash install.sh` instead.

The installer preserves GNOME’s master extensions switch. If you turned it off, turn it on in the Extensions app when you’re ready to use Lux Capacitor and your other enabled extensions.

To install just the GNOME extension, run `gnome-extensions install --force <file>.shell-extension.zip`, log out and back in, then run `gnome-extensions enable lux-capacitor@extensions`. With the ZIP, you manage dependencies, sleep recovery and the sensor-service restart policy yourself.

Since 0.2.2 the extension ID is `lux-capacitor@extensions`. The installer removes copies installed under earlier IDs (after backing them up) so two brightness controllers never run at once. Since 0.2.6 the settings and installation backups are stored under the name `lux-capacitor` instead of `adaptive-brightness`; settings from earlier releases are moved over the first time the new version is installed or enabled. If you install the ZIP by hand instead, uninstall the previous version first.

## Startup and recovery

| Event | What the full installation does |
| --- | --- |
| Boot and login | The distribution starts `iio-sensor-proxy` when it detects compatible hardware. GNOME loads Lux Capacitor at login when user extensions are enabled; Plasma starts `lux-capacitor.service`. Lux Capacitor claims the light sensor when screen or keyboard Auto needs it. |
| Lock and unlock | The extension runs in GNOME’s lock-screen session, and the Plasma service keeps running while locked. Auto continues following the light, and on GNOME the settings switches return on unlock. |
| Lid closed while docked | The extension releases the sensor and turns off the keyboard light. Opening the lid restores the selected manual level or resumes Auto with a fresh reading. |
| Suspend and resume | After wake, the system sleep hook rebinds the matching Framework sensor if present, then queues a restart of `iio-sensor-proxy`. The extension reconnects when the service returns. |
| Sensor service crash | The installer adds a systemd drop-in with `Restart=on-failure` and a five-second delay. A deliberate service stop stays stopped. An administrator’s overrides and systemd start limits still apply. |

After logging back in, run these as your desktop user:

```sh
gnome-extensions info lux-capacitor@extensions   # GNOME
systemctl --user status lux-capacitor          # Plasma
systemctl show iio-sensor-proxy.service -p ActiveState -p Restart -p RestartUSec -p DropInPaths
if [ -e /run/ostree-booted ]; then
    systemctl is-enabled lux-capacitor-resume.service
else
    test -x /usr/lib/systemd/system-sleep/90-restart-iio-sensor-proxy && echo 'Resume hook installed'
fi
gdbus call --system --dest net.hadess.SensorProxy --object-path /net/hadess/SensorProxy --method org.freedesktop.DBus.Properties.Get net.hadess.SensorProxy HasAmbientLight
```

On a supported laptop with the full install, look for an active extension and sensor service, `Restart=on-failure`, a five-second delay, the project’s drop-in, and a `true` sensor result. To check wake recovery, suspend normally, wake the laptop, cover and uncover the sensor with Auto on, and inspect `journalctl -b -u systemd-suspend.service -u lux-capacitor-resume.service -u iio-sensor-proxy.service`. On the tested Framework 13, the sleep hook logs `Reinitialized ambient-light sensor` followed by the device name.

## Disable and remove

On GNOME, disable it using GNOME Extensions, or run:

```sh
gnome-extensions disable lux-capacitor@extensions
```

On Plasma or other service-mode desktops, stop and disable the service, or remove the service files completely:

```sh
systemctl --user disable --now lux-capacitor.service
rm -rf ~/.local/share/lux-capacitor ~/.config/systemd/user/lux-capacitor.service ~/.config/autostart/lux-capacitor-autostart.desktop ~/.local/share/applications/lux-capacitor-settings.desktop
systemctl --user daemon-reload
```

Disabling the extension or the service leaves the system recovery files installed. On atomic systems, disable the resume unit before removing its files.

```sh
sudo systemctl disable lux-capacitor-resume.service
sudo rm /etc/systemd/system/lux-capacitor-resume.service
sudo rm -rf /etc/lux-capacitor
sudo rm -f /etc/systemd/system/iio-sensor-proxy.service.d/50-lux-capacitor-restart.conf
sudo systemctl daemon-reload
```

On other systems, remove the sleep hook and drop-in.

```sh
sudo rm /usr/lib/systemd/system-sleep/90-restart-iio-sensor-proxy
sudo rm -f /usr/lib/systemd/system/iio-sensor-proxy.service.d/50-lux-capacitor-restart.conf
sudo systemctl daemon-reload
```

Remove the extension through GNOME Extensions or `gnome-extensions uninstall lux-capacitor@extensions`. Disable it first. Installation backups of the previous extension and settings are stored under `~/.local/state/lux-capacitor/`; the installer keeps the five most recent. Disabling does not restore the volume step; its previous value is in the backup's `desktop-settings.json`.

## Development

Install GJS, Python 3, and GLib tools, then run:

```sh
bash tests/run.sh
python3 build.py
bash dist/Install-Lux-Capacitor.run --check
python3 tests/test-install.py "$PWD/dist/Install-Lux-Capacitor.run"
```

Tests mock the keyboard, Quick Settings and Plasma brightness objects; they do not write hardware brightness or install anything. The install test runs the installer in a private settings session with package installation and root actions mocked. The build produces a standalone installer, an extension ZIP, and checksums in `dist/`.

## License

Copyright 2026 the Lux Capacitor contributors. Distributed under GPL-3.0-or-later. You may use, modify, and redistribute it under those terms. See [LICENSE](LICENSE).

