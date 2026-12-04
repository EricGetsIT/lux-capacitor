# Lux Capacitor 0.4.0 plan: a standalone service for any desktop

Status on 2026-12-04, when work moved from Claude Code to Antigravity:

- **Done on this branch:** step 4b's atomic-distribution support (Bazzite, Fedora Silverblue/Kinoite): `ID_LIKE=fedora` detection, `rpm-ostree` layering with a reboot stop, and `/etc` paths plus `lux-capacitor-resume.service` for sleep recovery, with installer tests. Main is merged in up to 0.3.2.
- **Not started:** steps 1–3, 4, 5, 5b and 6. Step 1 (live checks in Cinnamon) is on hold; Cinnamon is not installed on the test laptop.
- **Confirmed already (step 1):** a systemd user service can set brightness through logind without root (details below).
- **Released since this plan was written:** 0.3.1 (ignore the sensor's start-up 0 after resume) and 0.3.2 (sensor smoothing, smoother fades, live graph marker and removable learned points).

## Context
Two Reddit users asked for Lux Capacitor to work without GNOME. ka_nahl uses KDE or Cinnamon on a Framework 13 with a Ryzen 7 7840U; Amazing-Drink7174 asked for a standalone daemon for other desktops. KDE already works in 0.3.0 as a background service, so the gap is Cinnamon, Xfce, MATE, Budgie and the rest.

The goal is to make the existing background service work on **any desktop that isn't GNOME**, while GNOME (extension) and Plasma behave exactly as they do now. You chose:
- **Desktops:** every non-GNOME, non-Plasma desktop uses a generic mode, labelled beta, with Cinnamon named as the tested one.
- **Testing:** install Cinnamon on your laptop for a test session, then remove it again, as with Plasma.

Further choices:
- **Changes the service didn't make:** the service follows them right away, but learns one as your preference only if it holds for 10 seconds while you're active, so idle dimming is never learned.
- **Older GNOME (46–49, for example Ubuntu 24.04 LTS and Debian 13):** covered by the service in generic mode, as beta.
- **File names:** renamed so they match what they do.
- **Release:** a normal 0.4.0 release, with the new desktops marked beta.

Everything goes on one `any-desktop` branch, with one PR at the end and release 0.4.0.

## What stays the same
- The GNOME extension: no code changes.
- Plasma: same screen backend (`kdeScreenBackend.js`), same keyboard backend, same settings app. Only the service's start condition and file names change.
- Settings, learned brightness and backups: shared and kept as they are.

## Step 1: confirm the generic approach on your laptop, in Cinnamon
You install Cinnamon (`sudo apt install cinnamon-desktop-environment`, keep **gdm3**), log into it, and I check live, before any code is written:
1. **Setting brightness without root:** can a systemd user service set brightness through logind? The call is `org.freedesktop.login1.Session.SetBrightness("backlight", "amdgpu_bl1", value)` on the session found via `/org/freedesktop/login1/user/self` → `Display`. I'd test it with a ±1 nudge, which isn't visible.
2. **Slider sync:** does Cinnamon's brightness slider and popup follow a change made that way?
3. **Telling your changes from the desktop's own:** what happens when Cinnamon dims the screen on idle or lock? Does logind's `IdleHint` turn on, and does `org.freedesktop.ScreenSaver` report idle time or active state? This decides how the service avoids learning or fighting idle dimming.
4. **Hardware:** the light sensor and keyboard (UPower) work the same as in GNOME and Plasma (expected).

The answers go into this plan before step 2.

**Already confirmed in GNOME (2026-11-24):**
- A systemd user service (`systemd-run --user`) can set brightness through logind on the session from `user/self` → `Display` (`/org/freedesktop/login1/session/_325`), without root: a +1 nudge and restore both took effect.
- The backlight is `amdgpu_bl1`, type `raw`, max 65535.
- `actual_brightness` differs from `brightness` (26795 against 14081), because AMD panel power savings changes the real level. So the backend must read `brightness`, which is what was requested.

## Step 2: the generic screen backend
- **New `lux-capacitor@extensions/genericScreenBackend.js`**, with the same interface as `kdeScreenBackend.js` (`value`, `stepSize`, `setSilently`, `start(screen)`, `stop()`):
  - **Display:** the backlight in `/sys/class/backlight/`, preferring type `firmware`, then `platform`, then `raw` (the same order systemd uses).
  - **Reading:** `brightness` / `max_brightness`, read about once a second (a cheap synchronous read in the service process).
  - **Writing:** logind `SetBrightness`, skipped when the value wouldn't change.
  - **Learning:** a level the service didn't write is followed at once: Auto pauses instead of fighting it. It is learned as your preference (`screen.onUserChange()`) only if it holds for 10 seconds and you're not idle or locked. Idleness comes from whichever signal step 1 shows is reliable (logind `IdleHint` or `org.freedesktop.ScreenSaver`). Without one, the 10-second hold alone decides, and nothing is learned while the screen is locked.
  - Pure helpers (backlight choice, own-write check, dimming rule) are exported for tests.
- **The service picks its backend at start:** Plasma's `org.kde.ScreenBrightness` if it's on the bus, otherwise generic.

## Step 3: run the service on every desktop except GNOME
- **Renames, so names match what they do:**
  - `kdeDaemon.js` → `daemon.js`
  - `kdeSettings.js` → `settingsApp.js`
  - `kdeSchema.js` → `schema.js`
  - `setup-kde.sh` → `setup-service.sh`
  - `kde/` → `service/`

  The setup script replaces an existing 0.3.0 KDE install in place, so upgrades just work.
- **When the service runs:** instead of "only when `XDG_CURRENT_DESKTOP` contains KDE", it runs **unless GNOME Shell 50 or 51 is running**, where the extension does the job. The check reads `org.gnome.Shell`'s `ShellVersion` property, so:
  - Budgie (whose desktop list includes "GNOME") is covered
  - older GNOME (46–49) is covered
  - a GNOME 50/51 session never runs both
- **Older GNOME:** while the service runs there, it turns GNOME's own automatic brightness (`ambient-enabled`) off and restores it on stop, the same takeover the extension does today.
- **Launcher:** `OnlyShowIn=KDE;` becomes `NotShowIn=GNOME;`.
- **Settings app:** the `{kde: true}` option becomes `{service: true}`, with the same switches and the same hidden options (idle timeout, popup percentages) on every service desktop.

## Step 4: installer
- `install.sh` already detects distro and desktop. Add a third path:
  - GNOME 50/51: extension (as now)
  - Plasma 6.2+: service (as now)
  - **GNOME 46–49, or any other graphical desktop found through `XDG_CURRENT_DESKTOP` or installed session files:** the service, in generic mode
- Refuse only when there is no graphical desktop at all, before changing anything.
- **CI:** add an `ubuntu:24.04` container, so the package names are also checked on the LTS release with GNOME 46.
- `packages.sh`: the service needs `gjs` plus the Adw/Gtk 4 typelibs, which are already in the `kde` lists. Rename those lists to `service`.

## Step 4b: atomic distributions (Bazzite, Fedora Silverblue/Kinoite), beta
ka_nahl asked whether it works on Bazzite KDE, which it doesn't today.
- **Recognize Fedora relatives:** `packages.sh` follows `ID_LIKE=fedora` (Bazzite, Nobara and others) to the dnf lists. Today only `ID=fedora` matches.
- **Detect an atomic system** with `/run/ostree-booted`. There:
  - Check which required packages are already installed (`rpm -q`), and install nothing that's present.
  - If something is missing (likely `gjs` on Bazzite), explain it, ask, and run `sudo rpm-ostree install <missing>`. Then stop with "reboot, then run the installer again", since layered packages only appear after a reboot. Nothing else is changed on that run.
- **Sleep recovery without `/usr`:** `/usr` is read-only there, and systemd reads sleep hooks only from `/usr/lib/systemd/system-sleep/`. Instead, install `lux-capacitor-resume.service` in `/etc/systemd/system/`:
  - `WantedBy`/`After` `suspend.target`, `hibernate.target`, `hybrid-sleep.target` and `suspend-then-hibernate.target`
  - it runs the same recovery script with `post`
  - the script itself goes in `/etc/lux-capacitor/`

  The sensor-restart drop-in already goes under `/usr/lib/systemd/system/...`; on atomic systems it moves to `/etc/systemd/system/iio-sensor-proxy.service.d/`. Non-atomic systems keep exactly today's paths.
- **Uninstall docs** list the atomic paths as well.
- **Tests:** `tests/test-install.py` gets:
  - a Bazzite os-release with `ID_LIKE=fedora`
  - a fake `/run/ostree-booted` through a test override, like `LUX_OS_RELEASE`
  - stubbed `rpm -q` and `rpm-ostree`

  It checks that missing packages are layered and the run stops for a reboot, and that a second run with everything present installs the service and the `/etc` units. `tests/test-resume.py` covers the resume unit's script path.
- **Not covered on hardware:** atomic systems are beta until ka_nahl tries Bazzite.

## Step 5: tests, CI and docs
- **Tests:** the generic backend against a temporary sysfs folder and a mocked logind:
  - backlight choice
  - writes skipped when unchanged
  - your change learned, ours not
  - no learning or fighting while dimmed or locked
  - service start picks KDE or generic

  The unit condition is covered too, and installer cases for Cinnamon, Xfce and Budgie are added to `tests/test-install.py`. All existing GNOME and KDE checks must keep passing unchanged.
- **CI:** besides `ubuntu:24.04`, no new containers. Every distro family already installs the service packages. `tests/test-install.py` adds a GNOME 46 case, which takes the service path.
- **Docs:** the README intro, compatibility table (Cinnamon tested; other desktops beta), a "Other desktops" section with its limits (no idle timeout, sliders on some desktops may lag), install and removal. `TESTING.md` gets the Cinnamon results.

## Step 6: hardware checks, then release
- **On your laptop in Cinnamon:**
  - screen Auto follows the light
  - learns from the slider and brightness keys
  - doesn't learn or fight idle dimming and lock
  - keyboard Auto, Fn+Space
  - battery dimming
  - the settings app
  - CPU use
- **Back in GNOME:** quick recheck that the extension still runs and the service stays off.
- Then you remove Cinnamon (the same exact-package purge as Plasma), I open the PR, merge it after CI, and release **0.4.0**.
- Draft a Reddit reply inviting ka_nahl to try the beta on their 7840U, which also confirms the older model's sensor and keyboard.

## Step 5b: light without a sensor (sun and camera), for PCs and laptops without one
Requested 2026-12-03. Used only when iio-sensor-proxy reports no light sensor (`HasAmbientLight` false), or when the user picks a source in settings. Both feed a **pretend lux value** into the existing controller, so the curve, Auto limits, learning, battery dimming and fades all work unchanged.
- **All of these settings live in Lux Capacitor's own settings window** (the GNOME extension preferences and the service settings app, shared `preferencesPage.js`), in a new "Light source" group: source, camera interval, and location (shown as "from time zone" with optional manual latitude and longitude). Nothing is set in GNOME Settings.
- **New setting `light-source`:** `auto` (default: sensor if present, otherwise sun), `sensor`, `sun`, `camera`.
- **Sun mode:**
  - Compute the sun's elevation from location and time (standard NOAA formula, no dependency), and map it to lux (night about 0, civil twilight rising, full daylight at about 30 degrees elevation or more). Recompute once a minute.
  - Location: GNOME's `night-light-last-coordinates` when valid. On this laptop it holds the unset value (91, 181), so the fallback matters. Otherwise use a coordinate for the system time zone (timedatectl `Timezone`, from the zone1970.tab coordinates). Optional manual latitude and longitude in settings. No location permission needed.
  - Limit: follows the sun, not the room. Learning from the slider still adapts it to the user.
- **Camera mode (opt-in, beta, off by default):**
  - A short helper process (gjs + GStreamer, `pipewiresrc` through the camera portal where available, otherwise `v4l2src`) grabs a few frames every N minutes (default 5, setting 1–30), so the camera light blinks briefly and power stays low. Never inside the GNOME Shell process.
  - Estimate light from the mean frame brightness **and** the exposure the camera's auto-exposure chose (auto-exposure normalizes the picture, so brightness alone is not enough). Discard the first frames while exposure settles.
  - Calibration: this laptop has both the real sensor and the "Laptop Webcam Module (2nd Gen)" (/dev/video0, group video with uaccess), so the camera-to-lux mapping is measured against the real sensor here.
  - Skip a capture when the camera is in use by another app, the privacy switch is off (device missing), the lid is closed or the screen is locked; fall back to sun mode then.
  - Settings window explains the camera light blink and power cost.
- **Tests:** sun elevation against known sunrise and sunset times, time-zone fallback, source selection, and the camera estimate from recorded frames and exposure values.
- **Hardware check:** on this laptop with `light-source` forced to `sun` and `camera`, compare against the real sensor.

## Verification
- **Every step:** `bash tests/run.sh`, `python3 build.py`, `--check` and `tests/test-install.py` pass locally, and CI passes on all six distros.
- **Step 1** answers are recorded before code is written. If logind brightness can't be set from a user service, the plan changes (for example, a small helper started from the session) before going further.
- **Not covered on hardware:** GNOME 46–49 (beta; checked only in CI), Xfce, MATE, Budgie and others (beta), Plasma idle dimming (not tested in 0.3.0 either; the same dimming guard is applied there if step 1's signal also exists on Plasma), and the 7840U model until ka_nahl tries it.
