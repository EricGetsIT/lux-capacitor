// SPDX-License-Identifier: GPL-3.0-or-later
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    limitedCurve, normalizeLightReading, parseAnchors, preferredBrightness, removePreference,
} from './brightnessModel.js';
import {
    detectLocation, listCameras, liveReadingPath, readLiveReading, resolveGraphReading,
} from './lightSource.js';

const SPEEDS = [['subtle', 'Subtle'], ['normal', 'Normal'], ['fast', 'Fast']];
const SENSITIVITIES = [['low', 'Low'], ['normal', 'Normal'], ['high', 'High']];
const LIGHT_SOURCES = [
    ['auto', 'Auto'],
    ['sensor', 'Light sensor'],
    ['sun', 'Sun position'],
    ['camera', 'Webcam (beta)'],
    ['hybrid', 'Hybrid (Webcam + Sun)'],
];
const IDLE_TIMEOUTS = [[0, 'Off'], [5, '5 seconds'], [10, '10 seconds'],
    [30, '30 seconds'], [60, '1 minute'], [300, '5 minutes']];
const GRAPH_MAX_LUX = 2000;
const KEYBOARD_KEYS = ['keyboard-idle-timeout', 'keyboard-dark-lux'];
const SENSOR_NAME = 'net.hadess.SensorProxy';

// Bind a ComboRow to a settings key through a fixed list of [value, label].
// Numeric values are stored as integers, all others as strings.
function comboRow(settings, track, key, title, subtitle, choices) {
    const numeric = typeof choices[0][0] === 'number';
    const read = () => numeric ? settings.get_int(key) : settings.get_string(key);
    const write = value => numeric ? settings.set_int(key, value) : settings.set_string(key, value);
    const row = new Adw.ComboRow({
        title, subtitle,
        model: Gtk.StringList.new(choices.map(([, label]) => label)),
    });
    const sync = () => {
        const index = choices.findIndex(([value]) => value === read());
        row.selected = Math.max(0, index);
    };
    sync();
    row.connect('notify::selected', () => {
        const [value] = choices[row.selected] ?? choices[0];
        if (value !== read())
            write(value);
    });
    track(settings, `changed::${key}`, sync);
    return row;
}

function buttonRow(title, onActivated, {destructive = false} = {}) {
    if (Adw.ButtonRow) {
        const row = new Adw.ButtonRow({title});
        if (destructive)
            row.add_css_class('destructive-action');
        row.connect('activated', onActivated);
        return row;
    }
    const button = new Gtk.Button({label: title, valign: Gtk.Align.CENTER, hexpand: true});
    if (destructive)
        button.add_css_class('destructive-action');
    button.connect('clicked', onActivated);
    return new Adw.PreferencesRow({child: button, activatable: false});
}

function accentColor(style) {
    if (typeof style.get_accent_color_rgba === 'function')
        return style.get_accent_color_rgba();
    return {red: 0.21, green: 0.52, blue: 0.89};
}

function spinRow(settings, track, key, title, subtitle, min, max, onChanged = () => {}) {
    const row = Adw.SpinRow.new_with_range(min, max, 1);
    Object.assign(row, {title, subtitle});
    const sync = () => {
        row.value = settings.get_int(key);
    };
    sync();
    row.connect('notify::value', () => {
        const value = Math.round(row.value);
        if (value !== settings.get_int(key)) {
            settings.set_int(key, value);
            onChanged(value);
        }
    });
    track(settings, `changed::${key}`, sync);
    return row;
}

function watchLight(window, track, onLux) {
    const cancellable = new Gio.Cancellable();
    let proxy;
    let claim = null;
    const release = () => {
        // Release a pending claim too. D-Bus delivers the two calls in order.
        if (claim && claim.owner === proxy.get_name_owner())
            proxy.call('ReleaseLight', null, Gio.DBusCallFlags.NO_AUTO_START, -1, null, null);
        claim = null;
    };
    const read = name => proxy.get_cached_property(name)?.deep_unpack();
    const sync = () => {
        const owner = proxy.get_name_owner();
        if (!owner || !read('HasAmbientLight')) {
            release();
            onLux(null);
        } else if (claim?.owner !== owner) {
            const request = {owner, ready: false};
            claim = request;
            onLux(null);
            proxy.call('ClaimLight', null, Gio.DBusCallFlags.NONE, -1, null, (source, res) => {
                try {
                    source.call_finish(res);
                } catch {
                    if (claim === request)
                        claim = null;
                    return;
                }
                if (claim === request) {
                    claim.ready = true;
                    sync();
                }
            });
        } else if (claim.ready) {
            const lux = normalizeLightReading(read('LightLevel'), read('LightLevelUnit'));
            if (lux !== null)
                onLux(lux);
        }
    };

    track(window, 'close-request', () => {
        release();
        cancellable.cancel();
        return false;
    });

    Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, null,
        SENSOR_NAME, '/net/hadess/SensorProxy', SENSOR_NAME, cancellable, (_source, result) => {
            try {
                proxy = Gio.DBusProxy.new_for_bus_finish(result);
            } catch {
                return; // No system bus, or the window already closed.
            }
            if (cancellable.is_cancelled())
                return;
            track(proxy, 'g-properties-changed', sync);
            track(proxy, 'notify::g-name-owner', sync);
            sync();
        });
}

function watchLiveReading(window, track, onReading) {
    const path = liveReadingPath();
    const file = Gio.File.new_for_path(path);
    const cancellable = new Gio.Cancellable();
    let monitor = null;
    const emit = () => onReading(readLiveReading(path));

    try {
        monitor = file.monitor_file(Gio.FileMonitorFlags.NONE, cancellable);
        track(monitor, 'changed', (_mon, _file, _other, event) => {
            if (event === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
                event === Gio.FileMonitorEvent.CREATED ||
                event === Gio.FileMonitorEvent.DELETED ||
                event === Gio.FileMonitorEvent.MOVED_IN)
                emit();
        });
    } catch {
        // Fall back to periodic refresh if file monitoring is unavailable.
    }

    const timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 15, () => {
        emit();
        return GLib.SOURCE_CONTINUE;
    });
    track(window, 'close-request', () => {
        GLib.source_remove(timerId);
        monitor?.cancel();
        cancellable.cancel();
        return false;
    });
    emit();
}

function curveGraph(window, settings, track) {
    const area = new Gtk.DrawingArea({content_height: 180, hexpand: true,
        margin_top: 12, margin_bottom: 12, margin_start: 12, margin_end: 12});
    const nowLabel = new Gtk.Label({css_classes: ['dim-label'], margin_bottom: 12});
    let sensorLux = null;
    let liveReading = null;
    let currentLux = null;
    let currentBrightness = null;
    let graphBaseMaxLux = GRAPH_MAX_LUX;
    let anchors;
    let limits;
    const refresh = () => {
        const configured = settings.get_string('light-source');
        const state = resolveGraphReading({configured, sensorLux, liveReading, settings});
        currentLux = state.lux;
        graphBaseMaxLux = state.maxLux;
        currentBrightness = currentLux === null ? null : preferredBrightness(currentLux, anchors, limits);
        const pct = currentBrightness === null ? null : Math.round(currentBrightness * 100);
        if (currentLux === null) {
            nowLabel.label = 'No light sensor found';
        } else if (state.mode === 'sun') {
            nowLabel.label = `Sun position (${Math.round(state.elevation)}°): ${Math.round(currentLux)} lux → ${pct}%`;
        } else if (state.mode === 'camera') {
            nowLabel.label = `Webcam: ${Math.round(currentLux)} lux → ${pct}%`;
        } else if (state.mode === 'camera-fallback') {
            nowLabel.label = `Webcam (sun fallback): ${Math.round(currentLux)} lux → ${pct}%`;
        } else if (state.mode === 'hybrid') {
            nowLabel.label = `Hybrid (Webcam + Sun ${Math.round(state.elevation)}°): ${Math.round(currentLux)} lux → ${pct}%`;
        } else if (state.mode === 'hybrid-fallback') {
            nowLabel.label = `Hybrid (sun fallback, ${Math.round(state.elevation)}°): ${Math.round(currentLux)} lux → ${pct}%`;
        } else {
            nowLabel.label = `Light sensor: ${Math.round(currentLux)} lux → ${pct}%`;
        }
        area.queue_draw();
    };
    const syncSettings = () => {
        anchors = parseAnchors(settings.get_string('anchors'));
        limits = {
            min: settings.get_int('screen-min-brightness') / 100,
            max: settings.get_int('screen-max-brightness') / 100,
        };
        refresh();
    };
    syncSettings();
    for (const key of ['anchors', 'screen-min-brightness', 'screen-max-brightness',
        'light-source', 'use-manual-location', 'manual-latitude', 'manual-longitude'])
        track(settings, `changed::${key}`, syncSettings);
    const style = Adw.StyleManager.get_default();
    if (typeof style.get_accent_color_rgba === 'function')
        track(style, 'notify::accent-color', () => area.queue_draw());
    watchLight(window, track, lux => {
        if (sensorLux !== lux) {
            sensorLux = lux;
            refresh();
        }
    });
    watchLiveReading(window, track, reading => {
        liveReading = reading;
        refresh();
    });

    area.set_draw_func((_area, cr, fullWidth, fullHeight) => {
        // Leave room for the percentage labels and the ring at the plot edges.
        const left = 34;
        const pad = 8;
        const width = fullWidth - left - pad;
        const height = fullHeight - 2 * pad;
        const maxLux = Math.max(graphBaseMaxLux, currentLux ?? 0, ...anchors.map(a => a.lux));
        const logMax = Math.log1p(maxLux);
        const toX = lux => Math.log1p(lux) / logMax * width;
        cr.translate(left, pad);
        const fg = area.get_color();
        const accent = accentColor(style);
        const plot = brightness => {
            for (let px = 0; px <= width; px += 2) {
                const lux = Math.expm1(px / width * logMax);
                const y = height - brightness(lux) * height;
                if (px === 0)
                    cr.moveTo(px, y);
                else
                    cr.lineTo(px, y);
            }
            cr.stroke();
        };

        cr.setLineWidth(1);
        cr.setSourceRGBA(fg.red, fg.green, fg.blue, 0.15);
        for (const lux of [1, 10, 100, 1000]) {
            cr.moveTo(toX(lux), 0);
            cr.lineTo(toX(lux), height);
        }
        cr.stroke();

        cr.moveTo(0, 0);
        cr.lineTo(width, 0);
        cr.moveTo(0, height);
        cr.lineTo(width, height);
        cr.stroke();

        cr.setSourceRGBA(fg.red, fg.green, fg.blue, 0.6);
        cr.setFontSize(11);
        for (const lux of [1, 10, 100, 1000]) {
            // Keep the last label inside the graph instead of clipping it.
            const label = `${lux} lux`;
            const labelWidth = cr.textExtents(label).xAdvance;
            cr.moveTo(Math.min(toX(lux) + 4, width - labelWidth), height - 4);
            cr.showText(label);
        }
        for (const [label, y] of [['100%', 10], ['0%', height]]) {
            cr.moveTo(-left, y);
            cr.showText(label);
        }

        cr.setDash([4, 4], 0);
        cr.setLineWidth(1.5);
        cr.setSourceRGBA(fg.red, fg.green, fg.blue, 0.45);
        plot(lux => limitedCurve(lux, limits));
        cr.setDash([], 0);

        cr.setLineWidth(2.5);
        cr.setSourceRGBA(accent.red, accent.green, accent.blue, 1);
        plot(lux => preferredBrightness(lux, anchors, limits));
        for (const anchor of anchors) {
            cr.arc(toX(Math.min(anchor.lux, maxLux)),
                height - anchor.brightness * height, 4.5, 0, 2 * Math.PI);
            cr.fill();
        }
        if (currentLux !== null) {
            const x = toX(currentLux);
            const y = height * (1 - currentBrightness);
            cr.setLineWidth(1);
            cr.setSourceRGBA(accent.red, accent.green, accent.blue, 0.6);
            cr.moveTo(x, 0);
            cr.lineTo(x, height);
            cr.stroke();
            cr.setLineWidth(2);
            cr.setSourceRGBA(accent.red, accent.green, accent.blue, 1);
            cr.arc(x, y, 6.5, 0, 2 * Math.PI);
            cr.stroke();
        }
        cr.$dispose();
    });
    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
    box.append(area);
    box.append(nowLabel);
    return new Adw.PreferencesRow({child: box, activatable: false});
}

function addLearnedPoints(group, window, settings, track, footer) {
    const rows = [];
    const read = () => parseAnchors(settings.get_string('anchors'));
    const rebuild = () => {
        for (const row of rows.splice(0))
            group.remove(row);
        const anchors = read().sort((a, b) => a.lux - b.lux);
        for (const {lux, brightness} of anchors) {
            const title = `${Math.round(lux)} lux`;
            const row = new Adw.ActionRow({title,
                subtitle: `${Math.round(brightness * 100)}% brightness`});
            const remove = new Gtk.Button({icon_name: 'user-trash-symbolic', css_classes: ['flat'],
                valign: Gtk.Align.CENTER, tooltip_text: 'Remove this point'});
            remove.update_property([Gtk.AccessibleProperty.LABEL], ['Remove this point']);
            remove.connect('clicked', () => {
                const current = read();
                const remaining = removePreference(current, lux);
                if (remaining.length === current.length)
                    return;
                if (remaining.length === 0)
                    settings.set_string('anchor-unit', '');
                settings.set_string('anchors', JSON.stringify(remaining));
                window.add_toast(new Adw.Toast({title: `Removed learned point at ${title}`}));
            });
            row.add_suffix(remove);
            rows.push(row);
        }
        if (!rows.length) {
            rows.push(new Adw.ActionRow({
                title: 'No learned points yet. Adjust the brightness while Auto is on to add one.',
            }));
        }
        // Keep the reset button below the list.
        rows.push(footer);
        for (const row of rows)
            group.add(row);
    };
    rebuild();
    track(settings, 'changed::anchors', rebuild);
}

export function buildPreferences(window, settings, {service = false, kde = false} = {}) {
    const standalone = service || kde;
    window._settings = settings;
    const page = new Adw.PreferencesPage();
    const connections = [];
    function track(object, signal, callback) {
        connections.push([object, object.connect(signal, callback)]);
    }

    if (standalone) {
        const auto = new Adw.PreferencesGroup({title: 'Auto Brightness'});
        for (const [title, key] of [['Screen', 'enabled'], ['Keyboard', 'keyboard-auto-enabled']]) {
            const row = new Adw.SwitchRow({title});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            auto.add(row);
        }
        page.add(auto);
    }

    const screen = new Adw.PreferencesGroup({title: 'Screen'});
    screen.add(comboRow(settings, track, 'transition-speed', 'Transition speed',
        'Brighten / dim fade: Subtle ≈3 s / 7 s, Normal ≈1.5 s / 3.5 s, Fast ≈0.8 s / 2 s',
        SPEEDS));
    screen.add(comboRow(settings, track, 'light-sensitivity', 'Light sensitivity',
        'How much the light must change first: Low ≈30%, Normal ≈15%, High ≈7%',
        SENSITIVITIES));
    screen.add(spinRow(settings, track, 'screen-min-brightness', 'Minimum brightness',
        'Lower limit for Auto\'s default curve, in percent. Your own adjustments still apply',
        0, 100, value => {
            if (value > settings.get_int('screen-max-brightness'))
                settings.set_int('screen-max-brightness', value);
        }));
    screen.add(spinRow(settings, track, 'screen-max-brightness', 'Maximum brightness',
        'Upper limit for Auto\'s default curve, in percent. Your own adjustments still apply',
        0, 100, value => {
            if (value < settings.get_int('screen-min-brightness'))
                settings.set_int('screen-min-brightness', value);
        }));
    const battery = new Adw.SwitchRow({title: 'Slightly dim on battery',
        subtitle: 'Reduces Auto brightness to 85% while unplugged'});
    settings.bind('dim-on-battery', battery, 'active', Gio.SettingsBindFlags.DEFAULT);
    screen.add(battery);
    page.add(screen);

    const learned = new Adw.PreferencesGroup({title: 'Learned brightness',
        description: 'The dashed curve is the default. The ring marks current light on the solid Auto curve. ' +
            'Remove dots individually or turn screen Auto off to clear them all.'});
    learned.add(curveGraph(window, settings, track));
    const resetScreen = buttonRow('Reset Learned Screen Brightness', () => {
        settings.set_string('anchors', '[]');
        settings.set_string('anchor-unit', '');
        window.add_toast(new Adw.Toast({title: 'Learned screen brightness reset'}));
    }, {destructive: true});
    addLearnedPoints(learned, window, settings, track, resetScreen);
    page.add(learned);

    const lightSourceGroup = new Adw.PreferencesGroup({title: 'Light source',
        description: 'Used when your laptop has no ambient light sensor, or if you prefer sun or webcam estimates.'});
    lightSourceGroup.add(comboRow(settings, track, 'light-source', 'Source',
        'Auto uses the light sensor when available and falls back to sun position', LIGHT_SOURCES));
    const camInterval = spinRow(settings, track, 'camera-interval-minutes', 'Webcam interval (minutes)',
        'Briefly activates the webcam (indicator light blinks) and uses a little battery', 1, 30);
    lightSourceGroup.add(camInterval);
    const cameras = [['', 'Default'], ...listCameras()];
    const savedCamera = settings.get_string('camera-device');
    if (!cameras.some(([device]) => device === savedCamera))
        cameras.push([savedCamera, 'Saved webcam (not connected)']);
    const camDevice = comboRow(settings, track, 'camera-device', 'Webcam',
        'Without this webcam, brightness follows the sun position', cameras);
    lightSourceGroup.add(camDevice);
    const manualLoc = new Adw.SwitchRow({title: 'Manual location'});
    settings.bind('use-manual-location', manualLoc, 'active', Gio.SettingsBindFlags.DEFAULT);
    lightSourceGroup.add(manualLoc);
    const latRow = Adw.SpinRow.new_with_range(-90, 90, 0.1);
    Object.assign(latRow, {title: 'Latitude', digits: 2});
    const lonRow = Adw.SpinRow.new_with_range(-180, 180, 0.1);
    Object.assign(lonRow, {title: 'Longitude', digits: 2});
    const bindDouble = (row, key) => {
        const sync = () => { row.value = settings.get_double(key); };
        sync();
        row.connect('notify::value', () => {
            if (Math.abs(row.value - settings.get_double(key)) > 1e-4)
                settings.set_double(key, row.value);
        });
        track(settings, `changed::${key}`, sync);
    };
    bindDouble(latRow, 'manual-latitude');
    bindDouble(lonRow, 'manual-longitude');
    lightSourceGroup.add(latRow);
    lightSourceGroup.add(lonRow);
    const syncLocationUI = () => {
        const isManual = settings.get_boolean('use-manual-location');
        const loc = detectLocation({settings});
        manualLoc.subtitle = isManual
            ? `Using ${loc.latitude.toFixed(1)}°, ${loc.longitude.toFixed(1)}°`
            : `Auto (${loc.source === 'timezone' ? loc.timezone : loc.source}: ${loc.latitude.toFixed(1)}°, ${loc.longitude.toFixed(1)}°)`;
        latRow.visible = isManual;
        lonRow.visible = isManual;
        const source = settings.get_string('light-source');
        camInterval.visible = source === 'camera' || source === 'hybrid';
        camDevice.visible = camInterval.visible;
    };
    syncLocationUI();
    for (const key of ['light-source', 'use-manual-location', 'manual-latitude', 'manual-longitude'])
        track(settings, `changed::${key}`, syncLocationUI);
    page.add(lightSourceGroup);

    const keyboard = new Adw.PreferencesGroup({title: 'Keyboard',
        description: 'Fn+Space and the keyboard slider always switch to a manual level ' +
            'and turn keyboard Auto off.'});
    if (!standalone) {
        keyboard.add(comboRow(settings, track, 'keyboard-idle-timeout', 'Turn off when idle',
            'Only Auto\'s light; comes back on input',
            IDLE_TIMEOUTS));
    }
    keyboard.add(spinRow(settings, track, 'keyboard-dark-lux', 'Dark threshold',
        'Auto lights the keyboard below this many lux, and turns it off above 2.5× this',
        1, 200));
    const resetKeyboard = buttonRow('Reset Keyboard Settings', () => {
        for (const key of standalone ? ['keyboard-dark-lux'] : KEYBOARD_KEYS)
            settings.reset(key);
        window.add_toast(new Adw.Toast({title: 'Keyboard settings reset'}));
    });
    keyboard.add(resetKeyboard);
    page.add(keyboard);

    if (!standalone) {
        const popups = new Adw.PreferencesGroup({title: 'Popups'});
        const numbers = new Adw.SwitchRow({title: 'Show percentages',
            subtitle: 'Numbers on the brightness, volume and keyboard popups'});
        settings.bind('show-osd-numbers', numbers, 'active', Gio.SettingsBindFlags.DEFAULT);
        popups.add(numbers);
        page.add(popups);
    }

    window.add(page);
    window.connect('close-request', () => {
        for (const [object, id] of connections.splice(0))
            object.disconnect(id);
        return false;
    });
}
