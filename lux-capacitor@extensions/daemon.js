// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GLibUnix from 'gi://GLibUnix';
import System from 'system';

import {GenericScreenBackend} from './genericScreenBackend.js';
import {KdeScreenBackend} from './kdeScreenBackend.js';
import {KeyboardController} from './keyboardController.js';
import {probeCameraLux} from './lightSource.js';
import {loadSettings} from './schema.js';
import {ScreenController} from './screenController.js';

const POWER_SCHEMA = 'org.gnome.settings-daemon.plugins.power';
const SCREENSAVER_NAME = 'org.freedesktop.ScreenSaver';
const SCREENSAVER_PATH = '/org/freedesktop/ScreenSaver';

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

/**
 * Observe session lock state independently of screen-backlight discovery.
 * Uses org.freedesktop.ScreenSaver (updated by KDE Plasma's locker and other desktops).
 * Returns true (locked), false (unlocked), or null (unknown).
 */
export class ServiceLockMonitor {
    constructor({createProxy = null} = {}) {
        this._createProxy = createProxy ?? ((cancellable, done) => {
            new ScreenSaverProxy(Gio.DBus.session, SCREENSAVER_NAME, SCREENSAVER_PATH, done, cancellable);
        });
        this._locked = null;
        this._proxy = null;
        this._signalId = 0;
        this._ownerId = 0;
        this._cancellable = null;
        this._onChanged = () => {};
        this._started = false;
        this._queryGeneration = 0;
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
        this._queryGeneration++;
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        this._createProxy(cancellable, (proxy, error) => {
            if (!this._started || cancellable !== this._cancellable)
                return;
            if (error || !proxy) {
                this._setLocked(null);
                return;
            }
            this._proxy = proxy;
            this._signalId = proxy.connect('g-signal', (_p, _sender, signal, parameters) => {
                if (signal === 'ActiveChanged') {
                    this._queryGeneration++;
                    const [active] = parameters.deep_unpack();
                    this._setLocked(!!active);
                }
            });
            this._ownerId = proxy.connect('notify::g-name-owner', () => this._onOwnerChanged());
            this._onOwnerChanged();
        });
    }

    _onOwnerChanged() {
        this._queryGeneration++;
        this._setLocked(null);
        if (!this._started || !this._proxy?.get_name_owner())
            return;
        const generation = this._queryGeneration;
        this._proxy.GetActiveRemote((result, error) => {
            if (!this._started || generation !== this._queryGeneration)
                return;
            if (error || !Array.isArray(result) || typeof result[0] !== 'boolean') {
                this._setLocked(null);
                return;
            }
            this._setLocked(result[0]);
        });
    }

    _setLocked(next) {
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
        if (this._proxy) {
            if (this._signalId)
                this._proxy.disconnect(this._signalId);
            if (this._ownerId)
                this._proxy.disconnect(this._ownerId);
            this._proxy = null;
        }
        this._signalId = 0;
        this._ownerId = 0;
        this._locked = null;
        this._onChanged = () => {};
    }
}

export function selectScreenBackend({hasKde = null, makeKde = () => new KdeScreenBackend(),
    makeGeneric = () => new GenericScreenBackend()} = {}) {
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
    return useKde ? makeKde() : makeGeneric();
}

export function createServiceSession({
    settings,
    backend,
    keyboard = null,
    lockMonitor = new ServiceLockMonitor(),
    probeCamera = probeCameraLux,
} = {}) {
    let screen;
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
            lockMonitor.start(() => screen.onLockStateChanged());
            kb.enable();
            screen.start();
            backend.start(screen);
        },
        stop() {
            backend.stop();
            screen.stop();
            kb.disable();
            lockMonitor.stop();
        },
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

    session.start();
    for (const signal of [15, 2]) { // SIGTERM, SIGINT
        GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, signal, () => {
            loop.quit();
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
