// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {selectScreenBackend} from '../lux-capacitor@extensions/daemon.js';
import {
    GenericScreenBackend,
    fractionForRaw,
    isOwnWrite,
    pickBacklight,
    rawForFraction,
    shouldLearnExternal,
} from '../lux-capacitor@extensions/genericScreenBackend.js';
import {isUserChange, KdeScreenBackend} from '../lux-capacitor@extensions/kdeScreenBackend.js';
import {KeyboardController, discoverKeyboardBacklight} from '../lux-capacitor@extensions/keyboardController.js';
import {
    estimateCameraLux,
    parseZone1970Coordinates,
    resolveLightSource,
    sunElevation,
    sunElevationToLux,
} from '../lux-capacitor@extensions/lightSource.js';
import {ScreenController} from '../lux-capacitor@extensions/screenController.js';

function assert(condition, message) {
    if (!condition)
        throw new Error(message);
}

function test(name, run) {
    run();
    print(`PASS: ${name}`);
}

function writeFile(path, text) {
    const file = Gio.File.new_for_path(path);
    const parent = file.get_parent();
    if (!parent.query_exists(null))
        parent.make_directory_with_parents(null);
    file.replace_contents(text, null, false, Gio.FileCreateFlags.NONE, null);
}

function removeTree(path) {
    const file = Gio.File.new_for_path(path);
    if (!file.query_exists(null))
        return;
    const type = file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (type === Gio.FileType.DIRECTORY) {
        const iter = file.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let info;
        while ((info = iter.next_file(null)) !== null)
            removeTree(`${path}/${info.get_name()}`);
        iter.close(null);
    }
    file.delete(null);
}

function withTempDir(fn) {
    const dir = GLib.dir_make_tmp('lux-test-XXXXXX');
    try {
        fn(dir);
    } finally {
        removeTree(dir);
    }
}

test('pickBacklight prefers active DRM panels over ACPI stubs and disconnected GPUs', () => {
    withTempDir(dir => {
        writeFile(`${dir}/acpi_video0/max_brightness`, '100\n');
        writeFile(`${dir}/acpi_video0/brightness`, '50\n');
        writeFile(`${dir}/acpi_video0/type`, 'firmware\n');

        writeFile(`${dir}/nvidia_0/max_brightness`, '100\n');
        writeFile(`${dir}/nvidia_0/brightness`, '50\n');
        writeFile(`${dir}/nvidia_0/type`, 'raw\n');
        writeFile(`${dir}/nvidia_0/device/status`, 'disconnected\n');

        writeFile(`${dir}/amdgpu_bl1/max_brightness`, '65535\n');
        writeFile(`${dir}/amdgpu_bl1/brightness`, '32768\n');
        writeFile(`${dir}/amdgpu_bl1/type`, 'raw\n');
        writeFile(`${dir}/amdgpu_bl1/device/status`, 'connected\n');
        writeFile(`${dir}/amdgpu_bl1/device/enabled`, 'enabled\n');

        const chosen = pickBacklight(dir);
        assert(chosen.name === 'amdgpu_bl1', `expected amdgpu_bl1, got ${chosen?.name}`);
        assert(chosen.minRaw > 0, 'minRaw must keep a safe non-zero floor');
        assert(rawForFraction(0, chosen.max, chosen.minRaw) === chosen.minRaw, '0% must map to minRaw, not 0');
        assert(rawForFraction(1, chosen.max, chosen.minRaw) === chosen.max, '100% must map to max');
        assert(Math.abs(fractionForRaw(chosen.minRaw, chosen.max, chosen.minRaw) - 0) < 1e-6, 'minRaw maps to 0');
    });
});

test('pickBacklight falls back to firmware -> platform -> raw when no DRM metadata exists', () => {
    withTempDir(dir => {
        writeFile(`${dir}/intel_backlight/max_brightness`, '1000\n');
        writeFile(`${dir}/intel_backlight/brightness`, '500\n');
        writeFile(`${dir}/intel_backlight/type`, 'raw\n');

        writeFile(`${dir}/dell_backlight/max_brightness`, '15\n');
        writeFile(`${dir}/dell_backlight/brightness`, '8\n');
        writeFile(`${dir}/dell_backlight/type`, 'platform\n');

        assert(pickBacklight(dir).name === 'dell_backlight', 'platform should beat raw without DRM info');
    });
});

test('GenericScreenBackend writes via logind, skips unchanged writes, and respects idle/lock', () => {
    withTempDir(dir => {
        writeFile(`${dir}/intel_backlight/max_brightness`, '1000\n');
        writeFile(`${dir}/intel_backlight/brightness`, '500\n');
        writeFile(`${dir}/intel_backlight/type`, 'raw\n');

        const writes = [];
        const session = {
            IdleHint: false,
            LockedHint: false,
            handlers: new Map(),
            connect(sig, cb) { this.handlers.set(sig, cb); return 1; },
            disconnect() { this.handlers.clear(); },
            SetBrightnessRemote(sub, name, raw, done) {
                writes.push([sub, name, raw]);
                writeFile(`${dir}/intel_backlight/brightness`, `${raw}\n`);
                done(null, null);
            },
        };
        const backend = new GenericScreenBackend({
            sysfsDir: dir,
            makeUserProxy: () => ({Display: ['1', '/org/freedesktop/login1/session/_1']}),
            makeSessionProxy: () => session,
            learnHoldMs: 50,
        });
        let learned = 0;
        let retargeted = 0;
        backend.start({onUserChange: () => learned++, retarget: () => retargeted++});
        assert(retargeted === 1, 'start should retarget');
        const currentFrac = backend.value;
        backend.setSilently(currentFrac);
        assert(writes.length === 0, 'unchanged write should be skipped');

        backend.setSilently(0.8);
        assert(writes.length === 1 && writes[0][0] === 'backlight' && writes[0][1] === 'intel_backlight',
            'logind SetBrightness was not called');
        backend._poll();
        assert(learned === 0, 'own write must not schedule learning');

        // While idle & unlocked, writes are suppressed to avoid fighting desktop idle dimming.
        session.IdleHint = true;
        session.handlers.get('g-properties-changed')();
        backend.setSilently(0.2);
        assert(writes.length === 1, 'should not fight idle dimming');

        assert(!shouldLearnExternal({heldMs: 10_000, idle: true, locked: false}), 'idle must not learn');
        assert(!shouldLearnExternal({heldMs: 10_000, idle: false, locked: true}), 'locked must not learn');
        assert(shouldLearnExternal({heldMs: 10_000, idle: false, locked: false}), 'active hold should learn');
        assert(!isOwnWrite(123, [{raw: 123, expires: 100}], 200), 'expired own write must be dropped');

        backend.stop();
        assert(backend.value === null, 'stop must clear backend state');
    });
});

test('selectScreenBackend picks KdeScreenBackend on Plasma and GenericScreenBackend otherwise', () => {
    const fakeKde = new KdeScreenBackend({}, () => ({}));
    assert(selectScreenBackend({hasKde: true, makeKde: () => fakeKde}) === fakeKde, 'expected KDE backend');
    assert(selectScreenBackend({hasKde: false}) instanceof GenericScreenBackend, 'expected generic backend');
});

test('KDE isUserChange ignores PowerDevil DimDisplay and BrightnessControl', () => {
    assert(!isUserChange('lux-capacitor'), 'own context ignored');
    assert(!isUserChange('DimDisplay'), 'idle dimming ignored');
    assert(!isUserChange('BrightnessControl'), 'profile change ignored');
    assert(isUserChange(''), 'empty user slider context accepted');
    assert(isUserChange('IncreaseScreenBrightness'), 'brightness key accepted');
});

test('Non-Framework keyboard backlight discovery, full 100% range, and GNOME scaling work', () => {
    withTempDir(dir => {
        writeFile(`${dir}/tpacpi::kbd_backlight/brightness`, '1\n');
        writeFile(`${dir}/tpacpi::kbd_backlight/max_brightness`, '2\n');
        const found = discoverKeyboardBacklight(dir);
        assert(found && found.name === 'tpacpi::kbd_backlight' && found.maxBrightness === 2 && !found.isFramework,
            'failed to discover ThinkPad keyboard backlight');

        const settings = {auto: true, get_boolean: () => true, set_boolean() {}, get_int: () => 10};
        const writes = [];
        const kb = new KeyboardController({settings, backend: 'upower', backlight: found});
        kb._enabled = true;
        kb._keepPollingFast = () => {};
        kb._proxy = {
            get_name_owner: () => ':1.1',
            GetMaxBrightnessSync: () => [255],
            GetBrightnessSync: () => [0],
            call(_m, params, _f, _t, _c, done) {
                writes.push(...params.deep_unpack());
                done(this, {});
            },
            call_finish() {},
        };
        kb._onProxyOwnerChanged();
        kb._requestWrite(100);
        assert(writes.at(-1) === 255, `non-Framework 100% must write 255, got ${writes.at(-1)}`);

        // On GNOME with max_brightness=255, UPower raw value 128 should scale to ~50%, not be dropped.
        const gKb = new KeyboardController({
            settings, backend: 'gnome',
            backlight: {name: 'smc::kbd_backlight', path: `${dir}/missing`, maxBrightness: 255, isFramework: false},
        });
        gKb._enabled = true;
        gKb._available = true;
        gKb._onPowerSignal(128, 'external');
        assert(gKb.currentLevel === 50, `expected scaled 50%, got ${gKb.currentLevel}`);
    });
});

test('lightSource sun elevation, timezone lookup, source resolution, and camera estimation work', () => {
    assert(resolveLightSource('auto', true) === 'sensor', 'auto with sensor');
    assert(resolveLightSource('auto', false) === 'sun', 'auto without sensor');
    assert(resolveLightSource('sun', true) === 'sun', 'explicit sun');
    assert(resolveLightSource('camera', true) === 'camera', 'explicit camera');

    // Summer solstice solar noon in New York (~17:00 UTC) vs midnight (~05:00 UTC).
    const noon = sunElevation(new Date('2026-06-21T17:00:00Z'), 40.71, -74.01);
    const midnight = sunElevation(new Date('2026-06-21T05:00:00Z'), 40.71, -74.01);
    assert(noon > 60 && sunElevationToLux(noon) === 1000, `expected bright noon, got ${noon}`);
    assert(midnight < -15 && sunElevationToLux(midnight) === 0, `expected dark midnight, got ${midnight}`);
    const twilight = sunElevationToLux(-3);
    assert(twilight > 0 && twilight < 15, `expected twilight lux, got ${twilight}`);

    const tab = '# comment\nUS\t+404251-0740023\tAmerica/New_York\tEastern\nDE\t+5230+01322\tEurope/Berlin\n';
    const ny = parseZone1970Coordinates(tab, 'America/New_York');
    assert(ny && Math.abs(ny.latitude - 40.714) < 0.01 && Math.abs(ny.longitude - (-74.006)) < 0.01,
        'failed to parse DMS timezone coords');
    const berlin = parseZone1970Coordinates(tab, 'Europe/Berlin');
    assert(berlin && Math.abs(berlin.latitude - 52.5) < 0.01 && Math.abs(berlin.longitude - 13.367) < 0.01,
        'failed to parse DM timezone coords');

    const brightCam = estimateCameraLux({meanLuma: 150, exposureUs: 2000, gain: 1});
    const darkCam = estimateCameraLux({meanLuma: 80, exposureUs: 50_000, gain: 4});
    assert(brightCam > darkCam && darkCam > 0, `camera exposure estimate inverted: ${brightCam} vs ${darkCam}`);
});

test('ScreenController skips webcam capture while locked and falls back to sun', () => {
    const settings = {
        get_boolean: () => true,
        get_string: k => k === 'light-source' ? 'camera' : (k === 'anchors' ? '[]' : 'normal'),
        get_int: () => 5,
        set_string() {},
        connect: () => 1,
        disconnect() {},
    };
    let sunSamples = 0;
    const screen = new ScreenController({
        settings,
        backend: {value: 0.5, setSilently() {}},
        isLocked: () => true,
    });
    screen._destroyed = false;
    screen._sampleSun = () => { sunSamples++; };
    screen._sampleCamera();
    assert(sunSamples === 1 && !screen._cameraProbeCancel, 'locked screen must skip webcam and fall back to sun');
});
