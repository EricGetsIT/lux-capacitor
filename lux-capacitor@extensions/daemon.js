// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GLibUnix from 'gi://GLibUnix';
import System from 'system';

import {DdcScreenBackend} from './ddcScreenBackend.js';
import {GenericScreenBackend, pickBacklight} from './genericScreenBackend.js';
import {KdeScreenBackend} from './kdeScreenBackend.js';
import {KeyboardController} from './keyboardController.js';
import {probeCameraLux} from './lightSource.js';
import {loadSettings} from './schema.js';
import {ScreenController} from './screenController.js';

const POWER_SCHEMA = 'org.gnome.settings-daemon.plugins.power';
const SCREENSAVER_NAME = 'org.freedesktop.ScreenSaver';
const SCREENSAVER_PATH = '/org/freedesktop/ScreenSaver';
const LOGIN_NAME = 'org.freedesktop.login1';
const USER_SELF_PATH = '/org/freedesktop/login1/user/self';

// Map desktops with an integrated native session locker to the well-known D-Bus name
// that must share the exact unique bus owner of org.freedesktop.ScreenSaver.
// Desktops with configurable/separate lockers (e.g. Xfce, Sway, Hyprland) are omitted
// so Camera mode conservatively stays on the solar fallback there.
const AUTHORITATIVE_LOCKERS = Object.freeze({
    KDE: 'org.kde.screensaver',
    GNOME: 'org.gnome.ScreenSaver',
    'X-Cinnamon': 'org.cinnamon.ScreenSaver',
    Cinnamon: 'org.cinnamon.ScreenSaver',
    MATE: 'org.mate.ScreenSaver',
});

const ScreenSaverProxy = Gio.DBusProxy.makeProxyWrapper(`
<node>
  <interface name="${SCREENSAVER_NAME}">
    <method name="GetActive">
      <arg name="active" type="b" direction="out"/>
    </method>
    <signal name="ActiveChanged">
      <arg name="active" type="b"/>
    </signal>
  </interface>
</node>`);

const LoginUserProxy = Gio.DBusProxy.makeProxyWrapper(`
<node>
  <interface name="org.freedesktop.login1.User">
    <property name="Display" type="(so)" access="read"/>
  </interface>
</node>`);

const LoginSessionProxy = Gio.DBusProxy.makeProxyWrapper(`
<node>
  <interface name="org.freedesktop.login1.Session">
    <property name="LockedHint" type="b" access="read"/>
  </interface>
</node>`);

/** Return the authoritative locker bus names expected for XDG_CURRENT_DESKTOP. */
export function authoritativeLockerNames(desktop = GLib.getenv('XDG_CURRENT_DESKTOP') ?? '') {
    const names = [];
    for (const part of desktop.split(':')) {
        const busName = AUTHORITATIVE_LOCKERS[part];
        if (busName && !names.includes(busName))
            names.push(busName);
    }
    return names;
}

export function isTrustedLockerDesktop(desktop = GLib.getenv('XDG_CURRENT_DESKTOP') ?? '') {
    return authoritativeLockerNames(desktop).length > 0;
}

function readCachedBoolean(proxy, name) {
    if (!proxy)
        return null;
    if (typeof proxy.get_cached_property === 'function') {
        const cached = proxy.get_cached_property(name);
        const val = cached ? cached.deep_unpack() : null;
        return typeof val === 'boolean' ? val : null;
    }
    const val = proxy[name];
    return typeof val === 'boolean' ? val : null;
}

function defaultGetNameOwner(busName, cancellable, done) {
    Gio.DBus.session.call(
        'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
        'GetNameOwner', new GLib.Variant('(s)', [busName]),
        new GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE, 1000, cancellable,
        (conn, res) => {
            try {
                const [owner] = conn.call_finish(res).deep_unpack();
                done(owner || null, null);
            } catch (error) {
                done(null, error);
            }
        });
}

/**
 * Observe session lock state independently of screen-backlight discovery.
 * Verifies that org.freedesktop.ScreenSaver is owned by the desktop's authoritative
 * locker bus name AND requires explicit logind LockedHint === false for unlock.
 * Affirmative lock evidence from either source always vetoes camera access.
 * Returns true (locked), false (known unlocked), or null (unknown).
 */
export class ServiceLockMonitor {
    constructor({
        createProxy = null,
        createLoginUserProxy = null,
        createLoginSessionProxy = null,
        getNameOwner = null,
        desktop = null,
    } = {}) {
        this._createProxy = createProxy ?? ((cancellable, done) => {
            new ScreenSaverProxy(Gio.DBus.session, SCREENSAVER_NAME, SCREENSAVER_PATH, done, cancellable);
        });
        this._createLoginUserProxy = createLoginUserProxy ?? ((cancellable, done) => {
            new LoginUserProxy(Gio.DBus.system, LOGIN_NAME, USER_SELF_PATH, done, cancellable);
        });
        this._createLoginSessionProxy = createLoginSessionProxy ?? ((path, cancellable, done) => {
            new LoginSessionProxy(Gio.DBus.system, LOGIN_NAME, path, done, cancellable);
        });
        this._getNameOwner = getNameOwner ?? defaultGetNameOwner;
        this._expectedLockers = authoritativeLockerNames(
            desktop ?? (GLib.getenv('XDG_CURRENT_DESKTOP') ?? ''));
        this._locked = null;
        this._screenSaverActive = null;
        this._lockerVerified = false;
        this._logindState = null;
        this._proxy = null;
        this._signalId = 0;
        this._ownerId = 0;
        this._userProxy = null;
        this._userPropId = 0;
        this._userOwnerId = 0;
        this._sessionPath = null;
        this._sessionProxy = null;
        this._sessionPropId = 0;
        this._sessionOwnerId = 0;
        this._sessionCancellable = null;
        this._cancellable = null;
        this._onChanged = () => {};
        this._started = false;
        this._queryGeneration = 0;
        this._sessionGeneration = 0;
    }

    get locked() {
        return this._locked;
    }

    start(onChanged = () => {}) {
        if (this._started)
            return;
        this._started = true;
        this._onChanged = onChanged;
        this._locked = null;
        this._screenSaverActive = null;
        this._lockerVerified = false;
        this._logindState = null;
        this._queryGeneration++;
        this._sessionGeneration++;
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        this._createProxy(cancellable, (proxy, error) => {
            if (!this._started || cancellable !== this._cancellable)
                return;
            if (error || !proxy) {
                this._screenSaverActive = null;
                this._lockerVerified = false;
                this._recompute();
                return;
            }
            this._proxy = proxy;
            this._signalId = proxy.connect('g-signal', (_p, _sender, signal, parameters) => {
                if (signal === 'ActiveChanged') {
                    const [active] = parameters.deep_unpack();
                    this._screenSaverActive = !!active;
                    this._recompute();
                }
            });
            this._ownerId = proxy.connect('notify::g-name-owner', () => this._onOwnerChanged());
            this._onOwnerChanged();
        });

        this._createLoginUserProxy(cancellable, (proxy, error) => {
            if (!this._started || cancellable !== this._cancellable)
                return;
            if (error || !proxy) {
                // Error opening logind must stay unknown (never silently grant unlock).
                this._logindState = null;
                this._recompute();
                return;
            }
            this._userProxy = proxy;
            this._userPropId = proxy.connect('g-properties-changed', () => this._syncLoginSession());
            this._userOwnerId = proxy.connect('notify::g-name-owner', () => this._syncLoginSession());
            this._syncLoginSession();
        });
    }

    _onOwnerChanged() {
        this._queryGeneration++;
        this._screenSaverActive = null;
        this._lockerVerified = false;
        this._recompute();
        const owner = this._proxy?.get_name_owner();
        if (!this._started || !owner)
            return;
        const generation = this._queryGeneration;
        this._proxy.GetActiveRemote((result, error) => {
            if (!this._started || generation !== this._queryGeneration)
                return;
            if (error || !Array.isArray(result) || typeof result[0] !== 'boolean') {
                this._screenSaverActive = null;
                this._recompute();
                return;
            }
            this._screenSaverActive = result[0];
            this._recompute();
        });

        // Verify that the unique owner of org.freedesktop.ScreenSaver actually owns
        // one of the desktop's authoritative locker names.
        for (const busName of this._expectedLockers) {
            this._getNameOwner(busName, this._cancellable, (authOwner, error) => {
                if (!this._started || generation !== this._queryGeneration)
                    return;
                if (!error && authOwner && authOwner === owner) {
                    this._lockerVerified = true;
                    this._recompute();
                }
            });
        }
    }

    _syncLoginSession() {
        if (!this._started)
            return;
        const hasOwner = typeof this._userProxy?.get_name_owner === 'function'
            ? !!this._userProxy.get_name_owner() : !!this._userProxy;
        if (!hasOwner) {
            this._disconnectSession();
            this._logindState = null;
            this._recompute();
            return;
        }
        const display = this._userProxy.Display;
        const path = Array.isArray(display) && typeof display[1] === 'string' && display[1] !== '/'
            ? display[1] : null;
        if (!path) {
            this._disconnectSession();
            this._logindState = null;
            this._recompute();
            return;
        }
        if (path === this._sessionPath && this._sessionProxy) {
            this._syncLoginLocked();
            return;
        }
        this._disconnectSession();
        this._sessionPath = path;
        this._logindState = null;
        this._recompute();
        const generation = ++this._sessionGeneration;
        const cancellable = new Gio.Cancellable();
        this._sessionCancellable = cancellable;
        this._createLoginSessionProxy(path, cancellable, (proxy, error) => {
            if (!this._started || generation !== this._sessionGeneration)
                return;
            if (error || !proxy) {
                this._logindState = null;
                this._recompute();
                return;
            }
            this._sessionProxy = proxy;
            this._sessionPropId = proxy.connect('g-properties-changed', () => this._syncLoginLocked());
            this._sessionOwnerId = proxy.connect('notify::g-name-owner', () => this._syncLoginLocked());
            this._syncLoginLocked();
        });
    }

    _syncLoginLocked() {
        const hasOwner = typeof this._sessionProxy?.get_name_owner === 'function'
            ? !!this._sessionProxy.get_name_owner() : !!this._sessionProxy;
        this._logindState = hasOwner ? readCachedBoolean(this._sessionProxy, 'LockedHint') : null;
        this._recompute();
    }

    _disconnectSession() {
        this._sessionGeneration++;
        this._sessionCancellable?.cancel();
        this._sessionCancellable = null;
        this._sessionPath = null;
        if (this._sessionProxy) {
            if (this._sessionPropId)
                this._sessionProxy.disconnect(this._sessionPropId);
            if (this._sessionOwnerId)
                this._sessionProxy.disconnect(this._sessionOwnerId);
            this._sessionProxy = null;
        }
        this._sessionPropId = 0;
        this._sessionOwnerId = 0;
    }

    _computeLocked() {
        // Affirmative lock evidence from either source always vetoes camera access.
        if (this._logindState === true || this._screenSaverActive === true)
            return true;
        // Unlock requires BOTH an authoritative locker verified by unique bus owner
        // reporting inactive AND explicit logind LockedHint === false for this session.
        if (this._lockerVerified && this._screenSaverActive === false && this._logindState === false)
            return false;
        return null;
    }

    _recompute() {
        const next = this._computeLocked();
        if (next === this._locked)
            return;
        this._locked = next;
        this._onChanged(next);
    }

    stop() {
        if (!this._started)
            return;
        this._started = false;
        this._queryGeneration++;
        this._cancellable?.cancel();
        this._cancellable = null;
        this._disconnectSession();
        if (this._proxy) {
            if (this._signalId)
                this._proxy.disconnect(this._signalId);
            if (this._ownerId)
                this._proxy.disconnect(this._ownerId);
            this._proxy = null;
        }
        if (this._userProxy) {
            if (this._userPropId)
                this._userProxy.disconnect(this._userPropId);
            if (this._userOwnerId)
                this._userProxy.disconnect(this._userOwnerId);
            this._userProxy = null;
        }
        this._signalId = 0;
        this._ownerId = 0;
        this._userPropId = 0;
        this._userOwnerId = 0;
        this._screenSaverActive = null;
        this._lockerVerified = false;
        this._logindState = null;
        this._locked = null;
        this._onChanged = () => {};
    }
}

export function selectScreenBackend({hasKde = null, makeKde = () => new KdeScreenBackend(),
    makeGeneric = () => new GenericScreenBackend(), makeDdc = () => new DdcScreenBackend(),
    hasBacklight = pickBacklight() !== null,
    hasDdcutil = GLib.find_program_in_path('ddcutil') !== null,
    desktop = GLib.getenv('XDG_CURRENT_DESKTOP') ?? ''} = {}) {
    let useKde = hasKde;
    if (useKde === null) {
        try {
            const [hasOwner] = Gio.DBus.session.call_sync(
                'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
                'NameHasOwner', new GLib.Variant('(s)', ['org.kde.ScreenBrightness']),
                new GLib.VariantType('(b)'), Gio.DBusCallFlags.NONE, 1000, null).deep_unpack();
            useKde = !!hasOwner;
        } catch {
            useKde = false;
        }
    }
    // PowerDevil controls external monitors itself, but may start after this service.
    if (useKde || (!hasBacklight && desktop.split(':').includes('KDE')))
        return makeKde();
    if (!hasBacklight && hasDdcutil)
        return makeDdc();
    if (!hasBacklight)
        console.warn('Lux Capacitor: install ddcutil to control external monitors');
    return makeGeneric();
}

export function createServiceSession({
    settings,
    backend,
    keyboard = null,
    lockMonitor = new ServiceLockMonitor(),
    probeCamera = probeCameraLux,
} = {}) {
    let screen;
    let running = false;
    const kb = keyboard ?? new KeyboardController({
        settings,
        backend: 'upower',
        idleMonitor: null,
        onChanged: () => screen?.onKeyboardChanged(),
    });
    screen = new ScreenController({
        settings,
        backend,
        keyboard: kb,
        getLockState: () => lockMonitor.locked,
        probeCamera,
    });
    return {
        screen,
        keyboard: kb,
        backend,
        lockMonitor,
        start() {
            if (running)
                return;
            running = true;
            lockMonitor.start(() => screen.onLockStateChanged());
            kb.enable();
            screen.start();
            backend.start(screen);
        },
        stop() {
            if (!running)
                return;
            running = false;
            backend.stop();
            screen.stop();
            kb.disable();
            lockMonitor.stop();
        },
    };
}

/**
 * Create the production SIGTERM/SIGINT shutdown handler: stops the session
 * (scheduling async capture teardown) and quits the main loop only after any
 * active camera subprocess has exited and been reaped. Safe to call repeatedly.
 */
export function createShutdownHandler(session, loop, {onStopped = () => {}} = {}) {
    let shuttingDown = false;
    return () => {
        if (shuttingDown)
            return;
        shuttingDown = true;
        session.stop();
        session.screen.whenCameraStopped(() => {
            onStopped();
            loop.quit();
        });
    };
}

// On older GNOME (46-49) running the standalone service, keep GNOME's native
// automatic brightness off so two controllers never fight, and restore on stop.
function takeOverGnomeAmbient(settings) {
    const desktop = GLib.getenv('XDG_CURRENT_DESKTOP') ?? '';
    if (!desktop.split(':').includes('GNOME'))
        return () => {};
    const schema = Gio.SettingsSchemaSource.get_default()?.lookup(POWER_SCHEMA, true);
    if (!schema?.has_key('ambient-enabled'))
        return () => {};
    const power = Gio.Settings.new_full(schema, null, null);
    if (!settings.get_boolean('native-override-active')) {
        settings.set_boolean('native-ambient-was-enabled', power.get_boolean('ambient-enabled'));
        settings.set_boolean('native-override-active', true);
    }
    power.set_boolean('ambient-enabled', false);
    const id = power.connect('changed::ambient-enabled', () => {
        if (power.get_boolean('ambient-enabled'))
            power.set_boolean('ambient-enabled', false);
    });
    return () => {
        power.disconnect(id);
        if (!settings.get_boolean('native-override-active'))
            return;
        const previous = settings.get_boolean('native-ambient-was-enabled');
        settings.set_boolean('native-override-active', false);
        if (previous && !power.get_boolean('ambient-enabled'))
            power.set_boolean('ambient-enabled', true);
    };
}

// Only execute the main loop when run directly (not when imported by tests).
if (Gio.File.new_for_uri(import.meta.url).get_path() === System.programPath) {
    const settings = loadSettings();
    const restoreAmbient = takeOverGnomeAmbient(settings);
    const session = createServiceSession({settings, backend: selectScreenBackend()});
    const loop = new GLib.MainLoop(null, false);
    const requestShutdown = createShutdownHandler(session, loop);

    session.start();
    for (const signal of [15, 2]) { // SIGTERM, SIGINT
        GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, signal, () => {
            requestShutdown();
            return GLib.SOURCE_REMOVE;
        });
    }
    try {
        loop.run();
    } finally {
        session.stop();
        restoreAmbient();
        Gio.Settings.sync();
    }
}
