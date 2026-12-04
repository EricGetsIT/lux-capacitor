// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GLibUnix from 'gi://GLibUnix';
import System from 'system';

import {GenericScreenBackend} from './genericScreenBackend.js';
import {KdeScreenBackend} from './kdeScreenBackend.js';
import {KeyboardController} from './keyboardController.js';
import {loadSettings} from './schema.js';
import {ScreenController} from './screenController.js';

const POWER_SCHEMA = 'org.gnome.settings-daemon.plugins.power';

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
    const backend = selectScreenBackend();
    const keyboard = new KeyboardController({settings, backend: 'upower', idleMonitor: null,
        onChanged: () => screen.onKeyboardChanged()});
    const screen = new ScreenController({settings, backend, keyboard,
        isLocked: () => !!backend.locked});
    const loop = new GLib.MainLoop(null, false);

    keyboard.enable();
    screen.start();
    backend.start(screen);
    for (const signal of [15, 2]) { // SIGTERM, SIGINT
        GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, signal, () => {
            loop.quit();
            return GLib.SOURCE_REMOVE;
        });
    }
    try {
        loop.run();
    } finally {
        backend.stop();
        screen.stop();
        keyboard.disable();
        restoreAmbient();
        Gio.Settings.sync();
    }
}
