# Release validation

## Hardware reports

The v0.1.0 release used the Auto Brightness version 7 code I installed on my Framework laptop. Version 0.1.1 adds volume OSD feedback when moving the Quick Settings slider; Version 0.1.2 removes the 100 ms OSD level animation for brightness and volume, so their bars follow rapid slider reversals immediately. Screen and keyboard brightness control behavior is unchanged.

Version 0.1.3 changes screen Auto only. Learned preferences can no longer make the screen dimmer in brighter light, a newer preference replaces a nearby contradicting one, and contradictions stored by earlier versions are cleaned up on load. Light changes under about 15% no longer re-target the screen, and a slider drag saves its preference once, 500 ms after the drag settles (or immediately when the screen locks). Keyboard behavior is unchanged. I haven't recorded hardware checks for 0.1.3 yet.

Version 0.2.0 adds a settings window. Screen options are transition speed, light sensitivity, minimum and maximum Auto brightness, slight dimming on battery, a learned-curve graph, and a reset for learned brightness. Keyboard options are an idle timeout (it only turns off light that Auto turned on) and the dark threshold, with a reset. Every default matches 0.1.3 behavior. Manual keyboard control is unchanged.

Version 0.2.1 fixes keyboard problems I found while testing 0.2.0. Every Fn+Space press advances exactly one of the 0/20/50/75/100 steps and turns keyboard Auto off, even during an Auto fade. Keyboard Auto fades finish instead of lingering at a few percent. The keyboard level is checked every 50 ms instead of 200 ms, which shortens the brief flash of the firmware's own level between steps.

On 2026-10-21 I tested 0.2.0 and 0.2.1 on my Framework Laptop 13 with Fedora Workstation 44 and GNOME Shell 50.6, recording the keyboard level, the extension's writes, and key events while I used it:

- Fn+Space never reaches the OS as a key event. The firmware handles it and cycles 0 → 20 → 75 → 100 → 0 by itself, and the extension then sets its step.
- With 0.2.1, six full Fn+Space cycles, including presses about 0.3 s apart, each gave exactly one step in order. The 50 ms check was added after this recording.
- Keyboard Auto lit the keyboard when I covered the light sensor and faded it out when I uncovered it.

Version 0.2.3 adds GNOME Shell 51 (Fedora 45). GNOME 51 refused to load 0.2.2 only because its metadata listed GNOME 50; no code changes were needed. I checked GNOME 51's own code for every internal the extension relies on (the brightness manager, the Quick Settings brightness, keyboard and volume items, the on-screen display, the idle monitor, and the settings window base class) and the system services it uses (iio-sensor-proxy, UPower and settings-daemon keyboard brightness). All are unchanged. GNOME 51 newly remembers manual brightness per monitor across logins, which does not conflict, because the extension sets the brightness itself once it starts. The automated checks also run in a Fedora 45 container, and I ran them locally on Fedora 45 with GJS 1.90 and libadwaita 1.10.

Version 0.2.4 simplifies the code without changing behavior: repeated code now shares helpers, and the screen and keyboard curves share one calculation. The keyboard hotkey and fade logic is unchanged. Before release, the old and new code gave the same screen brightness, keyboard levels, settings window behavior, and restored GNOME functions. On 2026-10-23 I tested 0.2.4 on my Framework Laptop 13 with Fedora Workstation 45 and GNOME Shell 51.0, and everything worked as before: screen Auto following the light sensor, learning from the screen slider, 5% brightness key steps with numeric popups, the numeric volume popup, Fn+Space stepping through 0, 20, 50, 75 and 100 and turning keyboard Auto off, keyboard Auto fades, both Quick Settings Auto switches and the keyboard slider, lock and unlock, suspend and resume, and the settings window graph, options and reset buttons.

Version 0.2.5 fixes the Keyboard tile, which turned keyboard Auto off without lighting the keyboard. On 2026-10-23 I recorded the keyboard level every 20 ms together with the settings daemon, UPower and setting changes on my Framework Laptop 13 (Fedora Workstation 45, GNOME Shell 51.0, BIOS 04.02), and tested the firmware directly with the extension disabled:

- When Fn+Space turns the light off from exactly 100%, the firmware locks it off. Until the next Fn+Space press it puts the light back off within about 25–200 ms after every write, whether through the settings daemon, UPower or logind, and with the Framework Control service stopped. The kernel driver only passes the level through, so this happens in the firmware.
- The same press from 99% turns the light off without locking, and a software write of 0 never locks. Lux Capacitor now writes 100% as 99%.
- The Keyboard tile wrote 100% directly, bypassing Lux Capacitor, and the extension kept showing the light as on when the firmware put it back off. The tile now goes through Lux Capacitor like Fn+Space and the slider, turns the light back on at the last level chosen, and the display follows the real level if the firmware overrides a write.

With 0.2.5 installed, the tile turned the light on after keyboard Auto, after Fn+Space had turned it off, and off and on repeatedly. The slider at 100% and at a middle level stayed lit, Fn+Space still gave one step per press, and the recording showed no overridden writes and no write of exactly 100%.

On 2026-10-23 I also tested the keyboard idle timeout with 0.2.5 (30 seconds, sensor covered so keyboard Auto lit the keyboard at about 55%). The light faded out 30 seconds after my last input, came back when I pressed Shift, and faded out again when I uncovered the sensor.

Dimming on battery doesn't work in 0.2.5 ([issue #6](https://github.com/EricGetsIT/lux-capacitor/issues/6)). Screen Auto used the same brightness on battery as on AC, including right after restarting the extension on battery. The screen does look dimmer on battery, but that comes from AMD panel power savings, which Fedora's battery power profile turns on.

Version 0.2.6 fixes this. The cause was in the code: a screen fade whose 100 ms steps were smaller than 0.3% repeated the same skipped step and never moved, which at Normal speed stopped any dimming of less than about 7.6%, including the 15% battery reduction at ordinary indoor light. On 2026-11-16 I installed the fix on my Framework Laptop 13 (Ubuntu 26.04.1, GNOME Shell 50.1) with Slightly dim on battery turned on, and the screen got dimmer when I unplugged the charger. On battery at 163 lux the requested backlight (`amdgpu_bl1/brightness` ÷ 65535) was 0.56; the curve gives 0.63 without the reduction and 0.54 with it. That was a single reading, not a recording of unplugging and plugging in. The same installation moved my settings and installation backups from the name `adaptive-brightness` to `lux-capacitor`; all settings were at their defaults, so it didn't show a changed value surviving the move. Version 0.2.6 also slows keyboard polling from 50 ms to 250 ms after 10 seconds without input or a keyboard light change, so the first Fn+Space press after that can show the firmware's level for longer.

Version 0.2.6 keeps Lux Capacitor running on the lock screen. Earlier versions declared no session modes, so GNOME disabled the extension every time the screen locked, including on suspend. Disabling handed brightness back to GNOME's own automatic brightness and reset its slider to the middle, so at night the lock screen came up at full brightness. The extension now also runs in GNOME's lock-screen mode: screen and keyboard Auto and the Fn+Space handling keep working while locked, and the Quick Settings Auto switches are hidden until you unlock. On 2026-10-29 I locked my Framework Laptop 13 (Fedora Workstation 45, GNOME Shell 51.0) with the sensor covered, and the lock screen stayed at the dim Auto level instead of jumping to full brightness. On 2026-11-16 I repeated the lock test with 0.2.6 on Ubuntu 26.04.1 (GNOME Shell 50.1): the brightness kept following the light while locked and did not jump on locking or unlocking.

Version 0.2.6 also watches the lid through UPower. With logind's default settings the laptop suspends when the lid closes, but when docked to an external monitor it keeps running, and the light sensor next to the webcam then reads the darkness under the lid. While the lid is closed, Lux Capacitor now releases the sensor, stops adjusting the built-in screen, and turns the keyboard light off without changing the Auto settings. Opening the lid reclaims the sensor, and its first reading retargets the screen and keyboard; a manual keyboard level comes back.

On 2026-11-23 I tested both docked keyboard cases on my Framework Laptop 13 (AMD Ryzen AI 300 Series) with Ubuntu 26.04.1 and GNOME Shell 50.1, using the keyboard controller from commit `e16c7fd`. With the lid closed, the keyboard stayed off while I changed the manual level in Quick Settings. Opening the lid applied the selected level. In a separate close/open cycle with keyboard Auto enabled, the backlight resumed following ambient light after I opened the lid. With the lid open and the keyboard backlight at 20%, I left the laptop idle for 10 seconds and pressed Fn+Space once. The backlight settled at 50%.

On 2026-11-24, on the same laptop (Ubuntu 26.04.1, GNOME Shell 50.1), turning off **Show percentages** removed the numbers from the brightness, volume and keyboard popups, and their bars still followed the sliders.

Version 0.3.0 adds KDE Plasma 6.2+ as a background service that shares the GNOME extension's screen and keyboard logic. On 2026-11-24 I tested it on the same laptop with Ubuntu 26.04.1 and KDE Plasma 6.6.7 (Wayland), installed next to GNOME. The service started only in the Plasma session. Screen Auto followed the light when I covered and uncovered the sensor, and it learned from Plasma's brightness slider and keys. Keyboard Auto lit the keyboard in the dark, and Fn+Space stepped through the presets and turned keyboard Auto off. Battery dimming worked when I unplugged, the service kept working across lock and unlock, and the settings app's options and Auto switches worked. On battery at 209 lux, the screen was at 0.561, which matches the curve with my one learned adjustment and the 85% battery reduction. Not checked yet on Plasma: suspend and resume, and the lid closed while docked. The keyboard idle timeout isn't available on Plasma, because Plasma on Wayland doesn't report idle time to apps. In that test the service used about 3% of one CPU core, mostly from reading the keyboard level every 50 ms; it now reads every 250 ms after 10 seconds without a keyboard light change, which measured about a fifth of the cost in isolation.

On the same day I rechecked GNOME Shell 50.1 with the 0.3.0 code, which moved the shared screen logic out of the extension. Screen Auto matched the expected brightness (0.396 against 0.395 at 205 lux on battery), learned from the slider and brightness keys, and Fn+Space, lock and unlock and the settings window worked. The KDE service correctly stayed off in the GNOME session.

My other Ubuntu 0.2.x hardware checks covered battery dimming, settings migration, and the lock screen with 0.2.6.

I used the same Framework Laptop 13 (AMD Ryzen AI 300 Series) for Fedora Workstation 45 (GNOME Shell 51.0), Fedora Workstation 44 (GNOME Shell 50.6), and Ubuntu 26.04.1 (GNOME Shell 50.1). I haven't tested other Framework models. On Fedora Workstation 44 I confirmed the following on 2026-10-11:

- Screen brightness responds to covering and uncovering the light sensor.
- Keyboard automatic and manual brightness controls work.
- Screen and keyboard behavior continue after suspend/resume.

I've installed this same version 7 code multiple times on this Framework laptop while switching between Ubuntu and Fedora. Those repeated installations and hardware checks, together with the automated installer checks below, are the basis for the stable v0.1.0 release. The installer requires and checks GNOME Shell 50; I haven't recorded the exact Shell version from that Fedora session.

## Automated checks

For v0.2.8, systemd restarted a temporary failing user service after five seconds with the packaged restart settings. It stayed stopped when stopped deliberately. On the Ubuntu Framework 13, the installed sensor service reported an ambient-light sensor, and the system sleep journal recorded the Framework sensor rebind on multiple real wakes. The temporary service test exercised the crash policy independently of the laptop’s live sensor.

The software checks exercise a sensor service disappearing and returning, including a late reply from its previous instance. The sleep-hook test uses a temporary driver directory and simulated systemctl calls to cover pre-sleep, wake with and without a Framework device, and failure recovery. CI installs the system files inside each disposable distro container and verifies the installed paths and the order of the service-manager calls.

`bash tests/run.sh` compiles the schema in a temporary directory, validates JavaScript syntax, checks the brightness policy (including that learned preferences never dim the screen in brighter light and stay exact at their own light level), and runs keyboard and screen regressions against mocks. Screen regressions cover the sensor-noise dead zone, saving a slider drag once, resetting preferences when Auto is turned off, saving on lock, and cleaning up stored contradictions. These cover preset remapping, duplicate firmware signals, manual takeover, sensor response, idle dimming, stale hardware reads, and numeric UI feedback, and volume slider OSD feedback with backend synchronization and disable/re-enable cleanup. OSD regressions also cover rapid level reversals, multiple monitors, amplified volume, and preservation of unrelated OSD animations.

The GitHub workflow runs the software checks in Ubuntu 26.04, Fedora 44, Fedora 45, Debian 13, Arch and openSUSE Tumbleweed containers, and installs every package the installer can request with each distribution's real package manager, so a renamed package fails the check. Container checks cannot verify real light sensors, physical hotkeys, or suspend/resume. All three container jobs passed in [this GitHub Actions run](https://github.com/EricGetsIT/lux-capacitor/actions/runs/40059011732).

`tests/test-install.py` also checks GNOME-version rejection, fresh installation defaults, and upgrade preservation of settings and backups in an isolated environment. It uses real schemas and settings storage, with package installation, system changes, and live Shell activation mocked. These installer checks passed in all three containers. I also ran them against the downloaded v0.1.0 installer and verified its published checksums on Ubuntu.

The Quick Settings screenshots in the README show both Auto switches enabled on my Ubuntu installation. They document the interface, not a clean-install or suspend test.

## Clean-install checklist

This is the checklist I use for a clean-install hardware test on each supported distribution:

1. Record `cat /etc/os-release`, `gnome-shell --version` or `plasmashell --version`, and the laptop model.
2. Verify the installer with `bash Install-Lux-Capacitor.run --check`.
3. Install as the desktop user, log out and back in, and confirm the extension is enabled (GNOME) or `systemctl --user status lux-capacitor` is active (Plasma).
4. Cover/uncover the sensor in several lighting conditions. Check smooth screen updates and numeric feedback.
5. Adjust the screen slider in dim light, then move to brighter light and confirm the screen never gets dimmer. Confirm stored preferences survive login, and that toggling screen Auto off resets them.
6. Toggle keyboard Auto. Test hotkeys, including quick presses, and the manual 0/20/50/75/100 presets.
7. Let the desktop idle-dim, then resume activity. Confirm keyboard Auto stays enabled.
8. Suspend/resume, including one long suspend. Repeat steps 4–6.
9. Disable and enable the extension. Check that native GNOME controls work while disabled.
10. Open the settings window. Change each option and confirm the screen and keyboard respond; reset learned brightness and the keyboard settings. With an idle timeout set, stop typing in the dark and confirm the keyboard light fades out and returns on input, and that Fn+Space still advances exactly one preset.
11. Inspect `journalctl --user -b` for extension errors and `systemctl status iio-sensor-proxy` for sensor errors.
12. With an external monitor attached and the laptop awake, close the lid and adjust the keyboard slider and tile. Confirm the keyboard stays off while closed and restores the last selected level on opening. For a second close/open cycle, leave keyboard Auto on and confirm it responds to the first fresh light reading.
13. On Plasma, open Lux Capacitor from the application menu, switch screen and keyboard Auto off and on, and confirm the service follows. Log into GNOME on the same laptop if it has both, and confirm the same settings and learned brightness are used there.

Version 0.3.1 fixes the screen dimming for a few seconds after opening the lid. The restarted light sensor service reports 0 lux until its first real sample, and screen Auto treated that as darkness. On 2026-12-04, on the same laptop with GNOME Shell 50.1, I recorded the sensor and backlight every 0.2 s across one suspend and resume. The sensor read 0 for about 1.8 s after the lid opened; the backlight stayed at 58906 during that time, then faded to the level for the first real reading (472 lux). Before the fix, the same recording showed the backlight falling from 26439 to 17754 during the 0 readings and recovering about 3.5 s later.
