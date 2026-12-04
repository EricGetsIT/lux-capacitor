// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {advanceBrightness, interpolateLogLux} from './brightnessModel.js';

const BUS_NAME = 'org.gnome.SettingsDaemon.Power';
const OBJECT_PATH = '/org/gnome/SettingsDaemon/Power';
const INTERFACE = 'org.gnome.SettingsDaemon.Power.Keyboard';
const UPOWER_NAME = 'org.freedesktop.UPower';
const UPOWER_KEYBOARD = 'org.freedesktop.UPower.KbdBacklight';
const UPOWER_PATH = '/org/freedesktop/UPower/KbdBacklight';
const LEDS_DIR = '/sys/class/leds';
const FRAMEWORK_LED = 'chromeos::kbd_backlight';
const BACKLIGHT_PATH = `${LEDS_DIR}/${FRAMEWORK_LED}/brightness`;

/** Discover a keyboard backlight LED under sysfs, preferring Framework's if present. */
export function discoverKeyboardBacklight(ledsDir = LEDS_DIR) {
    try {
        const dir = Gio.File.new_for_path(ledsDir);
        const iter = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        const matches = [];
        let info;
        while ((info = iter.next_file(null)) !== null) {
            const name = info.get_name();
            if (name.includes('kbd_backlight'))
                matches.push(name);
        }
        iter.close(null);
        if (!matches.length)
            return null;
        matches.sort((a, b) => (a === FRAMEWORK_LED ? -1 : b === FRAMEWORK_LED ? 1 : a.localeCompare(b)));
        const name = matches[0];
        let maxBrightness = null;
        try {
            const [ok, bytes] = Gio.File.new_for_path(`${ledsDir}/${name}/max_brightness`).load_contents(null);
            if (ok) {
                const parsed = Number(new TextDecoder().decode(bytes).trim());
                if (Number.isInteger(parsed) && parsed > 0)
                    maxBrightness = parsed;
            }
        } catch {
            // Optional; UPower or GNOME will supply the range.
        }
        return {
            name,
            path: `${ledsDir}/${name}/brightness`,
            maxBrightness,
            isFramework: name === FRAMEWORK_LED,
        };
    } catch {
        return null;
    }
}

const KEYBOARD_XML = `
<node>
  <interface name="org.gnome.SettingsDaemon.Power.Keyboard">
    <property name="Brightness" type="i" access="readwrite"/>
    <property name="Steps" type="i" access="read"/>
    <signal name="BrightnessChanged">
      <arg name="brightness" type="i"/>
      <arg name="source" type="s"/>
    </signal>
  </interface>
</node>`;
const KeyboardProxy = Gio.DBusProxy.makeProxyWrapper(KEYBOARD_XML);

const UPowerKeyboardProxy = Gio.DBusProxy.makeProxyWrapper(`
<node>
  <interface name="${UPOWER_KEYBOARD}">
    <method name="GetBrightness"><arg type="i" direction="out"/></method>
    <method name="GetMaxBrightness"><arg type="i" direction="out"/></method>
    <method name="SetBrightness"><arg type="i" direction="in"/></method>
  </interface>
</node>`);

function rawBrightness(level, max, cap = true) {
    return Math.round(toHardware(level, cap) * max / 100);
}

function scaledLevel(raw, max, cap = true) {
    if (max <= 0 || !Number.isInteger(raw) || raw < 0 || raw > max)
        return null;
    return fromHardware(Math.round(raw * 100 / max), cap);
}

// Fn+Space is handled by the EC and never reaches the OS as a key event,
// so its level shows until the next poll replaces it with the preset.
// Polling often keeps that firmware flash short.
const POLL_MS = 50;
// Nobody presses Fn+Space while away, so read less often once there has been
// no input and no keyboard light change for a while. Fn+Space is not input
// to the OS: the first press after that can show the firmware's level for up
// to IDLE_POLL_MS, and it brings the fast polling back.
const IDLE_POLL_MS = 250;
const POLL_IDLE_AFTER_MS = 10_000;
const RAMP_MS = 100;
// The exponential fade crawls near its target, which left the light
// lingering at a few percent for seconds. Never move slower than this.
const MIN_RAMP_PERCENT_PER_SECOND = 5;
const WRITE_ECHO_US = 2_000_000;
const HOTKEY_SETTLE_US = 650_000;
const RESUME_GUARD_US = 12_000_000;
const WAKE_HOLD_MS = 2_000;
// The default dark threshold. The off threshold and the whole curve scale
// with the user's threshold, so the default reproduces the original policy.
export const DEFAULT_DARK_LUX = 10;
const OFF_RATIO = 2.5;
const AUTO_CURVE = [
    [0, 55],
    [2, 48],
    [10, 30],
    [18, 18],
    [25, 8],
    [30, 0],
];

export const MANUAL_LEVELS = Object.freeze([0, 20, 50, 75, 100]);
// When Fn+Space steps the Framework EC from exactly 100% to off, the EC locks
// the light off: until the next press it reverts every host write within
// about 200 ms. The same press from 99% turns the light off without locking,
// so 100% is written to the hardware as 99%, which looks the same.
const HARDWARE_MAX = 99;

export function removeSource(id) {
    if (id)
        GLib.source_remove(id);
    return 0;
}

/** Whether a reported keyboard brightness is a valid 0-100 percentage. */
export function isLevel(level) {
    return Number.isInteger(level) && level >= 0 && level <= 100;
}

/** The level to write to the hardware for a 0-100 keyboard brightness. */
export function toHardware(level, cap = true) {
    return cap ? Math.min(level, HARDWARE_MAX) : level;
}

/** The 0-100 keyboard brightness that a hardware reading stands for. */
export function fromHardware(level, cap = true) {
    return cap && level === HARDWARE_MAX ? 100 : level;
}

function clampLevel(level) {
    return Math.max(0, Math.min(100, Math.round(level)));
}

function validLevel(level, cap = true) {
    if (!Number.isFinite(level) || level < 0 || level > 100)
        throw new RangeError('keyboard brightness must be between 0 and 100');
    return fromHardware(clampLevel(level), cap);
}

function nextLevel(current, max, cap = true) {
    // Several presets can round to the same step on a coarse keyboard.
    return MANUAL_LEVELS.find(level => level > current &&
        (max >= 100 || rawBrightness(level, max, cap) > rawBrightness(current, max, cap))) ?? MANUAL_LEVELS[0];
}

function previousLevel(current, max = 100, cap = true) {
    return [...MANUAL_LEVELS].reverse().find(level => level < current &&
        (max >= 100 || rawBrightness(level, max, cap) < rawBrightness(current, max, cap))) ??
        MANUAL_LEVELS[0];
}

function validateLux(lux) {
    if (!Number.isFinite(lux) || lux < 0)
        throw new RangeError('lux must be a finite nonnegative number');
}

/**
 * Keyboard illumination decreases with ambient light. Use a log-lux scale so
 * small changes in a dim room matter more than similar changes in daylight.
 */
export function keyboardTarget(lux) {
    validateLux(lux);
    return interpolateLogLux(AUTO_CURVE, lux);
}

/** Keep the light off until it is quite dark, with a gap to prevent flicker. */
export function automaticKeyboardTarget(lux, wasLit = false, darkLux = DEFAULT_DARK_LUX) {
    validateLux(lux);
    const scaled = lux * DEFAULT_DARK_LUX / darkLux;
    const lit = wasLit ? lux < darkLux * OFF_RATIO : lux <= darkLux;
    return {lit, target: lit ? keyboardTarget(scaled) : 0};
}

/** Keyboard-backlight control, including firmware hotkey fallback. */
export class KeyboardController {
    constructor({settings, backend = 'gnome', onChanged = () => {}, onManualChanged = () => {},
        isDimming = () => false, idleMonitor = null, backlight = undefined}) {
        this._settings = settings;
        this._backend = backend;
        const detected = backlight === undefined ? discoverKeyboardBacklight() : backlight;
        this._backlightPath = detected?.path ?? BACKLIGHT_PATH;
        this._sysfsMax = detected?.maxBrightness ?? null;
        // Apply the Framework 99% EC-lock workaround only on Framework hardware (or when unknown in tests).
        this._capHardware = detected ? !!detected.isFramework : true;
        this._hardwareMax = backend === 'upower' ? 0 : 100;
        this._idleMonitor = idleMonitor;
        this._idleWatchId = 0;
        this._activeWatchId = 0;
        this._idle = false;
        this._lidClosed = false;
        this._lidLevel = null;
        this._onChanged = onChanged;
        this._onManualChanged = onManualChanged;
        this._isDimming = isDimming;
        this._wasDimming = false;
        this._pendingManualOSD = null;
        // The keyboard tile turns the light back on at the last lit level
        // chosen with Fn+Space, the slider or the tile.
        this._lastLitLevel = 100;
        this._enabled = false;
        this._autoEnabled = settings.get_boolean('keyboard-auto-enabled');
        this._available = false;
        this._currentLevel = null;
        this._lastActual = null;
        this._lux = null;
        this._target = null;
        this._autoLit = false;
        this._smoothLevel = null;
        this._lastRampTick = 0;
        this._lastRequested = null;
        this._ownWrites = [];
        this._writeInFlight = null;
        this._writeSerial = 0;
        this._desiredWrite = null;
        this._settleUntil = 0;
        this._settleLevel = null;
        this._lastFirmwareEvent = null;
        this._busChangeUntil = 0;
        this._resumeGuardUntil = 0;
        this._wakeHoldId = 0;
        this._waitingForWakeLux = false;
        this._generation = 0;
        this._notificationSerial = 0;
        this._file = Gio.File.new_for_path(this._backlightPath);
    }

    get autoEnabled() {
        return this._autoEnabled;
    }

    get available() {
        return this._available;
    }

    get currentLevel() {
        if (this._lidClosed && !this._autoEnabled && this._lidLevel !== null)
            return this._lidLevel;
        return this._currentLevel;
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;
        this._generation++;
        this._autoEnabled = this._settings.get_boolean('keyboard-auto-enabled');
        this._lux = null;
        this._target = null;
        this._autoLit = false;
        this._currentLevel = null;
        this._lastActual = null;
        this._lastRequested = null;
        this._lastFirmwareEvent = null;
        this._busChangeUntil = 0;
        this._guardResume();
        this._pollPending = false;
        this._pollFailed = false;
        this._cancellable = new Gio.Cancellable();
        this._sleepSignalId = Gio.DBus.system.signal_subscribe(
            'org.freedesktop.login1', 'org.freedesktop.login1.Manager',
            'PrepareForSleep', '/org/freedesktop/login1', null,
            Gio.DBusSignalFlags.NONE, (_connection, _sender, _path,
                _interface, _signal, parameters) => {
                this._guardResume();
                if (parameters.deep_unpack()[0])
                    this._stopWakeHold();
                else
                    this._beginWakeHold();
            });
        this._settingsId = this._settings.connect('changed::keyboard-auto-enabled',
            () => this._onAutoSettingChanged());
        this._optionsIds = ['keyboard-idle-timeout', 'keyboard-dark-lux'].map(key =>
            this._settings.connect(`changed::${key}`, () => this._onOptionsChanged()));
        this._watchIdle();
        this._powerSignalId = Gio.DBus.system.signal_subscribe(
            UPOWER_NAME, UPOWER_KEYBOARD, 'BrightnessChangedWithSource', UPOWER_PATH,
            null, Gio.DBusSignalFlags.NONE, (_connection, _sender, _path,
                _interface, _signal, parameters) =>
                this._onPowerSignal(...parameters.deep_unpack()));
        this._pollStopped = false;
        this._userIdle = false;
        this._setPollInterval(POLL_MS);
        this._watchPollIdle();
        this._pollActual();
        this._connectProxy();
        this._changed();
    }

    disable() {
        if (!this._enabled)
            return;
        this._enabled = false;
        this._pendingManualOSD = null;
        this._generation++;
        this._stopRamp();
        this._stopWakeHold();
        this._pollId = removeSource(this._pollId);
        this._pollMs = 0;
        this._unwatchPollIdle();
        this._retryId = removeSource(this._retryId);
        if (this._settingsId)
            this._settings.disconnect(this._settingsId);
        this._settingsId = 0;
        for (const id of this._optionsIds ?? [])
            this._settings.disconnect(id);
        this._optionsIds = [];
        this._unwatchIdle();
        if (this._sleepSignalId)
            Gio.DBus.system.signal_unsubscribe(this._sleepSignalId);
        this._sleepSignalId = 0;
        if (this._powerSignalId)
            Gio.DBus.system.signal_unsubscribe(this._powerSignalId);
        this._powerSignalId = 0;
        this._cancellable?.cancel();
        this._cancellable = null;
        this._disconnectProxy();
        this._available = false;
        this._pollPending = false;
        this._writeInFlight = null;
        this._writeSerial++;
        this._desiredWrite = null;
        this._ownWrites = [];
        this._lastFirmwareEvent = null;
        this._busChangeUntil = 0;
        this._resumeGuardUntil = 0;
    }

    _guardResume() {
        this._resumeGuardUntil = GLib.get_monotonic_time() + RESUME_GUARD_US;
        this._lastFirmwareEvent = null;
        this._keepPollingFast();
    }

    _setPollInterval(ms) {
        if (!this._enabled || this._pollStopped || (this._pollId && this._pollMs === ms))
            return;
        removeSource(this._pollId);
        this._pollMs = ms;
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._pollActual();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // Poll fast while the keyboard light is changing or was just changed,
    // whether or not the user counts as idle: our own fades are told apart
    // from Fn+Space by reading the level often.
    _keepPollingFast() {
        this._setPollInterval(POLL_MS);
        removeSource(this._pollSlowId);
        this._pollSlowId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_IDLE_AFTER_MS, () => {
            this._pollSlowId = 0;
            if (this._userIdle)
                this._setPollInterval(IDLE_POLL_MS);
            return GLib.SOURCE_REMOVE;
        });
    }

    _watchPollIdle() {
        // Plasma on Wayland reports no idle time, so 10 s without a keyboard
        // light change is enough to read less often there.
        if (!this._idleMonitor) {
            this._userIdle = true;
            return;
        }
        this._pollIdleWatchId = this._idleMonitor.add_idle_watch(POLL_IDLE_AFTER_MS, () => {
            this._userIdle = true;
            if (!this._pollSlowId)
                this._setPollInterval(IDLE_POLL_MS);
            // User-active watches fire once and are removed by Mutter.
            this._pollActiveWatchId ||= this._idleMonitor.add_user_active_watch(() => {
                this._pollActiveWatchId = 0;
                this._userIdle = false;
                this._setPollInterval(POLL_MS);
            });
        });
    }

    _unwatchPollIdle() {
        this._pollSlowId = removeSource(this._pollSlowId);
        if (this._pollIdleWatchId)
            this._idleMonitor.remove_watch(this._pollIdleWatchId);
        if (this._pollActiveWatchId)
            this._idleMonitor.remove_watch(this._pollActiveWatchId);
        this._pollIdleWatchId = 0;
        this._pollActiveWatchId = 0;
        this._userIdle = false;
    }

    _beginWakeHold() {
        if (!this._enabled || !this._autoEnabled)
            return;
        this._stopWakeHold();
        this._stopRamp();
        this._lux = null;
        this._target = null;
        this._smoothLevel = 0;
        this._waitingForWakeLux = true;
        this._requestWrite(0);
        this._wakeHoldId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            WAKE_HOLD_MS, () => this._finishWakeHold());
    }

    _finishWakeHold() {
        this._wakeHoldId = 0;
        this._smoothLevel = 0;
        this._waitingForWakeLux = this._lux === null;
        if (this._autoEnabled && !this._waitingForWakeLux)
            this._retargetFromSensor();
        return GLib.SOURCE_REMOVE;
    }

    _stopWakeHold() {
        this._wakeHoldId = removeSource(this._wakeHoldId);
        this._waitingForWakeLux = false;
    }

    _observeRestoredLevel(level) {
        this._currentLevel = level;
        this._lastActual = level;
        this._smoothLevel = level;
        this._changed();
        if ((this._wakeHoldId || this._waitingForWakeLux) && level !== 0) {
            this._smoothLevel = 0;
            this._requestWrite(0);
        } else if (this._autoEnabled) {
            this._startRamp();
        }
    }

    onSensorLevel(lux) {
        // Under a closed lid the sensor reads darkness; it is not the room.
        if (!Number.isFinite(lux) || lux < 0 || this._lidClosed)
            return;
        this._lux = lux;
        if (!this._wakeHoldId)
            this._waitingForWakeLux = false;
        if (this._autoEnabled)
            this._retargetFromSensor();
    }

    _retargetFromSensor() {
        if (this._lux === null || this._wakeHoldId || this._waitingForWakeLux)
            return;
        const {lit, target} = automaticKeyboardTarget(this._lux, this._autoLit,
            this._settings.get_int('keyboard-dark-lux'));
        this._autoLit = lit;
        // While idle, Auto keeps its on/off state but fades the light out.
        this._target = this._idle || this._lidClosed ? 0 : target;
        this._startRamp();
    }

    _onOptionsChanged() {
        this._watchIdle();
        if (this._autoEnabled)
            this._retargetFromSensor();
    }

    // Only Auto's own light is turned off when idle; manual levels are
    // never touched, and the fade goes through the normal ramp so its
    // writes are recognized as our own rather than as Fn+Space.
    _watchIdle() {
        this._unwatchIdle();
        const seconds = this._settings.get_int('keyboard-idle-timeout');
        if (!this._enabled || !this._idleMonitor || seconds <= 0)
            return;
        this._idleWatchId = this._idleMonitor.add_idle_watch(seconds * 1000,
            () => this._onIdle());
    }

    _unwatchIdle() {
        if (this._idleWatchId)
            this._idleMonitor.remove_watch(this._idleWatchId);
        if (this._activeWatchId)
            this._idleMonitor.remove_watch(this._activeWatchId);
        this._idleWatchId = 0;
        this._activeWatchId = 0;
        if (this._idle) {
            this._idle = false;
            if (this._enabled && this._autoEnabled)
                this._retargetFromSensor();
        }
    }

    _onIdle() {
        if (!this._enabled || this._idle)
            return;
        this._idle = true;
        if (!this._activeWatchId) {
            this._activeWatchId = this._idleMonitor.add_user_active_watch(
                () => this._onActive());
        }
        if (this._autoEnabled)
            this._retargetFromSensor();
    }

    _onActive() {
        // User-active watches fire once and are removed by Mutter.
        this._activeWatchId = 0;
        if (!this._idle)
            return;
        this._idle = false;
        if (this._enabled && this._autoEnabled)
            this._retargetFromSensor();
    }

    // With the lid shut nobody sees the keys, so the light stays off until
    // it opens. The off write goes through the normal own-write path, so it
    // is never mistaken for Fn+Space, and the Auto setting is unchanged.
    setLidClosed(closed) {
        if (!!closed === this._lidClosed)
            return;
        this._lidClosed = !!closed;
        if (!this._enabled)
            return;
        if (this._lidClosed) {
            this._lidLevel = this._autoEnabled ? null :
                this._desiredWrite ?? this._writeInFlight ?? this._lastActual ?? this._currentLevel;
            this._pendingManualOSD = null;
            this._stopRamp();
            this._lux = null;
            this._autoLit = false;
            this._target = this._autoEnabled ? 0 : this._target;
            this._smoothLevel = 0;
            this._requestWrite(0);
        } else if (!this._autoEnabled && isLevel(this._lidLevel)) {
            // The off reading from closing the lid may still be in transit.
            this.setManualLevel(this._lidLevel, false, 'lid opened', 0);
        }
        this._changed();
    }

    setAutoEnabled(enabled, reason = 'Auto switch') {
        const next = !!enabled;
        if (!next && this._autoEnabled) {
            console.info(`Lux Capacitor: keyboard Auto off (${reason}); ` +
                `observed=${this._lastActual}, requested=${this._lastRequested}`);
        }
        if (this._settings.get_boolean('keyboard-auto-enabled') !== next)
            this._settings.set_boolean('keyboard-auto-enabled', next);
        this._onAutoSettingChanged();
    }

    // staleLevel is the firmware level a hotkey left behind. Until the
    // remapped preset lands it can still be read, so only that level is
    // ignored while settling; any other change is another key press.
    setManualLevel(level, showOSD = false, reason = 'manual slider', staleLevel = null) {
        const next = validLevel(level, this._capHardware);
        if (next > 0)
            this._lastLitLevel = next;
        this.setAutoEnabled(false, reason);
        if (this._lidClosed) {
            this._lidLevel = next;
            this._changed();
            return;
        }
        this._pendingManualOSD = showOSD ? next : null;
        this._smoothLevel = next;
        this._settleUntil = GLib.get_monotonic_time() + HOTKEY_SETTLE_US;
        this._settleLevel = staleLevel;
        this._requestWrite(next);
    }

    /** The Quick Settings tile: turn a lit keyboard off, or a dark one back on. */
    toggleLight() {
        const lit = (this.currentLevel ?? 0) > 0;
        this.setManualLevel(lit ? 0 : this._lastLitLevel, false, 'keyboard tile');
    }

    _onAutoSettingChanged() {
        const enabled = this._settings.get_boolean('keyboard-auto-enabled');
        if (enabled === this._autoEnabled)
            return;
        this._autoEnabled = enabled;
        if (enabled) {
            this._pendingManualOSD = null;
            this._lidLevel = null;
            this._smoothLevel = this._lastActual ?? this._currentLevel;
            this._autoLit = false;
            this._retargetFromSensor();
        } else {
            this._stopWakeHold();
            this._stopRamp();
            if (!this._lidClosed)
                this._desiredWrite = null;
            this._target = null;
            this._autoLit = false;
            this._lux = null;
        }
        this._changed();
    }

    _connectProxy() {
        if (!this._enabled)
            return;
        const generation = this._generation;
        const ready = (proxy, error) => {
            if (!this._enabled || generation !== this._generation)
                return;
            if (error) {
                console.error(`Lux Capacitor: keyboard service unavailable: ${error}`);
                this._scheduleRetry();
                return;
            }
            this._proxy = proxy;
            if (this._backend === 'gnome') {
                this._signalId = proxy.connect('g-signal',
                    (_proxy, _sender, signal, parameters) =>
                        this._onProxySignal(signal, parameters));
                this._propertiesId = proxy.connect('g-properties-changed',
                    () => {
                        this._notificationSerial++;
                        if (!this._hasOwnWrite(fromHardware(proxy.Brightness, this._capHardware)))
                            this._busChangeUntil = GLib.get_monotonic_time() +
                                300_000;
                    });
            }
            this._ownerId = proxy.connect('notify::g-name-owner',
                () => this._onProxyOwnerChanged());
            this._onProxyOwnerChanged();
        };
        if (this._backend === 'upower')
            new UPowerKeyboardProxy(Gio.DBus.system, UPOWER_NAME, UPOWER_PATH, ready, this._cancellable);
        else
            new KeyboardProxy(Gio.DBus.session, BUS_NAME, OBJECT_PATH, ready, this._cancellable);
    }

    _disconnectProxy() {
        if (this._proxy) {
            if (this._signalId)
                this._proxy.disconnect(this._signalId);
            if (this._ownerId)
                this._proxy.disconnect(this._ownerId);
            if (this._propertiesId)
                this._proxy.disconnect(this._propertiesId);
        }
        this._signalId = 0;
        this._ownerId = 0;
        this._propertiesId = 0;
        this._proxy = null;
    }

    _onProxyOwnerChanged() {
        if (!this._enabled || !this._proxy)
            return;
        this._notificationSerial++;
        const owner = this._proxy.get_name_owner();
        let level;
        if (this._backend === 'upower') {
            this._hardwareMax = 0;
            if (owner) {
                try {
                    [this._hardwareMax] = this._proxy.GetMaxBrightnessSync();
                    level = scaledLevel(this._proxy.GetBrightnessSync()[0], this._hardwareMax, this._capHardware);
                } catch (error) {
                    console.warn(`Lux Capacitor: UPower keyboard backlight unavailable: ${error}`);
                }
            }
            // UPower can provide a working backlight even without Framework sysfs.
            this._lastActual = level ?? null;
            this._smoothLevel = this._lastActual;
        } else {
            level = fromHardware(this._proxy.Brightness, this._capHardware);
            // Non-Framework laptops without sysfs polling still need an initial level for Auto ramps.
            if (isLevel(level) && this._lastActual === null && this._pollStopped)
                this._lastActual = level;
        }
        const available = !!owner && isLevel(level);
        this._available = available;
        if (available) {
            const actual = this._lastActual;
            this._currentLevel = actual ?? level;
            if (this._smoothLevel === null)
                this._smoothLevel = actual ?? level;
            if (this._lidClosed || this._wakeHoldId || this._waitingForWakeLux)
                this._desiredWrite = 0;
            if (actual !== null && actual !== level && !this._autoEnabled &&
                this._desiredWrite === null)
                this._requestWrite(actual);
            if (this._autoEnabled)
                this._startRamp();
            this._flushWrite();
        } else {
            this._stopRamp();
            this._writeInFlight = null;
            this._writeSerial++;
            if (this._autoEnabled)
                this._desiredWrite = this._wakeHoldId ||
                    this._waitingForWakeLux ? 0 : null;
            this._ownWrites = [];
            this._lastRequested = null;
        }
        this._changed();
    }

    _scheduleRetry() {
        if (!this._enabled || this._retryId)
            return;
        this._retryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10,
            () => {
                this._retryId = 0;
                this._connectProxy();
                return GLib.SOURCE_REMOVE;
            });
    }

    _onProxySignal(signal, parameters) {
        if (!this._enabled || signal !== 'BrightnessChanged')
            return;
        const [hardwareLevel, source] = parameters.deep_unpack();
        if (!isLevel(hardwareLevel))
            return;
        this._onBrightnessChanged(fromHardware(hardwareLevel, this._capHardware), source);
    }

    _onBrightnessChanged(rawLevel, source, raw = null) {
        this._notificationSerial++;

        const external = this._backend === 'upower' && source === 'external';
        const slider = external || source === 'set property';
        const ownWrite = slider && this._consumeOwnWrite(rawLevel, raw);
        if (this._lidClosed) {
            this._observeClosedLidLevel(rawLevel);
            return;
        }
        if (ownWrite) {
            this._currentLevel = rawLevel;
            this._lastActual = rawLevel;
            this._changed();
            this._showConfirmedManualLevel(rawLevel);
            return;
        }
        // The EC and power daemon can restore a level after wake without a key press.
        if (!external && GLib.get_monotonic_time() < this._resumeGuardUntil) {
            this._observeRestoredLevel(rawLevel);
            return;
        }

        const before = this._lastActual ?? this._currentLevel ?? rawLevel;
        if (slider) {
            this._acceptManual(rawLevel);
            if (this._writeInFlight !== null)
                this._desiredWrite = rawLevel;
            return;
        }

        if (source === 'Toggle' || source === 'StepUp' ||
            source === 'StepDown' || source === 'internal') {
            // A firmware transition can be visible in sysfs before GNOME
            // forwards the corresponding event. Count it only once.
            const firmware = this._lastFirmwareEvent;
            const age = firmware
                ? GLib.get_monotonic_time() - firmware.at : Infinity;
            if ((source === 'internal' && firmware?.level === rawLevel &&
                age < HOTKEY_SETTLE_US) ||
                (source === 'Toggle' && age < 300_000)) {
                this._lastFirmwareEvent = null;
                return;
            }
            const stepMax = this._backend === 'upower' ? this._hardwareMax : (this._sysfsMax ?? 100);
            let next;
            if (source === 'StepDown')
                next = previousLevel(before, stepMax, this._capHardware);
            else if (source === 'StepUp')
                next = before >= 100 ? 100 : nextLevel(before, stepMax, this._capHardware);
            else
                next = nextLevel(before, stepMax, this._capHardware);
            this.setManualLevel(next, source === 'internal', `keyboard signal ${source}: ${rawLevel}`,
                rawLevel);
            return;
        }

        // Startup, resume, and other daemon updates are state notifications.
        this._currentLevel = rawLevel;
        this._lastActual = rawLevel;
        this._changed();
    }

    _acceptManual(level) {
        this._pendingManualOSD = null;
        this.setAutoEnabled(false, this._backend === 'upower'
            ? `UPower brightness: ${level}` : `GNOME brightness property: ${level}`);
        if (level > 0)
            this._lastLitLevel = level;
        this._settleUntil = GLib.get_monotonic_time() + HOTKEY_SETTLE_US;
        this._settleLevel = null;
        this._smoothLevel = level;
        this._lastRequested = level;
        this._currentLevel = level;
        this._lastActual = level;
        this._changed();
    }

    _onPowerSignal(level, source) {
        if (this._backend === 'upower') {
            const percent = scaledLevel(level, this._hardwareMax, this._capHardware);
            if (this._enabled && this._available && percent !== null)
                this._onBrightnessChanged(percent, source, level);
            return;
        }
        if (!this._enabled || source !== 'external')
            return;
        const scaled = scaledLevel(level, this._sysfsMax ?? 100, this._capHardware);
        if (scaled === null)
            return;
        level = scaled;
        this._notificationSerial++;
        if (this._lidClosed) {
            this._observeClosedLidLevel(level);
            return;
        }
        if (this._hasOwnWrite(level))
            return;
        // GNOME dims/restores through UPower without a keyboard-proxy signal.
        // Record these software writes before polling mistakes them for Fn+Space.
        this._currentLevel = level;
        this._lastActual = level;
        this._smoothLevel = level;
        this._lastRequested = level;
        this._wasDimming = this._isDimming();
        if (this._wasDimming && this._autoEnabled) {
            this._stopRamp();
            this._desiredWrite = null;
        } else if (this._autoEnabled) {
            this._startRamp();
        }
        this._changed();
    }

    _pollActual() {
        if (!this._enabled || this._pollPending)
            return;
        this._pollPending = true;
        const generation = this._generation;
        const notificationSerial = this._notificationSerial;
        this._file.load_contents_async(this._cancellable, (file, result) => {
            if (!this._enabled || generation !== this._generation)
                return;
            this._pollPending = false;
            let level;
            try {
                const [ok, bytes] = file.load_contents_finish(result);
                if (!ok)
                    return;
                const raw = new TextDecoder().decode(bytes).trim();
                if (!/^(?:0|[1-9]\d*)$/.test(raw))
                    return;
                const pollMax = this._backend === 'upower' ? this._hardwareMax : (this._sysfsMax ?? 100);
                level = scaledLevel(Number(raw), pollMax, this._capHardware);
                if (level === null)
                    return;
            } catch (error) {
                if (this._cancellable?.is_cancelled())
                    return;
                if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                    // Stop polling if no sysfs LED exists; seed _lastActual from proxy if available.
                    console.warn(`Lux Capacitor: no keyboard backlight at ${this._backlightPath}`);
                    this._pollId = removeSource(this._pollId);
                    this._pollStopped = true;
                    if (this._available && this._lastActual === null && isLevel(this._currentLevel)) {
                        this._lastActual = this._currentLevel;
                        if (this._autoEnabled)
                            this._startRamp();
                    }
                } else if (!this._pollFailed) {
                    console.error(`Lux Capacitor: keyboard read failed: ${error}`);
                }
                this._pollFailed = true;
                return;
            }
            this._pollFailed = false;
            // A read started before a notification may contain the old level.
            // Let the next poll sample fresh state instead of inventing a hotkey.
            if (notificationSerial === this._notificationSerial)
                this._onActualLevel(level);
        });
    }

    // The daemon or firmware may restore the light while docked. Hardware
    // reports must never overwrite a choice made in Quick Settings.
    _observeClosedLidLevel(level) {
        const changed = this._lastActual !== level;
        if (!this._autoEnabled && this._lidLevel === null)
            this._lidLevel = level;
        this._lastActual = level;
        this._currentLevel = level;
        if (level > 0 && changed && this._writeInFlight !== 0 && this._desiredWrite !== 0)
            this._requestWrite(0);
        if (changed)
            this._changed();
    }

    _onActualLevel(level) {
        if (this._lidClosed) {
            this._observeClosedLidLevel(level);
            return;
        }
        const dimming = this._isDimming();
        if (dimming && this._autoEnabled) {
            this._stopRamp();
            this._desiredWrite = null;
        } else if (this._wasDimming && this._autoEnabled) {
            this._startRamp();
        }
        this._wasDimming = dimming;
        this._showConfirmedManualLevel(level);
        const previous = this._lastActual;
        this._lastActual = level;
        if (previous === null) {
            const manualWritePending = this._writeInFlight !== null ||
                this._desiredWrite !== null;
            if (!manualWritePending)
                this._smoothLevel = level;
            if (this._available && this._currentLevel !== level) {
                this._currentLevel = level;
                if (!this._autoEnabled && !manualWritePending)
                    this._requestWrite(level);
                this._changed();
            }
            if (this._autoEnabled)
                this._startRamp();
            if ((this._wakeHoldId || this._waitingForWakeLux) && level !== 0) {
                this._smoothLevel = 0;
                this._requestWrite(0);
            }
            return;
        }
        if (level === previous) {
            this._showOverriddenLevel(level);
            return;
        }
        this._keepPollingFast();
        if (GLib.get_monotonic_time() < this._resumeGuardUntil) {
            this._observeRestoredLevel(level);
            return;
        }

        const settling = GLib.get_monotonic_time() < this._settleUntil &&
            (this._settleLevel === null || level === this._settleLevel);
        if (level === this._currentLevel || this._isOwnLevel(level, previous) || settling ||
            GLib.get_monotonic_time() < this._busChangeUntil) {
            if (level === this._currentLevel)
                this._changed();
            return;
        }

        // The Framework EC can change the keyboard LED without emitting a
        // D-Bus signal. Polling its LED class value catches Fn+Space changes.
        if (this._available) {
            this._lastFirmwareEvent = {
                at: GLib.get_monotonic_time(),
                level,
            };
            const next = nextLevel(this._currentLevel ?? previous,
                this._backend === 'upower' ? this._hardwareMax : (this._sysfsMax ?? 100), this._capHardware);
            this.setManualLevel(next, true, `hardware change: ${previous} -> ${level}`, level);
        } else {
            this._currentLevel = level;
            this._changed();
        }
    }

    // The EC can override a manual write (see HARDWARE_MAX), and the settle
    // window ignores that reading. Once the window is over and no write is
    // pending, show the level the keyboard really has instead of the request.
    _showOverriddenLevel(level) {
        if (this._autoEnabled || this._currentLevel === null || level === this._currentLevel ||
            GLib.get_monotonic_time() < this._settleUntil ||
            this._writeInFlight !== null || this._desiredWrite !== null)
            return;
        console.warn(`Lux Capacitor: keyboard stayed at ${level}% instead of ` +
            `${this._currentLevel}%; the firmware overrode the write`);
        this._currentLevel = level;
        this._smoothLevel = level;
        this._changed();
    }

    // Preserve numeric feedback while restoring the earlier control logic.
    // Show the preset only after its brightness has actually been reported.
    _showConfirmedManualLevel(level) {
        if (this._pendingManualOSD !== level)
            return;
        this._pendingManualOSD = null;
        try {
            this._onManualChanged(level);
        } catch (error) {
            console.error(`Lux Capacitor: keyboard OSD failed: ${error}`);
        }
    }

    // A fade writes many levels, some of which Fn+Space also produces. Only
    // a level between the last reading and our latest request can be our
    // own; a hotkey jumps outside that range, so it always takes control.
    _isOwnLevel(level, previous) {
        if (!this._hasOwnWrite(level))
            return false;
        const requested = this._lastRequested;
        if (requested === null || previous === null)
            return true;
        // A coarse UPower backlight can round beyond the requested percentage.
        const end = this._backend === 'upower'
            ? scaledLevel(rawBrightness(requested, this._hardwareMax, this._capHardware),
                this._hardwareMax, this._capHardware) : requested;
        return level >= Math.min(previous, end) && level <= Math.max(previous, end);
    }

    _hasOwnWrite(level) {
        const now = GLib.get_monotonic_time();
        this._ownWrites = this._ownWrites.filter(write => write.expires > now);
        return this._ownWrites.some(write => write.level === level);
    }

    _consumeOwnWrite(level, raw = null) {
        this._hasOwnWrite(level);
        const index = this._ownWrites.findIndex(write =>
            write.level === level && (raw === null || write.raw === raw));
        if (index < 0)
            return false;
        this._ownWrites.splice(index, 1);
        return true;
    }

    _requestWrite(level) {
        if (!this._enabled)
            return;
        this._desiredWrite = clampLevel(level);
        this._flushWrite();
    }

    _flushWrite() {
        if (!this._enabled || !this._available ||
            this._writeInFlight !== null || this._desiredWrite === null)
            return;
        const level = this._desiredWrite;
        this._desiredWrite = null;
        this._writeInFlight = level;
        this._keepPollingFast();
        const serial = ++this._writeSerial;
        this._lastRequested = level;
        const raw = rawBrightness(level, this._hardwareMax, this._capHardware);
        const echo = this._backend === 'upower' ? scaledLevel(raw, this._hardwareMax, this._capHardware) : level;
        this._ownWrites.push({
            level: echo, raw,
            expires: GLib.get_monotonic_time() + WRITE_ECHO_US,
        });
        if (this._ownWrites.length > 40)
            this._ownWrites.shift();

        const generation = this._generation;
        const done = (connection, result) => {
            if (!this._enabled || generation !== this._generation ||
                serial !== this._writeSerial)
                return;
            try {
                connection.call_finish(result);
            } catch (error) {
                if (!this._cancellable?.is_cancelled())
                    console.error(`Lux Capacitor: keyboard write failed: ${error}`);
                this._ownWrites = this._ownWrites.filter(write =>
                    write.level !== echo);
            }
            this._writeInFlight = null;
            this._flushWrite();
        };
        if (this._backend === 'upower') {
            this._proxy.call('SetBrightness', new GLib.Variant('(i)', [raw]),
                Gio.DBusCallFlags.NONE, -1, this._cancellable, done);
        } else {
            Gio.DBus.session.call(BUS_NAME, OBJECT_PATH,
                'org.freedesktop.DBus.Properties', 'Set',
                new GLib.Variant('(ssv)', [INTERFACE, 'Brightness', new GLib.Variant('i', raw)]),
                null, Gio.DBusCallFlags.NONE, -1, this._cancellable, done);
        }
    }

    _startRamp() {
        if (!this._enabled || !this._autoEnabled || !this._available ||
            this._isDimming() ||
            this._target === null || this._lastActual === null ||
            this._wakeHoldId || this._waitingForWakeLux || this._rampId)
            return;
        this._smoothLevel ??= this._lastActual ?? this._currentLevel ?? 0;
        this._lastRampTick = GLib.get_monotonic_time();
        this._rampId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RAMP_MS,
            () => this._rampTick());
    }

    _rampTick() {
        if (!this._enabled || !this._autoEnabled || !this._available ||
            this._isDimming() ||
            this._target === null) {
            this._rampId = 0;
            return GLib.SOURCE_REMOVE;
        }

        const now = GLib.get_monotonic_time();
        const dt = Math.min((now - this._lastRampTick) / 1_000_000, 1);
        this._lastRampTick = now;
        const current = this._smoothLevel ?? this._lastActual ??
            this._currentLevel ?? 0;
        let next = advanceBrightness(current / 100,
            this._target / 100, dt) * 100;
        const remaining = this._target - current;
        const minimumStep = MIN_RAMP_PERCENT_PER_SECOND * dt;
        if (Math.abs(next - current) < minimumStep)
            next = current + Math.sign(remaining) * Math.min(minimumStep, Math.abs(remaining));
        this._smoothLevel = Math.abs(next - this._target) < 0.3
            ? this._target : next;

        const rounded = clampLevel(this._smoothLevel);
        if (rounded !== this._lastRequested)
            this._requestWrite(rounded);
        if (this._smoothLevel === this._target &&
            this._writeInFlight === null && this._desiredWrite === null) {
            this._rampId = 0;
            return GLib.SOURCE_REMOVE;
        }
        return GLib.SOURCE_CONTINUE;
    }

    _stopRamp() {
        this._rampId = removeSource(this._rampId);
    }

    _changed() {
        if (!this._enabled)
            return;
        try {
            this._onChanged();
        } catch (error) {
            console.error(`Lux Capacitor: keyboard UI update failed: ${error}`);
        }
    }
}
