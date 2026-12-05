// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const BACKLIGHT_DIR = '/sys/class/backlight';
const LOGIN_NAME = 'org.freedesktop.login1';
const USER_SELF_PATH = '/org/freedesktop/login1/user/self';
const POLL_MS = 1000;
const WRITE_ECHO_US = 2_000_000;
const LEARN_HOLD_MS = 10_000;
const TYPE_ORDER = {firmware: 0, platform: 1, raw: 2};

const LoginUserProxy = Gio.DBusProxy.makeProxyWrapper(`
<node>
  <interface name="org.freedesktop.login1.User">
    <property name="Display" type="(so)" access="read"/>
  </interface>
</node>`);

const LoginSessionProxy = Gio.DBusProxy.makeProxyWrapper(`
<node>
  <interface name="org.freedesktop.login1.Session">
    <property name="IdleHint" type="b" access="read"/>
    <property name="LockedHint" type="b" access="read"/>
    <method name="SetBrightness">
      <arg name="subsystem" type="s" direction="in"/>
      <arg name="name" type="s" direction="in"/>
      <arg name="brightness" type="u" direction="in"/>
    </method>
  </interface>
</node>`);

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes).trim() : null;
    } catch {
        return null;
    }
}

function readInt(path) {
    const text = readText(path);
    if (text === null || !/^(?:0|[1-9]\d*)$/.test(text))
        return null;
    return Number(text);
}

/**
 * Pick the active internal backlight under /sys/class/backlight.
 * Prefers DRM-connected & enabled panels (avoiding dead Optimus/ACPI stubs),
 * then follows systemd's firmware -> platform -> raw priority.
 */
export function pickBacklight(sysfsDir = BACKLIGHT_DIR) {
    let entries;
    try {
        const dir = Gio.File.new_for_path(sysfsDir);
        const iter = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        entries = [];
        let info;
        while ((info = iter.next_file(null)) !== null)
            entries.push(info.get_name());
        iter.close(null);
    } catch {
        return null;
    }

    const candidates = [];
    for (const name of entries) {
        const path = `${sysfsDir}/${name}`;
        const max = readInt(`${path}/max_brightness`);
        const brightness = readInt(`${path}/brightness`);
        if (max === null || max <= 0 || brightness === null)
            continue;
        const type = readText(`${path}/type`) ?? 'raw';
        const status = readText(`${path}/device/status`);
        const enabled = readText(`${path}/device/enabled`);
        // 0 = confirmed active DRM panel, 1 = no DRM metadata, 2 = explicitly disconnected/disabled
        let drmRank = 1;
        if (status !== null || enabled !== null) {
            const connected = status === null || status === 'connected';
            const active = enabled === null || enabled === 'enabled';
            drmRank = connected && active ? 0 : 2;
        }
        // Keep a safe non-zero floor so writing 0% via logind never blacks out the panel.
        const minRaw = max >= 100 ? Math.max(1, Math.round(max * 0.01)) : (max > 1 ? 1 : 0);
        candidates.push({name, path, max, minRaw, type, drmRank});
    }
    if (!candidates.length)
        return null;

    candidates.sort((a, b) =>
        a.drmRank - b.drmRank ||
        (TYPE_ORDER[a.type] ?? 3) - (TYPE_ORDER[b.type] ?? 3) ||
        a.name.localeCompare(b.name));
    return candidates[0];
}

export function rawForFraction(value, max, minRaw = 0) {
    const clamped = Math.max(0, Math.min(1, value));
    const span = Math.max(1, max - minRaw);
    return Math.min(max, Math.max(minRaw, minRaw + Math.round(clamped * span)));
}

export function fractionForRaw(raw, max, minRaw = 0) {
    if (max <= 0 || !Number.isFinite(raw))
        return null;
    if (raw <= minRaw)
        return 0;
    const span = Math.max(1, max - minRaw);
    return Math.max(0, Math.min(1, (raw - minRaw) / span));
}

export function isOwnWrite(raw, ownWrites, now) {
    while (ownWrites.length && ownWrites[0].expires <= now)
        ownWrites.shift();
    return ownWrites.some(entry => entry.raw === raw);
}

export function shouldLearnExternal({heldMs, idle, locked, holdMs = LEARN_HOLD_MS}) {
    return heldMs >= holdMs && !idle && !locked;
}

export class GenericScreenBackend {
    constructor({sysfsDir = BACKLIGHT_DIR, makeUserProxy = null, makeSessionProxy = null,
        learnHoldMs = LEARN_HOLD_MS} = {}) {
        this._sysfsDir = sysfsDir;
        this._makeUserProxy = makeUserProxy ??
            (() => new LoginUserProxy(Gio.DBus.system, LOGIN_NAME, USER_SELF_PATH));
        this._makeSessionProxy = makeSessionProxy ??
            (path => new LoginSessionProxy(Gio.DBus.system, LOGIN_NAME, path));
        this._learnHoldMs = learnHoldMs;
        this._device = null;
        this._brightness = null;
        this._session = null;
        this._sessionPropId = 0;
        this._sessionOwnerId = 0;
        this._idle = false;
        this._locked = null;
        this._pollId = 0;
        this._learnId = 0;
        this._ownWrites = [];
        this._screen = null;
    }

    get locked() {
        return this._locked;
    }

    get value() {
        if (!this._device || this._brightness === null)
            return null;
        return fractionForRaw(this._brightness, this._device.max, this._device.minRaw);
    }

    get stepSize() {
        if (!this._device)
            return 0;
        const span = Math.max(1, this._device.max - this._device.minRaw);
        return 1 / span;
    }

    start(screen) {
        this._screen = screen;
        this._device = pickBacklight(this._sysfsDir);
        if (!this._device) {
            console.warn(`Lux Capacitor: no backlight found in ${this._sysfsDir}`);
            return;
        }
        this._brightness = readInt(`${this._device.path}/brightness`);
        this._connectSession();
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            this._poll();
            return GLib.SOURCE_CONTINUE;
        });
        this._screen.retarget();
    }

    _connectSession() {
        try {
            const user = this._makeUserProxy();
            const display = user.Display;
            const sessionPath = Array.isArray(display) ? display[1] : null;
            if (!sessionPath || sessionPath === '/')
                return;
            this._session = this._makeSessionProxy(sessionPath);
            this._idle = !!this._session.IdleHint;
            this._locked = !!this._session.LockedHint;
            this._sessionPropId = this._session.connect('g-properties-changed', () => {
                this._idle = !!this._session?.IdleHint;
                this._locked = !!this._session?.LockedHint;
                if (this._idle || this._locked)
                    this._cancelLearn();
            });
            if (typeof this._session.get_name_owner === 'function') {
                this._sessionOwnerId = this._session.connect('notify::g-name-owner', () => {
                    if (!this._session?.get_name_owner()) {
                        this._locked = null;
                        this._cancelLearn();
                    }
                });
            }
        } catch (error) {
            console.warn(`Lux Capacitor: logind session unavailable: ${error}`);
        }
    }

    _poll() {
        if (!this._device)
            return;
        const raw = readInt(`${this._device.path}/brightness`);
        if (raw === null || raw === this._brightness)
            return;
        const now = GLib.get_monotonic_time();
        this._brightness = raw;
        if (isOwnWrite(raw, this._ownWrites, now))
            return;
        // External change (brightness keys, desktop slider, or idle dimming):
        // follow immediately so Auto does not fight it, and learn only if it holds while active.
        this._cancelLearn();
        if (this._idle || this._locked)
            return;
        this._learnId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._learnHoldMs, () => {
            this._learnId = 0;
            if (shouldLearnExternal({heldMs: this._learnHoldMs, idle: this._idle, locked: this._locked,
                holdMs: this._learnHoldMs}) && this._brightness === raw)
                this._screen?.onUserChange();
            return GLib.SOURCE_REMOVE;
        });
    }

    setSilently(value) {
        if (!this._device || !this._session || this.value === null)
            return;
        // Do not fight desktop idle dimming while the user is idle and unlocked.
        if (this._idle && !this._locked)
            return;
        const raw = rawForFraction(value, this._device.max, this._device.minRaw);
        if (raw === this._brightness)
            return;
        this._ownWrites.push({raw, expires: GLib.get_monotonic_time() + WRITE_ECHO_US});
        if (this._ownWrites.length > 40)
            this._ownWrites.shift();
        this._brightness = raw;
        this._cancelLearn();
        this._session.SetBrightnessRemote('backlight', this._device.name, raw, (_result, error) => {
            if (error)
                console.warn(`Lux Capacitor: logind brightness write failed: ${error}`);
        });
    }

    _cancelLearn() {
        if (this._learnId) {
            GLib.source_remove(this._learnId);
            this._learnId = 0;
        }
    }

    stop() {
        this._cancelLearn();
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._session && this._sessionPropId)
            this._session.disconnect(this._sessionPropId);
        if (this._session && this._sessionOwnerId)
            this._session.disconnect(this._sessionOwnerId);
        this._sessionPropId = 0;
        this._sessionOwnerId = 0;
        this._session = null;
        this._locked = null;
        this._device = null;
        this._brightness = null;
        this._ownWrites = [];
        this._screen = null;
    }
}
