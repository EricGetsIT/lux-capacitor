// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    ServiceLockMonitor,
    authoritativeLockerNames,
    createServiceSession,
    createShutdownHandler,
    isTrustedLockerDesktop,
    selectScreenBackend,
} from '../lux-capacitor@extensions/daemon.js';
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
    AmbientLightFilter,
    CAMERA_DEADBAND_SCALE,
    CAMERA_FADE_SCALE,
    screenFadeRate,
} from '../lux-capacitor@extensions/brightnessModel.js';
import {
    DdcScreenBackend, parseBrightness, parseDetectedBuses,
} from '../lux-capacitor@extensions/ddcScreenBackend.js';
import {
    combineHybridLux,
    detectLocation,
    estimateCameraLux,
    listCameras,
    parseZone1970Coordinates,
    probeCameraLux,
    readLiveReading,
    resolveGraphReading,
    resolveLightSource,
    sunElevation,
    sunElevationToLux,
    writeLiveReading,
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
    assert(selectScreenBackend({hasKde: false, hasBacklight: true, hasDdcutil: true}) instanceof GenericScreenBackend,
        'a laptop panel must win over DDC/CI');
    assert(selectScreenBackend({hasKde: false, hasBacklight: false, hasDdcutil: true}) instanceof DdcScreenBackend,
        'expected the external monitor backend');
    assert(selectScreenBackend({hasKde: false, hasBacklight: false, hasDdcutil: false}) instanceof GenericScreenBackend,
        'expected generic backend without ddcutil');
    assert(selectScreenBackend({hasKde: false, hasBacklight: false, hasDdcutil: true, desktop: 'KDE',
        makeKde: () => fakeKde}) === fakeKde, 'DDC/CI competes with a late PowerDevil');
});

const DETECTED = `Display 1
   I2C bus:          /dev/i2c-4
   DRM connector:    card1-DP-1
   Monitor:          GBT:G34WQC A:

Invalid display
   I2C bus:          /dev/i2c-5
   DRM connector:    card1-eDP-1

Display 2
   I2C bus:          /dev/i2c-7
   Monitor:          DEL:U2720Q:
`;

function ddcFixture() {
    const levels = {4: [50, 100], 7: [40, 80]};
    const pending = [];
    const writes = [];
    const events = [];
    const f = {levels, pending, writes, events, broken: [], screen: {
        autoEnabled: true, retarget: () => events.push('retarget'), onUserChange: () => events.push('user')}};
    f.backend = new DdcScreenBackend({settleMs: 5, run(args, _cancellable, done) {
        assert(!pending.length, 'two ddcutil commands ran at once');
        pending.push(() => {
            const bus = args.at(-1);
            if (f.broken.includes(bus) || f.broken.includes(args[0])) {
                done(null);
            } else if (args[0] === 'detect') {
                done(DETECTED);
            } else if (args[0] === 'getvcp') {
                done(`VCP 10 C ${levels[bus].join(' ')}\n`);
            } else {
                writes.push(`${bus}:${args[2]}`);
                levels[bus][0] = Number(args[2]);
                done('');
            }
        });
    }});
    f.step = () => pending.shift()();
    f.drain = () => {
        while (pending.length)
            f.step();
    };
    f.settle = () => {
        while (f.backend._write.pending)
            GLib.MainContext.default().iteration(true);
    };
    f.backend.start(f.screen);
    return f;
}

test('DDC/CI output parsing skips unusable monitors and unreadable levels', () => {
    assert(parseDetectedBuses(DETECTED).join() === '4,7', 'wrong monitor list');
    assert(parseDetectedBuses('No displays found.\n').length === 0, 'monitor invented');
    const {raw, max} = parseBrightness('VCP 10 C 50 100\n');
    assert(raw === 50 && max === 100, 'wrong level');
    for (const text of ['VCP 10 ERR\n', 'VCP 10 C 0 0\n', ''])
        assert(parseBrightness(text) === null, `accepted ${JSON.stringify(text)}`);
});

test('DDC/CI writes once per monitor, one command at a time, and ends at the newest level', () => {
    const f = ddcFixture();
    assert(f.backend.value === null, 'level reported before detection');
    f.drain();
    assert(f.backend.value === 0.5 && f.events.join() === 'retarget', 'detection did not retarget Auto');
    for (let level = 50; level <= 75; level++)
        f.backend.setSilently(level / 100);
    f.settle();
    // A newer level arrives while the first monitor is still being written.
    f.backend.setSilently(0.25);
    f.settle();
    f.drain();
    assert(f.writes.join() === '4:75,7:60,4:25,7:20', `unexpected writes: ${f.writes}`);
    f.backend.stop();
});

test('DDC/CI learns monitor button changes, ignores rounding, and recovers from a sleeping monitor', () => {
    const f = ddcFixture();
    f.drain();
    f.levels[4][0] = 51;
    f.backend._poll();
    f.drain();
    assert(f.events.join() === 'retarget', 'rounding was learned');
    f.levels[4][0] = 80;
    f.backend._poll();
    f.drain();
    assert(f.events.join() === 'retarget,user' && f.backend.value === 0.8, 'button change was missed');
    f.settle();
    f.drain();
    assert(f.writes.join() === '4:80,7:64', 'the second monitor did not follow the first');
    f.broken = ['getvcp'];
    f.backend._poll();
    f.drain();
    assert(f.backend.value === null, 'sleeping monitor still has a level');
    f.backend.setSilently(0.3);
    assert(!f.backend._write.pending, 'wrote to a sleeping monitor');
    f.broken = [];
    f.backend._detect();
    f.drain();
    assert(f.backend.value === 0.8 && f.events.at(-1) === 'retarget', 'monitor did not recover');
    f.backend._poll();
    f.backend.stop();
    assert(!f.backend._timerId && f.backend.value === null, 'stop left a timer behind');
});

test('DDC/CI aligns monitors, survives one bad monitor, and drops a write after Auto is switched off', () => {
    const f = ddcFixture();
    f.levels[7][0] = 10;
    f.drain();
    f.settle();
    f.drain();
    assert(f.writes.join() === '4:50,7:40', `monitors were not aligned: ${f.writes}`);
    f.broken = ['4'];
    f.backend.setSilently(0.75);
    f.settle();
    f.drain();
    assert(f.levels[7][0] === 60 && f.backend.value === 0.75, 'one bad monitor stopped the other');
    f.backend.setSilently(0.25);
    f.screen.autoEnabled = false;
    f.settle();
    f.drain();
    assert(f.levels[7][0] === 60 && f.backend.value === 0.75, 'wrote after Auto was switched off');
    assert(!f.events.includes('user'), 'an Auto level was learned');
    f.backend.stop();
});

test('DDC/CI does not learn its own write on a monitor with coarse steps', () => {
    const f = ddcFixture();
    f.levels[4] = [5, 10];
    f.drain();
    f.backend.setSilently(0.23);
    f.settle();
    f.drain();
    f.backend._poll();
    f.drain();
    assert(f.levels[4][0] === 2 && !f.events.includes('user'), 'rounded write was learned');
    f.backend.stop();
});

test('Auto reaches its target in one write where every write is costly', () => {
    const levels = [];
    const backend = {value: 0.5, instant: true, setSilently(level) { levels.push(this.value = level); }};
    const screen = new ScreenController({settings: {}, backend});
    Object.assign(screen, {_autoEnabled: true, _speed: 'normal', _target: 0.08, _level: null, _holdUntil: 0});
    screen._lastTick = GLib.get_monotonic_time() - 33_000;
    assert(screen._tick() === GLib.SOURCE_REMOVE && levels.join() === '0.08', `faded: ${levels}`);
});

test('Webcams are listed once with a stable path and a name', () => {
    withTempDir(dir => {
        for (const [node, index, name] of [['video0', 0, 'Logitech BRIO'], ['video1', 1, 'Logitech BRIO'],
            ['video4', 0, 'ShadowCast 3']]) {
            writeFile(`${dir}/sys/${node}/index`, `${index}\n`);
            writeFile(`${dir}/sys/${node}/name`, `${name}\n`);
        }
        writeFile(`${dir}/sys/video6/index`, '0\n');
        for (const [link, node] of [['by-id/brio', 'video0'], ['by-path/usb-1', 'video0'], ['by-path/usb-2', 'video4']]) {
            GLib.mkdir_with_parents(GLib.path_get_dirname(`${dir}/${link}`), 0o700);
            Gio.File.new_for_path(`${dir}/${link}`).make_symbolic_link(`../../${node}`, null);
        }
        const cameras = listCameras({sysfsDir: `${dir}/sys`, linkDir: dir});
        assert(JSON.stringify(cameras) === JSON.stringify([[`${dir}/by-id/brio`, 'Logitech BRIO'],
            [`${dir}/by-path/usb-2`, 'ShadowCast 3'], ['/dev/video6', 'video6']]),
        `unexpected list: ${JSON.stringify(cameras)}`);
        assert(listCameras({sysfsDir: `${dir}/none`, linkDir: `${dir}/none`}).length === 0, 'camera invented');
    });
});

test('Choosing another webcam samples it at once', () => {
    const settings = createFakeSettings({'light-source': 'camera', 'camera-device': ''});
    const used = [];
    const screen = new ScreenController({settings, backend: {value: 0.5, setSilently() {}},
        getLockState: () => false, publishReading() {},
        probeCamera: (_callback, {devicePath}) => {
            used.push(devicePath);
            return {cancel() {}, whenStopped: fn => fn()};
        }});
    screen._connectSensor = () => {};
    screen._connectUPower = () => {};
    screen.start();
    screen._lidState = 'lidless';
    screen._onCameraEligibilityChanged();
    settings.set_string('camera-device', '/dev/video4');
    assert(used.join() === ',/dev/video4', `sampled ${JSON.stringify(used)}`);
    screen.stop();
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

test('detectLocation finds Europe/Amsterdam in zone.tab when zone1970.tab omits it', () => {
    withTempDir(dir => {
        const zoneTabPath = `${dir}/zone1970.tab`;
        const fallbackZoneTabPath = `${dir}/zone.tab`;
        writeFile(zoneTabPath, 'BE,NL\t+5050+00420\tEurope/Brussels\n');
        writeFile(fallbackZoneTabPath, 'NL\t+5222+00454\tEurope/Amsterdam\n');
        const loc = detectLocation({zoneTabPath, fallbackZoneTabPath, timezone: 'Europe/Amsterdam'});
        assert(loc.source === 'timezone' && Math.abs(loc.latitude - 52.37) < 0.01 &&
            Math.abs(loc.longitude - 4.9) < 0.01, `unexpected Amsterdam location: ${JSON.stringify(loc)}`);
    });
});

function createFakeSettings(initial = {}) {
    const values = {
        enabled: true,
        'keyboard-auto-enabled': false,
        'light-source': 'camera',
        'camera-interval-minutes': 5,
        'use-manual-location': false,
        'manual-latitude': 0,
        'manual-longitude': 0,
        anchors: '[]',
        'anchor-unit': '',
        'transition-speed': 'normal',
        'light-sensitivity': 'normal',
        'screen-min-brightness': 0,
        'screen-max-brightness': 100,
        'dim-on-battery': false,
        'keyboard-idle-timeout': 0,
        'keyboard-dark-lux': 10,
        ...initial,
    };
    const handlers = new Map();
    let nextId = 1;
    const emit = key => {
        for (const [id, entry] of [...handlers]) {
            if (entry.signal === `changed::${key}`)
                entry.cb();
        }
    };
    return {
        get_boolean: k => !!values[k],
        set_boolean(k, v) { values[k] = !!v; emit(k); },
        get_string: k => values[k] ?? '',
        set_string(k, v) { values[k] = String(v); emit(k); },
        get_int: k => values[k] ?? 0,
        set_int(k, v) { values[k] = v; emit(k); },
        get_double: k => values[k] ?? 0,
        set_double(k, v) { values[k] = v; emit(k); },
        connect(signal, cb) { const id = nextId++; handlers.set(id, {signal, cb}); return id; },
        disconnect(id) { handlers.delete(id); },
    };
}

function createFakeScreenSaver({
    desktop = 'KDE',
    trustedScreenSaver = undefined,
    screenSaverOwner = ':1.50',
    lockerOwners = undefined,
    logindLocked = false,
    autoConnectLogind = true,
    logindError = null,
    autoResolveLocker = true,
} = {}) {
    let owner = screenSaverOwner;
    let userOwner = ':1.51';
    let sessionOwner = ':1.52';
    let sessionPath = '/org/freedesktop/login1/session/_1';
    let currentLogindLocked = logindLocked;
    let pendingGetActive = [];
    let pendingNameOwners = [];
    let pendingSessionCallbacks = [];
    const handlers = new Map();
    const userHandlers = new Map();
    const sessionHandlers = new Map();
    let nextId = 1;
    let createCb = null;
    let createUserCb = null;
    const effectiveDesktop = trustedScreenSaver === false ? 'Hyprland' : desktop;
    const resolvedLockerOwners = lockerOwners ?? Object.fromEntries(
        authoritativeLockerNames(effectiveDesktop).map(name => [name, screenSaverOwner]));

    const proxy = {
        get_name_owner: () => owner,
        connect(sig, cb) { const id = nextId++; handlers.set(id, {sig, cb}); return id; },
        disconnect(id) { handlers.delete(id); },
        GetActiveRemote(cb) { pendingGetActive.push(cb); },
    };
    const userProxy = {
        get Display() { return ['1', sessionPath]; },
        get_name_owner: () => userOwner,
        connect(sig, cb) { const id = nextId++; userHandlers.set(id, {sig, cb}); return id; },
        disconnect(id) { userHandlers.delete(id); },
    };
    const makeSessionProxy = () => ({
        get_name_owner: () => sessionOwner,
        get_cached_property(name) {
            if (name !== 'LockedHint' || typeof currentLogindLocked !== 'boolean')
                return null;
            return new GLib.Variant('b', currentLogindLocked);
        },
        connect(sig, cb) { const id = nextId++; sessionHandlers.set(id, {sig, cb}); return id; },
        disconnect(id) { sessionHandlers.delete(id); },
    });
    let sessionProxy = makeSessionProxy();
    const emit = (map, target, sig, ...args) => {
        for (const [, h] of [...map]) {
            if (h.sig === sig)
                h.cb(target, ...args);
        }
    };
    const monitor = new ServiceLockMonitor({
        desktop: effectiveDesktop,
        createProxy(_cancellable, done) { createCb = done; },
        getNameOwner(busName, _cancellable, done) {
            const resolved = resolvedLockerOwners[busName] ?? null;
            if (autoResolveLocker)
                done(resolved, resolved ? null : new Error('no owner'));
            else
                pendingNameOwners.push({busName, done});
        },
        createLoginUserProxy(_cancellable, done) {
            createUserCb = done;
            if (autoConnectLogind)
                done(logindError ? null : userProxy, logindError);
        },
        createLoginSessionProxy(path, _cancellable, done) {
            sessionProxy = makeSessionProxy();
            if (autoConnectLogind)
                done(sessionProxy, null);
            else
                pendingSessionCallbacks.push({path, proxy: sessionProxy, done});
        },
    });
    return {
        monitor,
        connect(error = null) { createCb?.(error ? null : proxy, error); },
        connectLogind(error = null) {
            createUserCb?.(error ? null : userProxy, error);
        },
        resolveNextSession(error = null) {
            const entry = pendingSessionCallbacks.shift();
            entry?.done(error ? null : entry.proxy, error);
            return entry;
        },
        resolveLockerOwner(authOwner, error = null) {
            const entry = pendingNameOwners.shift();
            entry?.done(error ? null : authOwner, error);
        },
        replyActive(active, error = null) {
            const cb = pendingGetActive.shift();
            cb?.(error ? null : [active], error);
        },
        emitActiveChanged(active) {
            emit(handlers, proxy, 'g-signal', owner, 'ActiveChanged', new GLib.Variant('(b)', [active]));
        },
        setOwner(nextOwner, nextLockerOwners = null) {
            owner = nextOwner;
            if (nextLockerOwners)
                Object.assign(resolvedLockerOwners, nextLockerOwners);
            emit(handlers, proxy, 'notify::g-name-owner');
        },
        setLogindLocked(next) {
            currentLogindLocked = next;
            emit(sessionHandlers, sessionProxy, 'g-properties-changed');
        },
        setLogindUserOwner(nextOwner) {
            userOwner = nextOwner;
            emit(userHandlers, userProxy, 'notify::g-name-owner');
        },
        setLogindSession(nextPath) {
            sessionPath = nextPath;
            emit(userHandlers, userProxy, 'g-properties-changed');
        },
        setLogindOwner(nextOwner) {
            sessionOwner = nextOwner;
            emit(sessionHandlers, sessionProxy, 'notify::g-name-owner');
        },
    };
}

function createFakeUPower({lidPresent = true, lidClosed = false, owner = ':1.60'} = {}) {
    let currentOwner = owner;
    let currentLidPresent = lidPresent;
    let currentLidClosed = lidClosed;
    const handlers = new Map();
    let nextId = 1;
    const proxy = {
        get LidIsPresent() { return currentLidPresent; },
        get LidIsClosed() { return currentLidClosed; },
        OnBattery: false,
        get_name_owner: () => currentOwner,
        get_cached_property(name) {
            if (name === 'LidIsPresent')
                return typeof currentLidPresent === 'boolean' ? new GLib.Variant('b', currentLidPresent) : null;
            if (name === 'LidIsClosed')
                return typeof currentLidClosed === 'boolean' ? new GLib.Variant('b', currentLidClosed) : null;
            return null;
        },
        connect(sig, cb) { const id = nextId++; handlers.set(id, {sig, cb}); return id; },
        disconnect(id) { handlers.delete(id); },
    };
    const emit = sig => {
        for (const [, h] of [...handlers]) {
            if (h.sig === sig)
                h.cb(proxy);
        }
    };
    return {
        proxy,
        attach(screen) {
            screen._upower = proxy;
            screen._powerChangedId = proxy.connect('g-properties-changed', () => screen._onPowerChanged());
            screen._upowerOwnerId = proxy.connect('notify::g-name-owner', () => screen._onUPowerOwnerChanged());
            screen._onPowerChanged();
        },
        setLid(present, closed) {
            currentLidPresent = present;
            currentLidClosed = closed;
            emit('g-properties-changed');
        },
        setOwner(nextOwner) {
            currentOwner = nextOwner;
            emit('notify::g-name-owner');
        },
    };
}

function createFakeKeyboard(autoEnabled = false) {
    return {
        autoEnabled,
        enable() {},
        disable() {},
        setLidClosed() {},
        onSensorLevel() {},
    };
}

function createFakeKdeBackend() {
    const handlers = new Map();
    const root = {
        get_name_owner: () => null,
        connect(sig, cb) { handlers.set(sig, cb); return sig; },
        disconnect(sig) { handlers.delete(sig); },
    };
    return new KdeScreenBackend(root, () => ({}));
}

function waitUntil(predicate, timeoutMs = 2000) {
    const deadline = GLib.get_monotonic_time() + timeoutMs * 1000;
    const ctx = GLib.MainContext.default();
    while (!predicate() && GLib.get_monotonic_time() < deadline) {
        ctx.iteration(false);
        GLib.usleep(10_000);
    }
    return predicate();
}

// A child creates its PID file a moment before it writes the number.
function hasText(path) {
    return GLib.file_test(path, GLib.FileTest.EXISTS) && GLib.file_get_contents(path)[1].length > 0;
}

function isPidAlive(pid) {
    if (!GLib.file_test(`/proc/${pid}/stat`, GLib.FileTest.EXISTS))
        return false;
    try {
        const [ok, bytes] = GLib.file_get_contents(`/proc/${pid}/stat`);
        if (!ok)
            return false;
        const stat = new TextDecoder().decode(bytes);
        // Zombie processes have state 'Z' after the closing ')' of comm.
        const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
        return state !== 'Z';
    } catch {
        return false;
    }
}

test('Service lock wiring blocks camera probes while locked, lid closed, or before initial D-Bus replies (Plasma and empty-backlight generic)', () => {
    withTempDir(emptyBacklightDir => {
        for (const mode of ['plasma', 'generic-empty-backlight']) {
            // 1. Delayed ScreenSaver reply + lid open -> 0 probes until unlocked reply arrives.
            const settings = createFakeSettings({enabled: true, 'light-source': 'camera'});
            const ss = createFakeScreenSaver();
            const upower = createFakeUPower({lidPresent: true, lidClosed: false});
            let probes = 0;
            const backend = mode === 'plasma'
                ? createFakeKdeBackend()
                : new GenericScreenBackend({sysfsDir: emptyBacklightDir});
            const session = createServiceSession({
                settings,
                backend,
                keyboard: createFakeKeyboard(false),
                lockMonitor: ss.monitor,
                probeCamera: cb => { probes++; return {cancel() {}}; },
            });
            session.screen._connectSensor = () => {};
            session.screen._connectUPower = () => {};
            session.start();
            upower.attach(session.screen);
            assert(probes === 0, `${mode}: probe started before ScreenSaver connected`);
            ss.connect();
            assert(probes === 0, `${mode}: probe started before GetActive replied`);
            ss.replyActive(true); // Already locked
            assert(probes === 0, `${mode}: probe started while already locked`);
            session.stop();

            // 2. Unlocked + delayed UPower reply -> 0 probes; then lid closed -> 0 probes.
            const ss2 = createFakeScreenSaver();
            let probes2 = 0;
            const backend2 = mode === 'plasma'
                ? createFakeKdeBackend()
                : new GenericScreenBackend({sysfsDir: emptyBacklightDir});
            const session2 = createServiceSession({
                settings: createFakeSettings({enabled: true, 'light-source': 'camera'}),
                backend: backend2,
                keyboard: createFakeKeyboard(false),
                lockMonitor: ss2.monitor,
                probeCamera: () => { probes2++; return {cancel() {}}; },
            });
            session2.screen._connectSensor = () => {};
            session2.screen._connectUPower = () => {};
            session2.start();
            ss2.connect();
            ss2.replyActive(false);
            assert(probes2 === 0, `${mode}: probe started before UPower lid reply`);
            createFakeUPower({lidPresent: true, lidClosed: true}).attach(session2.screen);
            assert(probes2 === 0, `${mode}: probe started with lid closed`);
            session2.stop();

            // 3. Desktop with no reliable lock signal falls back to solar and never opens camera.
            const ss3 = createFakeScreenSaver();
            let probes3 = 0;
            let sunSamples = 0;
            const backend3 = mode === 'plasma'
                ? createFakeKdeBackend()
                : new GenericScreenBackend({sysfsDir: emptyBacklightDir});
            const session3 = createServiceSession({
                settings: createFakeSettings({enabled: true, 'light-source': 'camera'}),
                backend: backend3,
                keyboard: createFakeKeyboard(false),
                lockMonitor: ss3.monitor,
                probeCamera: () => { probes3++; return {cancel() {}}; },
            });
            session3.screen._connectSensor = () => {};
            session3.screen._connectUPower = () => {};
            const origSun = session3.screen._sampleSun.bind(session3.screen);
            session3.screen._sampleSun = () => { sunSamples++; origSun(); };
            session3.start();
            ss3.connect(new Error('no screensaver'));
            createFakeUPower({lidPresent: false, lidClosed: false}).attach(session3.screen);
            assert(probes3 === 0 && sunSamples > 0, `${mode}: missing lock signal must use solar fallback`);
            session3.stop();
        }
    });
});

test('Camera mode probes once when unlocked and open or lidless, with either Auto control, and never in auto light-source or when both Auto controls are off', () => {
    // 1. Unlocked + lid open + screen Auto only -> 1 probe.
    const ss1 = createFakeScreenSaver();
    let probes1 = 0;
    const s1 = createServiceSession({
        settings: createFakeSettings({enabled: true, 'light-source': 'camera'}),
        backend: createFakeKdeBackend(),
        keyboard: createFakeKeyboard(false),
        lockMonitor: ss1.monitor,
        probeCamera: () => { probes1++; return {cancel() {}}; },
    });
    s1.screen._connectSensor = () => {};
    s1.screen._connectUPower = () => {};
    s1.start();
    ss1.connect();
    ss1.replyActive(false);
    createFakeUPower({lidPresent: true, lidClosed: false}).attach(s1.screen);
    assert(probes1 === 1, `expected 1 probe for screen Auto + open lid, got ${probes1}`);
    s1.stop();

    // 2. Unlocked + confirmed lidless desktop + keyboard Auto only -> 1 probe.
    const ss2 = createFakeScreenSaver();
    let probes2 = 0;
    const s2 = createServiceSession({
        settings: createFakeSettings({enabled: false, 'light-source': 'camera'}),
        backend: createFakeKdeBackend(),
        keyboard: createFakeKeyboard(true),
        lockMonitor: ss2.monitor,
        probeCamera: () => { probes2++; return {cancel() {}}; },
    });
    s2.screen._connectSensor = () => {};
    s2.screen._connectUPower = () => {};
    s2.start();
    ss2.connect();
    ss2.replyActive(false);
    createFakeUPower({lidPresent: false, lidClosed: false}).attach(s2.screen);
    assert(probes2 === 1, `expected 1 probe for keyboard Auto + lidless desktop, got ${probes2}`);
    s2.stop();

    // 3. Both Auto controls off -> 0 probes.
    const ss3 = createFakeScreenSaver();
    let probes3 = 0;
    const s3 = createServiceSession({
        settings: createFakeSettings({enabled: false, 'light-source': 'camera'}),
        backend: createFakeKdeBackend(),
        keyboard: createFakeKeyboard(false),
        lockMonitor: ss3.monitor,
        probeCamera: () => { probes3++; return {cancel() {}}; },
    });
    s3.screen._connectSensor = () => {};
    s3.screen._connectUPower = () => {};
    s3.start();
    ss3.connect();
    ss3.replyActive(false);
    createFakeUPower({lidPresent: true, lidClosed: false}).attach(s3.screen);
    assert(probes3 === 0, `expected 0 probes with both Auto controls off, got ${probes3}`);
    s3.stop();

    // 4. light-source='auto' -> 0 camera probes even with no sensor.
    const ss4 = createFakeScreenSaver();
    let probes4 = 0;
    const s4 = createServiceSession({
        settings: createFakeSettings({enabled: true, 'light-source': 'auto'}),
        backend: createFakeKdeBackend(),
        keyboard: createFakeKeyboard(false),
        lockMonitor: ss4.monitor,
        probeCamera: () => { probes4++; return {cancel() {}}; },
    });
    s4.screen._connectSensor = () => { s4.screen._sensorChecked = true; s4.screen._updateLightSource(); };
    s4.screen._connectUPower = () => {};
    s4.start();
    ss4.connect();
    ss4.replyActive(false);
    createFakeUPower({lidPresent: true, lidClosed: false}).attach(s4.screen);
    assert(probes4 === 0, `expected 0 camera probes in auto light-source mode, got ${probes4}`);
    s4.stop();
});

test('Active camera capture child exits promptly on lock, lid close, provider loss, source switch, Auto disable, and shutdown', () => {
    const transitions = [
        'lock',
        'lid-close',
        'lock-provider-loss',
        'lid-provider-loss',
        'switch-away',
        'disable-screen-auto',
        'disable-keyboard-auto',
        'shutdown',
    ];
    withTempDir(dir => {
        for (const kind of transitions) {
            const pidFile = `${dir}/${kind}.pid`;
            const settings = createFakeSettings({
                enabled: kind !== 'disable-keyboard-auto',
                'light-source': 'camera',
            });
            const kb = createFakeKeyboard(kind === 'disable-keyboard-auto');
            const ss = createFakeScreenSaver();
            const upower = createFakeUPower({lidPresent: true, lidClosed: false});
            const session = createServiceSession({
                settings,
                backend: createFakeKdeBackend(),
                keyboard: kb,
                lockMonitor: ss.monitor,
                probeCamera: cb => probeCameraLux(cb, {
                    devicePath: null,
                    v4l2Command: null,
                    captureCommand: [
                        'python3', '-c',
                        'import os, pathlib, sys, time; pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(30)',
                        pidFile,
                    ],
                }),
            });
            session.screen._connectSensor = () => {};
            session.screen._connectUPower = () => {};
            session.start();
            ss.connect();
            ss.replyActive(false);
            upower.attach(session.screen);

            assert(waitUntil(() => hasText(pidFile), 2000),
                `${kind}: capture child never started`);
            const [, bytes] = GLib.file_get_contents(pidFile);
            const childPid = Number(new TextDecoder().decode(bytes).trim());
            assert(Number.isInteger(childPid) && isPidAlive(childPid),
                `${kind}: capture child ${childPid} was not running`);

            if (kind === 'lock') {
                ss.emitActiveChanged(true);
            } else if (kind === 'lid-close') {
                upower.setLid(true, true);
            } else if (kind === 'lock-provider-loss') {
                ss.setOwner(null);
            } else if (kind === 'lid-provider-loss') {
                upower.setOwner(null);
            } else if (kind === 'switch-away') {
                settings.set_string('light-source', 'sun');
            } else if (kind === 'disable-screen-auto') {
                settings.set_boolean('enabled', false);
            } else if (kind === 'disable-keyboard-auto') {
                kb.autoEnabled = false;
                session.screen.onKeyboardChanged();
            } else if (kind === 'shutdown') {
                session.stop();
            }

            assert(waitUntil(() => !isPidAlive(childPid) && session.screen._cameraProbe === null, 2000),
                `${kind}: capture child ${childPid} kept running or was not reaped after cancellation`);
            if (kind !== 'shutdown')
                session.stop();
        }
    });
});

test('Rapid lock/unlock and disable/re-enable reject late probe completions without overlap or damaging the new probe', () => {
    const settings = createFakeSettings({enabled: true, 'light-source': 'camera'});
    const ss = createFakeScreenSaver();
    const upower = createFakeUPower({lidPresent: true, lidClosed: false});
    let activeCount = 0;
    let maxConcurrent = 0;
    const probes = [];
    const appliedLux = [];
    let sunFallbacks = 0;

    const session = createServiceSession({
        settings,
        backend: createFakeKdeBackend(),
        keyboard: createFakeKeyboard(false),
        lockMonitor: ss.monitor,
        probeCamera: cb => {
            activeCount++;
            maxConcurrent = Math.max(maxConcurrent, activeCount);
            const record = {cb, cancelled: false};
            probes.push(record);
            return {
                cancel() {
                    if (!record.cancelled) {
                        record.cancelled = true;
                        activeCount--;
                    }
                },
            };
        },
    });
    session.screen._connectSensor = () => {};
    session.screen._connectUPower = () => {};
    const origApply = session.screen._applyReading.bind(session.screen);
    session.screen._applyReading = (lux, unit, now) => {
        appliedLux.push(lux);
        origApply(lux, unit, now);
    };
    const origSun = session.screen._sampleSun.bind(session.screen);
    session.screen._sampleSun = () => {
        sunFallbacks++;
        origSun();
    };

    session.start();
    ss.connect();
    ss.replyActive(false);
    upower.attach(session.screen);
    assert(probes.length === 1 && maxConcurrent === 1, 'initial probe did not start');

    // Rapid lock -> unlock cancels probe 1 and starts probe 2.
    ss.emitActiveChanged(true);
    assert(probes[0].cancelled, 'lock did not cancel probe 1');
    ss.emitActiveChanged(false);
    assert(probes.length === 2 && maxConcurrent === 1, 'unlock did not start probe 2 cleanly');

    // Late completion from old probe 1 (both valid lux and null fallback) must be ignored.
    const sunBefore = sunFallbacks;
    const appliedBefore = appliedLux.length;
    probes[0].cb(999);
    probes[0].cb(null);
    assert(appliedLux.length === appliedBefore, 'stale probe applied lux');
    assert(sunFallbacks === sunBefore, 'stale probe triggered obsolete fallback');
    assert(session.screen._cameraProbe !== null, 'stale probe cleared active handle for probe 2');

    // Probe 2 still completes normally.
    probes[1].cb(120);
    activeCount--;
    assert(appliedLux.at(-1) === 120, 'new probe 2 result was damaged by stale completion');

    // Rapid disable -> re-enable starts probe 3, cancels it, starts probe 4, and ignores stale probe 3.
    session.screen._sampleCamera();
    assert(probes.length === 3, 'probe 3 did not start');
    settings.set_boolean('enabled', false);
    assert(probes[2].cancelled, 'disable did not cancel probe 3');
    settings.set_boolean('enabled', true);
    assert(probes.length === 4 && maxConcurrent === 1, 're-enable did not start probe 4 without overlap');
    probes[2].cb(888);
    assert(appliedLux.at(-1) === 120 && session.screen._cameraProbe !== null,
        'stale probe 3 after disable/re-enable leaked lux or cleared probe 4');
    probes[3].cb(240);
    activeCount--;
    assert(appliedLux.at(-1) === 240, 'probe 4 did not complete cleanly');

    // Recovery requires fresh eligible state: locking + closing lid, then unlocking while lid is closed must NOT probe.
    ss.emitActiveChanged(true);
    upower.setLid(true, true);
    ss.emitActiveChanged(false);
    assert(probes.length === 4, 'unlocking while lid is closed must not start a probe');
    upower.setLid(true, false);
    assert(probes.length === 5, 'reopening lid while unlocked should recover probing');

    session.stop();
});

test('UPower lid checks require explicit booleans, cancel on same-owner property invalidation, and recover on fresh values', () => {
    const ss = createFakeScreenSaver();
    const upower = createFakeUPower({lidPresent: null, lidClosed: null});
    let starts = 0;
    let cancels = 0;
    const session = createServiceSession({
        settings: createFakeSettings({enabled: true, 'light-source': 'camera'}),
        backend: createFakeKdeBackend(),
        keyboard: createFakeKeyboard(false),
        lockMonitor: ss.monitor,
        probeCamera: () => {
            starts++;
            return {cancel() { cancels++; }};
        },
    });
    session.screen._connectSensor = () => {};
    session.screen._connectUPower = () => {};
    session.start();
    ss.connect();
    ss.replyActive(false);

    // Uncached LidIsPresent with a live owner must NOT be treated as lidless.
    upower.attach(session.screen);
    assert(starts === 0, 'uncached LidIsPresent must not permit capture');

    // Present lid with uncached LidIsClosed must NOT be treated as open.
    upower.setLid(true, null);
    assert(starts === 0, 'uncached LidIsClosed with present lid must not permit capture');

    // Explicit LidIsPresent=true and LidIsClosed=false permits capture.
    upower.setLid(true, false);
    assert(starts === 1 && cancels === 0, 'explicit open lid should start 1 probe');

    // Invalidating LidIsClosed while bus owner stays the same must cancel immediately.
    upower.setLid(true, null);
    assert(cancels === 1, 'same-owner LidIsClosed invalidation did not cancel active probe');

    // Fresh explicit false for LidIsPresent establishes lidless and recovers.
    upower.setLid(false, null);
    assert(starts === 2, 'explicit lidless false should recover capture');

    // Invalidating LidIsPresent while bus owner stays the same must cancel immediately.
    upower.setLid(null, null);
    assert(cancels === 2, 'same-owner LidIsPresent invalidation did not cancel active probe');
    session.stop();
});

test('Generic service honors logind LockedHint veto over inactive ScreenSaver, blocks untrusted screensavers, and cancels on lock without a backlight', () => {
    assert(isTrustedLockerDesktop('KDE') && isTrustedLockerDesktop('X-Cinnamon'), 'trusted desktops');
    assert(!isTrustedLockerDesktop('Hyprland') && !isTrustedLockerDesktop('sway') && !isTrustedLockerDesktop(''),
        'unsupported lockers must not be trusted');

    withTempDir(emptyBacklightDir => {
        // 1. Conflicting reports on a machine without a backlight: ScreenSaver inactive + logind LockedHint=true -> vetoed.
        const ss = createFakeScreenSaver({trustedScreenSaver: true, logindLocked: true});
        const upower = createFakeUPower({lidPresent: true, lidClosed: false});
        let starts = 0;
        let cancels = 0;
        let sunSamples = 0;
        const session = createServiceSession({
            settings: createFakeSettings({enabled: true, 'light-source': 'camera'}),
            backend: new GenericScreenBackend({sysfsDir: emptyBacklightDir}),
            keyboard: createFakeKeyboard(false),
            lockMonitor: ss.monitor,
            probeCamera: () => {
                starts++;
                return {cancel() { cancels++; }};
            },
        });
        session.screen._connectSensor = () => {};
        session.screen._connectUPower = () => {};
        const origSun = session.screen._sampleSun.bind(session.screen);
        session.screen._sampleSun = () => { sunSamples++; origSun(); };
        session.start();
        ss.connect();
        ss.replyActive(false);
        upower.attach(session.screen);
        assert(starts === 0 && sunSamples > 0, 'positive logind LockedHint must veto inactive ScreenSaver');

        // Clearing logind LockedHint unlocks and starts 1 probe.
        ss.setLogindLocked(false);
        assert(starts === 1 && cancels === 0, 'clearing logind LockedHint should permit capture');

        // logind LockedHint turning true while probe is active must cancel immediately even if ScreenSaver stays inactive.
        ss.setLogindLocked(true);
        assert(cancels === 1, 'logind LockedHint=true during probe did not cancel');
        session.stop();

        // 2. Arbitrary/untrusted screensaver reporting inactive does not establish unlocked state -> solar fallback.
        const ssUntrusted = createFakeScreenSaver({trustedScreenSaver: false, logindLocked: false});
        let untrustedStarts = 0;
        let untrustedSun = 0;
        const session2 = createServiceSession({
            settings: createFakeSettings({enabled: true, 'light-source': 'camera'}),
            backend: new GenericScreenBackend({sysfsDir: emptyBacklightDir}),
            keyboard: createFakeKeyboard(false),
            lockMonitor: ssUntrusted.monitor,
            probeCamera: () => { untrustedStarts++; return {cancel() {}}; },
        });
        session2.screen._connectSensor = () => {};
        session2.screen._connectUPower = () => {};
        const origSun2 = session2.screen._sampleSun.bind(session2.screen);
        session2.screen._sampleSun = () => { untrustedSun++; origSun2(); };
        session2.start();
        ssUntrusted.connect();
        ssUntrusted.replyActive(false);
        createFakeUPower({lidPresent: true, lidClosed: false}).attach(session2.screen);
        assert(untrustedStarts === 0 && untrustedSun > 0,
            'untrusted screensaver inactivity must stay blocked and use solar fallback');
        session2.stop();
    });
});

test('probeCameraLux cancels cleanly during startup and force-exits delayed SIGTERM-ignoring capture processes', () => {
    withTempDir(dir => {
        // 1. Cancel immediately during startup before child writes PID file.
        const startupPidFile = `${dir}/startup.pid`;
        let startupCb = 0;
        let startupStopped = false;
        const h1 = probeCameraLux(() => { startupCb++; }, {
            devicePath: null,
            v4l2Command: null,
            killGraceMs: 120,
            captureCommand: [
                'python3', '-c',
                'import os, pathlib, sys, time; pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(30)',
                startupPidFile,
            ],
        });
        h1.whenStopped(() => { startupStopped = true; });
        h1.cancel();
        assert(waitUntil(() => startupStopped, 2000), 'startup cancel did not finish teardown');
        assert(startupCb === 0, 'cancelled startup probe invoked callback');
        if (hasText(startupPidFile)) {
            const [, bytes] = GLib.file_get_contents(startupPidFile);
            const pid = Number(new TextDecoder().decode(bytes).trim());
            assert(!isPidAlive(pid), `startup-cancelled child ${pid} still alive`);
        }

        // 2. Delayed termination: child ignores SIGTERM so GJS must escalate to force_exit (SIGKILL).
        const ignorePidFile = `${dir}/ignore-term.pid`;
        let ignoreCb = 0;
        let ignoreStopped = false;
        const h2 = probeCameraLux(() => { ignoreCb++; }, {
            devicePath: null,
            v4l2Command: null,
            killGraceMs: 120,
            captureCommand: [
                'python3', '-c',
                'import os, pathlib, signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(30)',
                ignorePidFile,
            ],
        });
        h2.whenStopped(() => { ignoreStopped = true; });
        assert(waitUntil(() => hasText(ignorePidFile), 2000),
            'delayed-termination stand-in never started');
        const [, bytes2] = GLib.file_get_contents(ignorePidFile);
        const childPid = Number(new TextDecoder().decode(bytes2).trim());
        assert(isPidAlive(childPid), 'stand-in child not alive before cancel');
        h2.cancel();
        assert(waitUntil(() => ignoreStopped, 2000), 'force_exit teardown never completed');
        assert(!isPidAlive(childPid), `SIGTERM-ignoring child ${childPid} survived force_exit`);
        assert(ignoreCb === 0, 'force-exited probe invoked callback');
    });
});

test('ScreenController waits for probe teardown across rapid lock/unlock, off/on, and stop/restart with at most one live capture', () => {
    const settings = createFakeSettings({enabled: true, 'light-source': 'camera'});
    const ss = createFakeScreenSaver();
    const upower = createFakeUPower({lidPresent: true, lidClosed: false});
    let live = 0;
    let maxLive = 0;
    const probes = [];
    const applied = [];
    let sunCount = 0;

    const makeProbe = cb => {
        live++;
        maxLive = Math.max(maxLive, live);
        const stopListeners = [];
        const p = {
            cb,
            cancelled: false,
            stopped: false,
            finishExit() {
                if (this.stopped)
                    return;
                this.stopped = true;
                live--;
                for (const fn of stopListeners.splice(0))
                    fn();
            },
        };
        probes.push(p);
        return {
            cancel() { p.cancelled = true; },
            whenStopped(fn) {
                if (p.stopped)
                    fn();
                else
                    stopListeners.push(fn);
            },
        };
    };

    const session = createServiceSession({
        settings,
        backend: createFakeKdeBackend(),
        keyboard: createFakeKeyboard(false),
        lockMonitor: ss.monitor,
        probeCamera: makeProbe,
    });
    session.screen._connectSensor = () => {};
    session.screen._connectUPower = () => {};
    const origApply = session.screen._applyReading.bind(session.screen);
    session.screen._applyReading = (lux, unit, now) => { applied.push(lux); origApply(lux, unit, now); };
    const origSun = session.screen._sampleSun.bind(session.screen);
    session.screen._sampleSun = () => { sunCount++; origSun(); };

    session.start();
    ss.connect();
    ss.replyActive(false);
    upower.attach(session.screen);
    assert(probes.length === 1 && live === 1, 'probe 1 should be running');

    // Rapid lock -> unlock while probe 1 has been cancelled but has NOT finished exiting yet.
    ss.emitActiveChanged(true);
    assert(probes[0].cancelled && live === 1, 'probe 1 should be cancelling, not yet exited');
    ss.emitActiveChanged(false);
    assert(probes.length === 1, 'probe 2 must not start before probe 1 finishes exiting');

    // Stale completion while probe 1 is stopping must do nothing.
    const sunBefore = sunCount;
    const appliedBefore = applied.length;
    probes[0].cb(777);
    probes[0].cb(null);
    assert(applied.length === appliedBefore && sunCount === sunBefore, 'stale callback leaked during teardown');

    // Probe 1 finishes exiting -> now probe 2 starts.
    probes[0].finishExit();
    assert(probes.length === 2 && live === 1 && maxLive === 1, 'probe 2 did not start cleanly after teardown');

    // Rapid off -> on waits for probe 2 teardown before starting probe 3.
    settings.set_boolean('enabled', false);
    assert(probes[1].cancelled && live === 1, 'off did not cancel probe 2');
    settings.set_boolean('enabled', true);
    assert(probes.length === 2, 'probe 3 started before probe 2 exited');
    probes[1].finishExit();
    assert(probes.length === 3 && live === 1 && maxLive === 1, 'probe 3 did not start after probe 2 teardown');

    // Rapid stop -> start waits for probe 3 teardown before starting probe 4.
    session.screen.stop();
    assert(probes[2].cancelled && live === 1, 'stop did not cancel probe 3');
    session.screen.start();
    upower.attach(session.screen);
    assert(probes.length === 3, 'probe 4 started before stopped controller probe 3 exited');
    probes[2].finishExit();
    assert(probes.length === 4 && live === 1 && maxLive === 1, 'probe 4 did not start after stop/restart teardown');

    // Lock before probe 4 finishes exiting: teardown completion must recheck eligibility and NOT spawn probe 5.
    ss.emitActiveChanged(true);
    probes[3].finishExit();
    assert(probes.length === 4 && live === 0, 'teardown spawned a probe while locked');
    session.stop();
});

test('Ordinary keyboard level notifications preserve active probe and camera sampling schedule while disabling last Auto cancels immediately', () => {
    const settings = createFakeSettings({enabled: false, 'light-source': 'camera', 'camera-interval-minutes': 5});
    const kb = createFakeKeyboard(true);
    const ss = createFakeScreenSaver();
    const upower = createFakeUPower({lidPresent: true, lidClosed: false});
    let starts = 0;
    let cancels = 0;
    let lastCb = null;

    const session = createServiceSession({
        settings,
        backend: createFakeKdeBackend(),
        keyboard: kb,
        lockMonitor: ss.monitor,
        probeCamera: cb => {
            starts++;
            lastCb = cb;
            return {cancel() { cancels++; }};
        },
    });
    session.screen._connectSensor = () => {};
    session.screen._connectUPower = () => {};
    session.start();
    ss.connect();
    ss.replyActive(false);
    upower.attach(session.screen);
    const initialTimerId = session.screen._fallbackTimerId;
    assert(starts === 1 && cancels === 0 && initialTimerId > 0, 'initial camera probe and timer did not start');

    // Three ordinary keyboard level notifications while the same probe is active.
    for (let i = 0; i < 3; i++)
        session.screen.onKeyboardChanged();
    assert(starts === 1 && cancels === 0 && session.screen._fallbackTimerId === initialTimerId,
        'keyboard level notifications disturbed active probe or timer');

    // Complete probe 1, then three ordinary keyboard level notifications between samples.
    lastCb(100);
    for (let i = 0; i < 3; i++)
        session.screen.onKeyboardChanged();
    assert(starts === 1 && cancels === 0 && session.screen._fallbackTimerId === initialTimerId,
        'keyboard level notifications between samples restarted probe or timer');

    // Start probe 2, then disable the last Auto control -> must cancel immediately.
    session.screen._sampleCamera();
    assert(starts === 2, 'second sample did not start');
    kb.autoEnabled = false;
    session.screen.onKeyboardChanged();
    assert(cancels === 1 && session.screen._fallbackTimerId === 0,
        'disabling last Auto control did not cancel active probe and timer');
    session.stop();
});

test('ServiceLockMonitor verifies authoritative locker owner and rejects logind errors, owner replacement, and stale replies', () => {
    assert(authoritativeLockerNames('KDE').join() === 'org.kde.screensaver', 'KDE authoritative locker');
    assert(authoritativeLockerNames('XFCE').length === 0, 'XFCE must not be allowlisted');

    // 1. Allowlisted desktop (KDE) with an unrelated ScreenSaver owner -> 0 probes, solar fallback.
    const ssUnrelated = createFakeScreenSaver({
        desktop: 'KDE',
        screenSaverOwner: ':1.99',
        lockerOwners: {'org.kde.screensaver': ':1.50'},
        logindLocked: false,
    });
    let starts1 = 0;
    let sun1 = 0;
    const s1 = createServiceSession({
        settings: createFakeSettings({enabled: true, 'light-source': 'camera'}),
        backend: createFakeKdeBackend(),
        keyboard: createFakeKeyboard(false),
        lockMonitor: ssUnrelated.monitor,
        probeCamera: () => { starts1++; return {cancel() {}}; },
    });
    s1.screen._connectSensor = () => {};
    s1.screen._connectUPower = () => {};
    const origSun1 = s1.screen._sampleSun.bind(s1.screen);
    s1.screen._sampleSun = () => { sun1++; origSun1(); };
    s1.start();
    ssUnrelated.connect();
    ssUnrelated.replyActive(false);
    createFakeUPower({lidPresent: true, lidClosed: false}).attach(s1.screen);
    assert(ssUnrelated.monitor.locked === null && starts1 === 0 && sun1 > 0,
        'unrelated ScreenSaver owner on KDE must stay unknown and use solar fallback');
    s1.stop();

    // 2. Logind initialization error must NOT grant permission even with verified KDE locker inactive.
    const ssLogindErr = createFakeScreenSaver({
        desktop: 'KDE',
        logindError: new Error('logind unavailable'),
    });
    let starts2 = 0;
    const s2 = createServiceSession({
        settings: createFakeSettings({enabled: true, 'light-source': 'camera'}),
        backend: createFakeKdeBackend(),
        keyboard: createFakeKeyboard(false),
        lockMonitor: ssLogindErr.monitor,
        probeCamera: () => { starts2++; return {cancel() {}}; },
    });
    s2.screen._connectSensor = () => {};
    s2.screen._connectUPower = () => {};
    s2.start();
    ssLogindErr.connect();
    ssLogindErr.replyActive(false);
    createFakeUPower({lidPresent: true, lidClosed: false}).attach(s2.screen);
    assert(ssLogindErr.monitor.locked === null && starts2 === 0,
        'logind init error must not silently grant camera permission');
    s2.stop();

    // 3. Owner replacement + stale reply + recovery with fresh evidence (known Plasma locker).
    const ssReplace = createFakeScreenSaver({
        desktop: 'KDE',
        screenSaverOwner: ':1.50',
        lockerOwners: {'org.kde.screensaver': ':1.50'},
        autoConnectLogind: false,
        autoResolveLocker: false,
        logindLocked: false,
    });
    let starts3 = 0;
    let cancels3 = 0;
    const s3 = createServiceSession({
        settings: createFakeSettings({enabled: true, 'light-source': 'camera'}),
        backend: createFakeKdeBackend(),
        keyboard: createFakeKeyboard(false),
        lockMonitor: ssReplace.monitor,
        probeCamera: () => { starts3++; return {cancel() { cancels3++; }}; },
    });
    s3.screen._connectSensor = () => {};
    s3.screen._connectUPower = () => {};
    s3.start();
    createFakeUPower({lidPresent: true, lidClosed: false}).attach(s3.screen);
    ssReplace.connect();
    ssReplace.connectLogind();
    // Stale old session reply after session replacement must be ignored.
    const oldSession = ssReplace.resolveNextSession;
    ssReplace.setLogindSession('/org/freedesktop/login1/session/_2');
    ssReplace.resolveNextSession(); // resolves stale session _1 -> ignored
    ssReplace.replyActive(false);
    ssReplace.resolveLockerOwner(':1.50');
    assert(starts3 === 0, 'stale logind session _1 reply must not authorize capture');
    ssReplace.resolveNextSession(); // resolves current session _2 with LockedHint=false -> authorized!
    assert(ssReplace.monitor.locked === false && starts3 === 1, 'known Plasma locker should authorize capture');

    // ScreenSaver owner replaced by unrelated owner -> cancels active probe; stale old GetActive ignored.
    ssReplace.setOwner(':1.77', {'org.kde.screensaver': ':1.50'});
    assert(cancels3 === 1 && ssReplace.monitor.locked === null, 'owner replacement must cancel active probe');
    ssReplace.replyActive(false);
    ssReplace.resolveLockerOwner(':1.50'); // mismatch with :1.77
    assert(starts3 === 1, 'mismatched replacement owner must not resume capture');

    // Fresh Plasma owner (:1.88) owns both ScreenSaver and org.kde.screensaver -> recovers!
    ssReplace.setOwner(':1.88', {'org.kde.screensaver': ':1.88'});
    ssReplace.replyActive(false);
    ssReplace.resolveLockerOwner(':1.88');
    assert(ssReplace.monitor.locked === false && starts3 === 2, 'fresh verified Plasma owner should recover');
    void oldSession;
    s3.stop();
});

test('Joining an existing Sun or Camera fallback source reuses the recent 1000 lux reading and survives unrelated IIO notifications mid-fade', () => {
    for (const mode of ['sun', 'camera']) {
        const settings = createFakeSettings({
            enabled: false,
            'light-source': mode,
            'camera-interval-minutes': 5,
        });
        const kb = createFakeKeyboard(true);
        const ss = createFakeScreenSaver();
        const upower = createFakeUPower({lidPresent: true, lidClosed: false});
        const backend = {value: 0.2, stepSize: 0.001, setSilently() {}, start() {}, stop() {}};
        let cameraStarts = 0;
        let lastCamCb = null;

        const session = createServiceSession({
            settings,
            backend,
            keyboard: kb,
            lockMonitor: ss.monitor,
            probeCamera: cb => {
                cameraStarts++;
                lastCamCb = cb;
                return {cancel() {}};
            },
        });
        session.screen._connectSensor = () => {
            session.screen._sensor = {
                HasAmbientLight: false,
                LightLevel: 0,
                LightLevelUnit: 'lux',
                get_name_owner: () => ':1.10',
                ReleaseLightRemote() {},
                disconnect() {},
            };
            session.screen._sensorChecked = true;
        };
        session.screen._connectUPower = () => {};
        session.start();
        ss.connect();
        ss.replyActive(false);
        upower.attach(session.screen);

        const initialTimerId = session.screen._fallbackTimerId;
        assert(initialTimerId > 0, `${mode}: fallback timer did not start for Keyboard Auto`);
        if (mode === 'camera') {
            assert(cameraStarts === 1 && lastCamCb, 'camera: initial probe did not start');
            lastCamCb(1000);
        } else {
            session.screen._applyReading(1000, 'lux', GLib.get_monotonic_time(), 'sun');
        }
        assert(session.screen._lux === 1000, `${mode}: 1000 lux reading not stored`);

        // Enable Screen Auto while Keyboard Auto stays ON -> must immediately target & start fade
        // without replacing the fallback timer or reopening the camera.
        settings.set_boolean('enabled', true);
        assert(session.screen._target !== null && session.screen._timerId > 0,
            `${mode}: enabling Screen Auto did not immediately target and start fade from 1000 lux`);
        assert(session.screen._fallbackTimerId === initialTimerId,
            `${mode}: joining existing source replaced fallback timer`);
        if (mode === 'camera')
            assert(cameraStarts === 1, 'camera: enabling Screen Auto reopened webcam solely to replay reading');

        const targetBefore = session.screen._target;
        const fadeBefore = session.screen._timerId;

        // Unrelated IIO property and owner notifications mid-fade must not disturb target, reading, or fade.
        session.screen._onSensorPropertiesChanged();
        session.screen._onSensorOwnerChanged();
        assert(session.screen._lux === 1000 && session.screen._target === targetBefore &&
            session.screen._timerId === fadeBefore,
            `${mode}: unrelated IIO notification disturbed fallback reading, target, or fade`);
        assert(session.screen._fallbackTimerId === initialTimerId,
            `${mode}: unrelated IIO notification replaced fallback timer`);
        if (mode === 'camera')
            assert(cameraStarts === 1, 'camera: unrelated IIO notification spawned extra camera probe');

        session.stop();
    }
});

test('Known closed lid is preserved across same-owner UPower property invalidation until confirmed open, while lidless stays functional', () => {
    const settings = createFakeSettings({enabled: true, 'light-source': 'sun'});
    const kbEvents = [];
    const kb = {
        autoEnabled: true,
        enable() {},
        disable() {},
        setLidClosed(closed) { kbEvents.push(closed); },
        onSensorLevel() {},
    };
    const ss = createFakeScreenSaver();
    const upower = createFakeUPower({lidPresent: true, lidClosed: true});
    let sunSamples = 0;

    const session = createServiceSession({
        settings,
        backend: createFakeKdeBackend(),
        keyboard: kb,
        lockMonitor: ss.monitor,
    });
    session.screen._connectSensor = () => {};
    session.screen._connectUPower = () => {};
    const origSun = session.screen._sampleSun.bind(session.screen);
    session.screen._sampleSun = () => { sunSamples++; origSun(); };
    session.start();
    upower.attach(session.screen);
    assert(kbEvents.join() === 'true', 'initial closed lid should notify keyboard');

    // closed -> unknown -> closed with same bus owner: zero reopens, zero sun samples.
    const sunBefore = sunSamples;
    upower.setLid(true, null);
    upower.setLid(null, null);
    upower.setLid(true, true);
    assert(kbEvents.join() === 'true' && sunSamples === sunBefore,
        `closed -> unknown -> closed leaked reopen or sample (kb=${kbEvents.join()}, sun=${sunSamples - sunBefore})`);

    // closed -> unknown -> open with same bus owner: zero during unknown, exactly one reopen on open.
    upower.setLid(true, null);
    assert(kbEvents.join() === 'true' && sunSamples === sunBefore,
        'unknown interval after closed lid reopened or sampled');
    upower.setLid(true, false);
    assert(kbEvents.join() === 'true,false' && sunSamples > sunBefore,
        `confirmed open must emit exactly one reopen and resume sampling (kb=${kbEvents.join()})`);

    // Explicitly lidless hardware remains functional.
    upower.setLid(false, null);
    assert(session.screen._lidState === 'lidless' && !session.screen._lidClosed,
        'explicitly lidless hardware must stay open/functional');
    session.stop();
});

test('Daemon shutdown handler keeps main loop dispatching until delayed capture child exits and exits immediately with no probe', () => {
    withTempDir(dir => {
        // 1. Active probe with delayed SIGTERM-ignoring capture child.
        const pidFile = `${dir}/shutdown.pid`;
        const ss = createFakeScreenSaver();
        const upower = createFakeUPower({lidPresent: true, lidClosed: false});
        const session = createServiceSession({
            settings: createFakeSettings({enabled: true, 'light-source': 'camera'}),
            backend: createFakeKdeBackend(),
            keyboard: createFakeKeyboard(false),
            lockMonitor: ss.monitor,
            probeCamera: cb => probeCameraLux(cb, {
                devicePath: null,
                v4l2Command: null,
                killGraceMs: 120,
                captureCommand: [
                    'python3', '-c',
                    'import os, pathlib, signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(30)',
                    pidFile,
                ],
            }),
        });
        session.screen._connectSensor = () => {};
        session.screen._connectUPower = () => {};
        session.start();
        ss.connect();
        ss.replyActive(false);
        upower.attach(session.screen);

        assert(waitUntil(() => hasText(pidFile), 2000),
            'shutdown stand-in capture process never started');
        const [, bytes] = GLib.file_get_contents(pidFile);
        const childPid = Number(new TextDecoder().decode(bytes).trim());
        assert(isPidAlive(childPid), 'shutdown stand-in not alive before SIGTERM');

        const loop = new GLib.MainLoop(null, false);
        const events = [];
        const requestShutdown = createShutdownHandler(session, loop, {
            onStopped() {
                assert(!isPidAlive(childPid), 'onStopped fired while capture child was still alive');
                events.push('child-exited');
            },
        });
        const failsafeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500, () => {
            loop.quit();
            return GLib.SOURCE_REMOVE;
        });
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            requestShutdown();
            // Repeated stop request must be a safe no-op.
            requestShutdown();
            return GLib.SOURCE_REMOVE;
        });
        loop.run();
        GLib.source_remove(failsafeId);
        events.push('loop-exited');
        assert(events.join() === 'child-exited,loop-exited',
            `wrong daemon shutdown ordering: ${events.join()}`);
        assert(!isPidAlive(childPid), `capture child ${childPid} left behind after daemon shutdown`);

        // 2. No active probe: exits promptly.
        const ss2 = createFakeScreenSaver();
        const session2 = createServiceSession({
            settings: createFakeSettings({enabled: false, 'light-source': 'camera'}),
            backend: createFakeKdeBackend(),
            keyboard: createFakeKeyboard(false),
            lockMonitor: ss2.monitor,
            probeCamera: () => ({cancel() {}}),
        });
        session2.screen._connectSensor = () => {};
        session2.screen._connectUPower = () => {};
        session2.start();
        const loop2 = new GLib.MainLoop(null, false);
        const events2 = [];
        const requestShutdown2 = createShutdownHandler(session2, loop2, {
            onStopped() { events2.push('stopped'); },
        });
        const t0 = GLib.get_monotonic_time();
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            requestShutdown2();
            return GLib.SOURCE_REMOVE;
        });
        loop2.run();
        const elapsedMs = (GLib.get_monotonic_time() - t0) / 1000;
        events2.push('loop-exited');
        assert(events2.join() === 'stopped,loop-exited' && elapsedMs < 200,
            `no-probe shutdown failed or was slow: ${events2.join()} (${elapsedMs} ms)`);
    });
});

test('Live reading persistence and source-aware graph resolution', () => {
    withTempDir(dir => {
        const path = `${dir}/nested/live-reading.json`;
        assert(readLiveReading(path) === null, 'missing file should return null');

        writeLiveReading({source: 'camera', lux: 12.5, timestamp: 1_700_000_000_000}, path);
        const loaded = readLiveReading(path);
        assert(loaded && loaded.source === 'camera' && loaded.lux === 12.5 &&
            loaded.timestamp === 1_700_000_000_000, `unexpected loaded reading: ${JSON.stringify(loaded)}`);

        writeFile(path, '{bad json');
        assert(readLiveReading(path) === null, 'corrupt JSON should return null');

        writeLiveReading({source: 'sun', lux: 0, timestamp: 1_700_000_000_001}, path);
        assert(readLiveReading(path)?.source === 'sun', 'should overwrite corrupt file');
        writeLiveReading(null, path);
        assert(readLiveReading(path) === null, 'clearing with null should remove file');

        // Graph resolution in camera mode uses actual webcam lux, not sun fallback.
        const settings = createFakeSettings({
            'light-source': 'camera',
            'use-manual-location': true,
            'manual-latitude': 40.71,
            'manual-longitude': -74.01,
        });
        const midnight = new Date('2026-06-21T05:00:00Z');
        const camGraph = resolveGraphReading({
            configured: 'camera',
            sensorLux: null,
            liveReading: {source: 'camera', lux: 42, timestamp: midnight.getTime()},
            now: midnight,
            settings,
        });
        assert(camGraph.mode === 'camera' && camGraph.lux === 42 && camGraph.maxLux === 2000,
            `expected live camera reading, got ${JSON.stringify(camGraph)}`);

        // Camera mode falls back to sun only when no camera reading is available.
        const camFallback = resolveGraphReading({
            configured: 'camera',
            sensorLux: null,
            liveReading: {source: 'sun', lux: 0, timestamp: midnight.getTime()},
            now: midnight,
            settings,
        });
        assert(camFallback.mode === 'camera-fallback' && camFallback.lux === 0 && camFallback.maxLux === 1000,
            `expected camera sun fallback, got ${JSON.stringify(camFallback)}`);

        // Sun mode reports solar elevation and caps default scale at 1000 lux.
        const noon = new Date('2026-06-21T17:00:00Z');
        const sunGraph = resolveGraphReading({
            configured: 'sun',
            sensorLux: null,
            liveReading: null,
            now: noon,
            settings,
        });
        assert(sunGraph.mode === 'sun' && sunGraph.lux === 1000 && sunGraph.maxLux === 1000 &&
            sunGraph.elevation > 60, `unexpected sun graph: ${JSON.stringify(sunGraph)}`);

        // Sensor mode prefers live sensor lux and reports null when absent.
        const sensorGraph = resolveGraphReading({
            configured: 'sensor',
            sensorLux: 185,
            liveReading: null,
            now: noon,
            settings,
        });
        assert(sensorGraph.mode === 'sensor' && sensorGraph.lux === 185 && sensorGraph.maxLux === 2000,
            `unexpected sensor graph: ${JSON.stringify(sensorGraph)}`);
        const missingSensor = resolveGraphReading({
            configured: 'sensor',
            sensorLux: null,
            liveReading: null,
            now: noon,
            settings,
        });
        assert(missingSensor.mode === 'sensor' && missingSensor.lux === null,
            `expected missing sensor null lux, got ${JSON.stringify(missingSensor)}`);
    });
});

test('ScreenController publishes live camera and sun readings and clears on stop', () => {
    const published = [];
    const settings = createFakeSettings({enabled: true, 'light-source': 'camera'});
    let resolveProbe = null;
    const controller = new ScreenController({
        settings,
        backend: createFakeKdeBackend(),
        keyboard: createFakeKeyboard(false),
        getLockState: () => false,
        probeCamera: cb => {
            resolveProbe = cb;
            return {cancel() {}, whenStopped(fn) { fn(); }};
        },
        publishReading: reading => published.push(reading),
    });
    controller._connectSensor = () => {};
    controller._connectUPower = () => {};
    controller.start();
    controller._lidState = 'lidless';
    controller._onCameraEligibilityChanged();
    assert(typeof resolveProbe === 'function', 'expected camera probe to start');
    resolveProbe(14.5);
    assert(published.length >= 1 && published.at(-1)?.source === 'camera' && published.at(-1)?.lux === 14.5,
        `expected published camera reading 14.5, got ${JSON.stringify(published)}`);

    controller.stop();
    assert(published.at(-1) === null, `expected stop() to clear live reading, got ${JSON.stringify(published)}`);
});

test('Webcam smoothing uses wider deadband, gentler fade, and multi-frame averaging', () => {
    // 1. Wider deadband ignores ~20% webcam auto-exposure jitter that a light sensor would react to.
    const filter = new AmbientLightFilter();
    filter.record(100, 0);
    filter.record(122, 60_000_000);
    const sensorEval = filter.evaluate(100, 'normal', 61_000_000, 1);
    assert(sensorEval.retarget !== null || sensorEval.pending,
        'sensor deadband should react to a 22% jump');
    const camFilter = new AmbientLightFilter();
    camFilter.record(100, 0);
    camFilter.record(122, 60_000_000);
    const camSmall = camFilter.evaluate(100, 'normal', 61_000_000, CAMERA_DEADBAND_SCALE);
    assert(camSmall.retarget === null && !camSmall.pending,
        `camera deadband should ignore 22% jitter, got ${JSON.stringify(camSmall)}`);

    // A real room-light shift (e.g. 100 -> 20 lux) still triggers cleanly after slow window + dim delay.
    camFilter.record(20, 120_000_000);
    camFilter.evaluate(100, 'normal', 130_000_000, CAMERA_DEADBAND_SCALE);
    const camBig = camFilter.evaluate(100, 'normal', 135_000_000, CAMERA_DEADBAND_SCALE);
    assert(camBig.retarget !== null && camBig.retarget < 25,
        `camera deadband should respond to real dark shift, got ${JSON.stringify(camBig)}`);

    // 2. Camera fade rate is gentler (slower) than sensor fade rate.
    const sensorRate = screenFadeRate(0.2, 0.8, 'normal');
    const cameraRate = screenFadeRate(0.2, 0.8, 'normal', CAMERA_FADE_SCALE);
    assert(cameraRate > 0 && Math.abs(cameraRate - sensorRate / CAMERA_FADE_SCALE) < 1e-6,
        `expected camera fade rate ${sensorRate / CAMERA_FADE_SCALE}, got ${cameraRate}`);

    // 3. probeCameraLux averages the last 3 frames when multiple frames are captured.
    const loop = new GLib.MainLoop(null, false);
    let measured = null;
    const captureCmd = [
        'python3', '-c',
        // 5 frames of 64*48 bytes: first two dark (0), last three: 60, 90, 120 (avg 90).
        'import sys; n = 64*48; sys.stdout.buffer.write(bytes([0]*n + [0]*n + [60]*n + [90]*n + [120]*n))',
    ];
    probeCameraLux(lux => {
        measured = lux;
        loop.quit();
    }, {devicePath: null, captureCommand: captureCmd, v4l2Command: null});
    loop.run();
    const expected = estimateCameraLux({meanLuma: 90});
    assert(measured === expected, `expected 3-frame average lux ${expected}, got ${measured}`);
});

test('Hybrid mode combines webcam anchor with smooth sunrise/sunset drift and respects lock safety', () => {
    assert(resolveLightSource('hybrid', true) === 'hybrid', 'hybrid should override sensor');
    assert(resolveLightSource('hybrid', false) === 'hybrid', 'hybrid should work without sensor');

    // Night with indoor lights on: keeps webcam reading (no naive 50/50 dimming).
    assert(combineHybridLux({cameraLux: 200, sunLuxAtSample: 0, currentSunLux: 0}) === 200,
        'night with lights on should keep webcam lux');
    // Noon with blackout curtains: keeps dim indoor reading.
    assert(combineHybridLux({cameraLux: 15, sunLuxAtSample: 1000, currentSunLux: 1000}) === 15,
        'noon with curtains closed should keep webcam lux');
    // Sunrise drift between webcam samples glides upward smoothly.
    const rising = combineHybridLux({cameraLux: 10, sunLuxAtSample: 5, currentSunLux: 50});
    assert(rising > 25 && rising < 60, `expected smooth sunrise drift, got ${rising}`);
    // Sunset drift between webcam samples glides downward smoothly.
    const falling = combineHybridLux({cameraLux: 150, sunLuxAtSample: 300, currentSunLux: 30});
    assert(falling > 15 && falling < 60, `expected smooth sunset drift, got ${falling}`);

    // Graph resolution in hybrid mode uses live hybrid reading and falls back cleanly.
    const settings = createFakeSettings({
        'light-source': 'hybrid',
        'use-manual-location': true,
        'manual-latitude': 40.71,
        'manual-longitude': -74.01,
    });
    const noon = new Date('2026-06-21T17:00:00Z');
    const liveHybrid = resolveGraphReading({
        configured: 'hybrid',
        sensorLux: null,
        liveReading: {source: 'hybrid', lux: 65, timestamp: noon.getTime()},
        now: noon,
        settings,
    });
    assert(liveHybrid.mode === 'hybrid' && liveHybrid.lux === 65 && liveHybrid.elevation > 60,
        `expected live hybrid graph state, got ${JSON.stringify(liveHybrid)}`);
    const fallbackHybrid = resolveGraphReading({
        configured: 'hybrid',
        sensorLux: null,
        liveReading: null,
        now: noon,
        settings,
    });
    assert(fallbackHybrid.mode === 'hybrid-fallback' && fallbackHybrid.lux === 1000,
        `expected hybrid sun fallback, got ${JSON.stringify(fallbackHybrid)}`);

    // ScreenController in hybrid mode probes webcam when unlocked, publishes 'hybrid', and cancels on lock.
    let locked = false;
    let cancelled = false;
    let resolveProbe = null;
    const published = [];
    const controller = new ScreenController({
        settings: createFakeSettings({enabled: true, 'light-source': 'hybrid'}),
        backend: createFakeKdeBackend(),
        keyboard: createFakeKeyboard(false),
        getLockState: () => locked,
        probeCamera: cb => {
            resolveProbe = cb;
            return {cancel() { cancelled = true; }, whenStopped(fn) { fn(); }};
        },
        publishReading: reading => published.push(reading),
    });
    controller._connectSensor = () => {};
    controller._connectUPower = () => {};
    controller.start();
    controller._lidState = 'lidless';
    controller._onCameraEligibilityChanged();
    assert(typeof resolveProbe === 'function', 'hybrid mode should start camera probe when unlocked');
    resolveProbe(35);
    assert(published.at(-1)?.source === 'hybrid' && published.at(-1)?.lux === 35,
        `expected published hybrid reading 35, got ${JSON.stringify(published)}`);

    // Locking switches hybrid mode to sun fallback and cancels any new probe.
    locked = true;
    controller.onLockStateChanged();
    assert(published.at(-1)?.source === 'sun',
        `expected lock in hybrid mode to fall back to sun, got ${JSON.stringify(published.at(-1))}`);
    controller.stop();
});
