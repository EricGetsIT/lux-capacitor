// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    ServiceLockMonitor,
    createServiceSession,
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
    estimateCameraLux,
    parseZone1970Coordinates,
    probeCameraLux,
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

function createFakeScreenSaver() {
    let owner = ':1.50';
    let pendingGetActive = [];
    const handlers = new Map();
    let nextId = 1;
    let createCb = null;
    const proxy = {
        get_name_owner: () => owner,
        connect(sig, cb) { const id = nextId++; handlers.set(id, {sig, cb}); return id; },
        disconnect(id) { handlers.delete(id); },
        GetActiveRemote(cb) { pendingGetActive.push(cb); },
    };
    const emit = (sig, ...args) => {
        for (const [, h] of [...handlers]) {
            if (h.sig === sig)
                h.cb(proxy, ...args);
        }
    };
    const monitor = new ServiceLockMonitor({
        createProxy(_cancellable, done) { createCb = done; },
    });
    return {
        monitor,
        connect(error = null) { createCb?.(error ? null : proxy, error); },
        replyActive(active, error = null) {
            const cb = pendingGetActive.shift();
            cb?.(error ? null : [active], error);
        },
        emitActiveChanged(active) {
            emit('g-signal', owner, 'ActiveChanged', new GLib.Variant('(b)', [active]));
        },
        setOwner(nextOwner) {
            owner = nextOwner;
            emit('notify::g-name-owner');
        },
    };
}

function createFakeUPower({lidPresent = true, lidClosed = false, owner = ':1.60'} = {}) {
    let currentOwner = owner;
    const handlers = new Map();
    let nextId = 1;
    const proxy = {
        LidIsPresent: lidPresent,
        LidIsClosed: lidClosed,
        OnBattery: false,
        get_name_owner: () => currentOwner,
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
            proxy.LidIsPresent = present;
            proxy.LidIsClosed = closed;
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

            assert(waitUntil(() => GLib.file_test(pidFile, GLib.FileTest.EXISTS), 2000),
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

            assert(waitUntil(() => !isPidAlive(childPid), 2000),
                `${kind}: capture child ${childPid} kept running after cancellation`);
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
