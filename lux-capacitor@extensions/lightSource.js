// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DEG = Math.PI / 180;
const ZONE1970_PATH = '/usr/share/zoneinfo/zone1970.tab';
const ZONE_TAB_PATH = '/usr/share/zoneinfo/zone.tab';
const COLOR_SCHEMA = 'org.gnome.settings-daemon.plugins.color';

/** Resolve the effective light source given the user setting and hardware presence. */
export function resolveLightSource(configured, hasSensor) {
    if (configured === 'sensor' || configured === 'sun' ||
        configured === 'camera' || configured === 'hybrid')
        return configured;
    return hasSensor ? 'sensor' : 'sun';
}

/**
 * Solar elevation angle in degrees using the standard NOAA approximation.
 * Positive above the horizon, negative below (civil twilight starts at -6 deg).
 */
export function sunElevation(date, latitude, longitude) {
    const start = Date.UTC(date.getUTCFullYear(), 0, 1);
    const dayOfYear = Math.floor((date.getTime() - start) / 86_400_000) + 1;
    const utcHours = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
    const gamma = (2 * Math.PI / 365) * (dayOfYear - 1 + (utcHours - 12) / 24);

    const eqTime = 229.18 * (
        0.000075 +
        0.001868 * Math.cos(gamma) -
        0.032077 * Math.sin(gamma) -
        0.014615 * Math.cos(2 * gamma) -
        0.040849 * Math.sin(2 * gamma)
    );
    const decl =
        0.006918 -
        0.399912 * Math.cos(gamma) +
        0.070257 * Math.sin(gamma) -
        0.006758 * Math.cos(2 * gamma) +
        0.000907 * Math.sin(2 * gamma) -
        0.002697 * Math.cos(3 * gamma) +
        0.00148 * Math.sin(3 * gamma);

    const solarTimeMinutes = (utcHours * 60 + eqTime + 4 * longitude + 1440) % 1440;
    const hourAngle = (solarTimeMinutes / 4 - 180) * DEG;
    const lat = latitude * DEG;
    const sinElev = Math.sin(lat) * Math.sin(decl) +
        Math.cos(lat) * Math.cos(decl) * Math.cos(hourAngle);
    return Math.asin(Math.max(-1, Math.min(1, sinElev))) / DEG;
}

/** Map solar elevation (degrees) to a synthetic lux value (0..1000). */
export function sunElevationToLux(degrees) {
    if (!Number.isFinite(degrees) || degrees <= -6)
        return 0;
    if (degrees <= 0) {
        const t = (degrees + 6) / 6;
        return Math.round(15 * t * t * 10) / 10;
    }
    if (degrees >= 30)
        return 1000;
    const t = degrees / 30;
    return Math.round((15 * Math.pow(1000 / 15, t)) * 10) / 10;
}

function parseIso6709Part(part) {
    const sign = part[0] === '-' ? -1 : 1;
    const digits = part.slice(1);
    const degLen = digits.length === 4 || digits.length === 6 ? 2 : 3;
    const deg = Number(digits.slice(0, degLen));
    const min = Number(digits.slice(degLen, degLen + 2));
    const sec = digits.length > degLen + 2 ? Number(digits.slice(degLen + 2, degLen + 4)) : 0;
    return sign * (deg + min / 60 + sec / 3600);
}

/** Parse coordinates for an IANA timezone name from zone1970.tab or zone.tab. */
export function parseZone1970Coordinates(tabText, timezone) {
    if (!tabText || !timezone)
        return null;
    for (const line of tabText.split('\n')) {
        if (!line || line.startsWith('#'))
            continue;
        const fields = line.split('\t');
        if (fields.length < 3 || fields[2] !== timezone)
            continue;
        const match = fields[1].match(/^([+-]\d{4,6})([+-]\d{5,7})$/);
        if (!match)
            continue;
        const latitude = parseIso6709Part(match[1]);
        const longitude = parseIso6709Part(match[2]);
        if (Number.isFinite(latitude) && Number.isFinite(longitude))
            return {latitude, longitude};
    }
    return null;
}

function readSystemTimezone() {
    const envTz = GLib.getenv('TZ');
    if (envTz && !envTz.startsWith(':'))
        return envTz;
    try {
        const target = GLib.file_read_link('/etc/localtime');
        const marker = '/zoneinfo/';
        const idx = target.indexOf(marker);
        if (idx >= 0)
            return target.slice(idx + marker.length);
    } catch {
        // Fall back to /etc/timezone.
    }
    try {
        const [ok, bytes] = GLib.file_get_contents('/etc/timezone');
        if (ok)
            return new TextDecoder().decode(bytes).trim();
    } catch {
        // Ignore.
    }
    return null;
}

function readGnomeCoordinates() {
    try {
        const schema = Gio.SettingsSchemaSource.get_default()?.lookup(COLOR_SCHEMA, true);
        if (!schema?.has_key('night-light-last-coordinates'))
            return null;
        const color = Gio.Settings.new_full(schema, null, null);
        const [lat, lon] = color.get_value('night-light-last-coordinates').deep_unpack();
        if (Number.isFinite(lat) && Number.isFinite(lon) &&
            lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180)
            return {latitude: lat, longitude: lon, source: 'gnome'};
    } catch {
        // Optional GNOME schema.
    }
    return null;
}

/** Resolve user coordinates: manual setting -> GNOME Night Light -> system timezone -> (0, 0). */
export function detectLocation({
    settings = null, zoneTabPath = ZONE1970_PATH, fallbackZoneTabPath = ZONE_TAB_PATH, timezone = null,
} = {}) {
    if (settings?.get_boolean?.('use-manual-location')) {
        const latitude = settings.get_double('manual-latitude');
        const longitude = settings.get_double('manual-longitude');
        if (Number.isFinite(latitude) && Number.isFinite(longitude) &&
            latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180)
            return {latitude, longitude, source: 'manual'};
    }
    const gnome = readGnomeCoordinates();
    if (gnome)
        return gnome;
    const tz = timezone ?? readSystemTimezone();
    if (tz) {
        for (const path of [zoneTabPath, fallbackZoneTabPath]) {
            try {
                const [ok, bytes] = GLib.file_get_contents(path);
                if (ok) {
                    const coords = parseZone1970Coordinates(new TextDecoder().decode(bytes), tz);
                    if (coords)
                        return {...coords, source: 'timezone', timezone: tz};
                }
            } catch {
                // The zone table may be missing.
            }
        }
    }
    return {latitude: 0, longitude: 0, source: 'fallback'};
}

/**
 * Estimate ambient lux from a camera frame's mean luma (0..255) and optional
 * auto-exposure duration (microseconds) and gain multiplier.
 */
export function estimateCameraLux({meanLuma, exposureUs = null, gain = 1}) {
    if (!Number.isFinite(meanLuma) || meanLuma < 0)
        return null;
    const norm = Math.max(0, Math.min(1, meanLuma / 255));
    if (Number.isFinite(exposureUs) && exposureUs > 0) {
        const safeGain = Number.isFinite(gain) && gain > 0 ? gain : 1;
        // Reference: luma 0.5 at 10 ms exposure and gain 1.0 corresponds to ~150 lux.
        const lux = 300 * norm / ((exposureUs / 10_000) * safeGain);
        return Math.max(0, Math.min(2000, Math.round(lux * 10) / 10));
    }
    // shortcut: luma-only fallback when V4L2 exposure controls are unavailable, calibrate with exposureUs when available.
    return Math.round(Math.pow(norm, 2.2) * 800 * 10) / 10;
}

const DEFAULT_CAMERA = '/dev/video0';

/**
 * List webcams as [device path, name]. Prefers the /dev/v4l links, because
 * /dev/videoN can belong to another camera after a restart.
 */
export function listCameras({sysfsDir = '/sys/class/video4linux', linkDir = '/dev/v4l'} = {}) {
    const names = path => {
        try {
            const dir = GLib.Dir.open(path, 0);
            const found = [];
            for (let name = dir.read_name(); name !== null; name = dir.read_name())
                found.push(name);
            dir.close();
            return found.sort();
        } catch {
            return [];
        }
    };
    const read = path => {
        try {
            return new TextDecoder().decode(GLib.file_get_contents(path)[1]).trim();
        } catch {
            return null;
        }
    };
    const links = new Map();
    // Later links win: by-id names the camera itself, by-path only its port.
    for (const dir of [`${linkDir}/by-path`, `${linkDir}/by-id`]) {
        for (const name of names(dir)) {
            try {
                links.set(GLib.path_get_basename(GLib.file_read_link(`${dir}/${name}`)), `${dir}/${name}`);
            } catch {
                // Unplugged while listing.
            }
        }
    }
    // Index 0 is the picture; higher indexes carry metadata or extra formats.
    return names(sysfsDir)
        .filter(node => read(`${sysfsDir}/${node}/index`) === '0')
        .map(node => [links.get(node) ?? `/dev/${node}`, read(`${sysfsDir}/${node}/name`) || node]);
}

const captureCommandFor = device => [
    'gst-launch-1.0', '-q', 'v4l2src', ...device ? [`device=${device}`] : [], 'num-buffers=10', '!',
    'videoconvert', '!', 'videoscale', '!',
    'video/x-raw,format=GRAY8,width=64,height=48', '!', 'fdsink',
];

const FRAME_BYTES = 64 * 48; // 3072 bytes for GRAY8 64x48
const AVERAGE_FRAMES = 3;
const CAPTURE_TIMEOUT_MS = 8_000;
const V4L2_TIMEOUT_MS = 2_000;

function parseV4l2Output(text) {
    const out = {};
    const expMatch = text.match(/exposure_time_absolute:\s*(\d+)/);
    const gainMatch = text.match(/gain:\s*(\d+)/);
    if (expMatch)
        out.exposureUs = Number(expMatch[1]) * 100;
    if (gainMatch && Number(gainMatch[1]) > 0)
        out.gain = Math.max(1.0, Number(gainMatch[1]) / 16.0);
    return out;
}

/**
 * Sample ambient light via direct external subprocesses (never inside GNOME Shell).
 * GJS directly owns each spawned child from launch through exit, closing startup and
 * force-exit races. Returns a handle with cancel() and whenStopped(cb) which fires
 * asynchronously only after the spawned process has exited and been reaped.
 */
export function probeCameraLux(callback, {
    devicePath = DEFAULT_CAMERA,
    captureCommand = captureCommandFor(devicePath),
    v4l2Command = undefined,
    captureTimeoutMs = CAPTURE_TIMEOUT_MS,
    v4l2TimeoutMs = V4L2_TIMEOUT_MS,
    killGraceMs = 500,
} = {}) {
    let stopped = false;
    const stopListeners = [];
    const notifyStopped = () => {
        if (stopped)
            return;
        stopped = true;
        for (const fn of stopListeners.splice(0))
            fn();
    };
    const whenStopped = fn => {
        if (stopped)
            fn();
        else
            stopListeners.push(fn);
    };

    if (devicePath !== null && !GLib.file_test(devicePath, GLib.FileTest.EXISTS)) {
        notifyStopped();
        callback(null);
        return {cancel() {}, whenStopped};
    }

    const resolvedV4l2 = v4l2Command !== undefined
        ? v4l2Command
        : (devicePath ? ['v4l2-ctl', '-d', devicePath, '--get-ctrl=exposure_time_absolute,gain'] : null);

    let cancelled = false;
    let activeProc = null;
    let activeCancellable = null;
    let activeReaped = false;
    let waitingReap = false;
    let timeoutId = 0;
    let killTimerId = 0;

    const clearTimers = () => {
        if (timeoutId) {
            GLib.source_remove(timeoutId);
            timeoutId = 0;
        }
        if (killTimerId) {
            GLib.source_remove(killTimerId);
            killTimerId = 0;
        }
    };

    const terminateActive = (onExited = notifyStopped) => {
        if (!activeProc || activeReaped)
            return;
        activeCancellable?.cancel();
        try {
            activeProc.send_signal(15); // SIGTERM
        } catch {
            // Process already gone.
        }
        if (!waitingReap) {
            waitingReap = true;
            const proc = activeProc;
            proc.wait_async(null, (source, res) => {
                waitingReap = false;
                activeReaped = true;
                clearTimers();
                try {
                    source.wait_finish(res);
                } catch {
                    // Already exited.
                }
                if (activeProc === proc)
                    activeProc = null;
                onExited();
            });
        }
        if (!activeReaped && !killTimerId) {
            const proc = activeProc;
            killTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, killGraceMs, () => {
                killTimerId = 0;
                if (activeProc === proc && !activeReaped)
                    proc.force_exit(); // SIGKILL directly on the process owning the device
                return GLib.SOURCE_REMOVE;
            });
        }
    };

    const runStep = (argv, stepTimeoutMs, onDone) => {
        if (cancelled) {
            notifyStopped();
            return;
        }
        let proc;
        try {
            proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch {
            onDone(false, null);
            return;
        }
        const cancellable = new Gio.Cancellable();
        activeProc = proc;
        activeCancellable = cancellable;
        activeReaped = false;
        waitingReap = false;
        let stepTimedOut = false;

        timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, stepTimeoutMs, () => {
            timeoutId = 0;
            stepTimedOut = true;
            terminateActive(() => {
                if (cancelled)
                    notifyStopped();
                else
                    onDone(false, null);
            });
            return GLib.SOURCE_REMOVE;
        });

        proc.communicate_async(null, cancellable, (source, result) => {
            let stdoutBytes = null;
            let ok = false;
            try {
                [, stdoutBytes] = source.communicate_finish(result);
                activeReaped = true;
                clearTimers();
                ok = source.get_successful();
            } catch {
                if (!activeReaped && !waitingReap) {
                    waitingReap = true;
                    source.wait_async(null, (p, res) => {
                        waitingReap = false;
                        activeReaped = true;
                        clearTimers();
                        try {
                            p.wait_finish(res);
                        } catch {
                            // Already exited.
                        }
                        if (activeProc === p)
                            activeProc = null;
                        if (cancelled)
                            notifyStopped();
                        else
                            onDone(false, null);
                    });
                    return;
                }
                if (cancelled)
                    return;
                if (stepTimedOut)
                    return;
            }
            if (activeProc === proc)
                activeProc = null;
            if (cancelled) {
                notifyStopped();
                return;
            }
            onDone(ok && !stepTimedOut, stdoutBytes);
        });
    };

    runStep(captureCommand, captureTimeoutMs, (ok, stdoutBytes) => {
        if (cancelled) {
            notifyStopped();
            return;
        }
        const raw = stdoutBytes ? stdoutBytes.toArray() : null;
        if (!ok || !raw || raw.length < FRAME_BYTES) {
            notifyStopped();
            callback(null);
            return;
        }
        const frameCount = Math.min(AVERAGE_FRAMES, Math.floor(raw.length / FRAME_BYTES));
        const sampleBytes = frameCount * FRAME_BYTES;
        let sum = 0;
        const start = raw.length - sampleBytes;
        for (let i = start; i < raw.length; i++)
            sum += raw[i];
        const data = {meanLuma: sum / sampleBytes};

        if (!resolvedV4l2) {
            notifyStopped();
            callback(estimateCameraLux(data));
            return;
        }
        runStep(resolvedV4l2, v4l2TimeoutMs, (vOk, vBytes) => {
            if (cancelled) {
                notifyStopped();
                return;
            }
            if (vOk && vBytes) {
                const text = new TextDecoder().decode(vBytes.toArray());
                Object.assign(data, parseV4l2Output(text));
            }
            notifyStopped();
            callback(estimateCameraLux(data));
        });
    });

    return {
        cancel() {
            if (cancelled)
                return;
            cancelled = true;
            if (!activeProc || activeReaped) {
                clearTimers();
                notifyStopped();
                return;
            }
            terminateActive();
        },
        whenStopped,
    };
}

const VALID_SOURCES = new Set(['sensor', 'sun', 'camera', 'hybrid']);

/**
 * Anchor ambient lux to the latest webcam sample while gliding smoothly with
 * sunrise/sunset changes between camera captures.
 */
export function combineHybridLux({cameraLux, sunLuxAtSample, currentSunLux, sunWeight = 0.7}) {
    if (!Number.isFinite(cameraLux) || cameraLux < 0)
        return Number.isFinite(currentSunLux) && currentSunLux >= 0 ? currentSunLux : 0;
    const baseSun = Number.isFinite(sunLuxAtSample) && sunLuxAtSample >= 0 ? sunLuxAtSample : 0;
    const nowSun = Number.isFinite(currentSunLux) && currentSunLux >= 0 ? currentSunLux : baseSun;
    const sunDelta = Math.log1p(nowSun) - Math.log1p(baseSun);
    const combinedLog = Math.max(0, Math.log1p(cameraLux) + sunDelta * sunWeight);
    return Math.min(2000, Math.round(Math.expm1(combinedLog) * 10) / 10);
}

/** Path to the RAM-backed runtime file sharing the controller's latest light reading. */
export function liveReadingPath() {
    const override = GLib.getenv('LUX_LIVE_READING_PATH');
    if (override)
        return override;
    return GLib.build_filenamev([GLib.get_user_runtime_dir(), 'lux-capacitor', 'live-reading.json']);
}

/** Atomically publish the controller's latest reading (or clear it when null). */
export function writeLiveReading(reading, path = liveReadingPath()) {
    try {
        if (reading === null) {
            GLib.unlink(path);
            return;
        }
        if (!VALID_SOURCES.has(reading.source) || !Number.isFinite(reading.lux) || reading.lux < 0)
            return;
        const dir = GLib.path_get_dirname(path);
        GLib.mkdir_with_parents(dir, 0o700);
        const payload = JSON.stringify({
            source: reading.source,
            lux: reading.lux,
            timestamp: Number.isFinite(reading.timestamp) ? reading.timestamp : Date.now(),
        });
        GLib.file_set_contents(path, payload);
    } catch {
        // Runtime dir unavailable; never interfere with brightness control.
    }
}

/** Read the controller's latest published reading, or null if absent/invalid. */
export function readLiveReading(path = liveReadingPath()) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        if (!ok)
            return null;
        const parsed = JSON.parse(new TextDecoder().decode(bytes));
        if (!parsed || !VALID_SOURCES.has(parsed.source) ||
            !Number.isFinite(parsed.lux) || parsed.lux < 0)
            return null;
        return {
            source: parsed.source,
            lux: parsed.lux,
            timestamp: Number.isFinite(parsed.timestamp) ? parsed.timestamp : 0,
        };
    } catch {
        return null;
    }
}

/**
 * Resolve the light reading and scale the Settings graph should display
 * for the active light source.
 */
export function resolveGraphReading({
    configured = 'auto',
    sensorLux = null,
    liveReading = null,
    now = new Date(),
    settings = null,
} = {}) {
    const hasSensor = sensorLux !== null || liveReading?.source === 'sensor';
    const active = resolveLightSource(configured, hasSensor);
    if (active === 'sensor') {
        const lux = sensorLux !== null ? sensorLux
            : (liveReading?.source === 'sensor' ? liveReading.lux : null);
        return {active, mode: 'sensor', lux, maxLux: 2000, elevation: null, timestamp: null};
    }
    if (active === 'camera') {
        if (liveReading?.source === 'camera') {
            return {
                active,
                mode: 'camera',
                lux: liveReading.lux,
                maxLux: 2000,
                elevation: null,
                timestamp: liveReading.timestamp,
            };
        }
        const loc = detectLocation({settings});
        const elevation = sunElevation(now, loc.latitude, loc.longitude);
        const lux = liveReading?.source === 'sun'
            ? liveReading.lux
            : sunElevationToLux(elevation);
        return {
            active,
            mode: 'camera-fallback',
            lux,
            maxLux: 1000,
            elevation,
            timestamp: liveReading?.timestamp ?? null,
        };
    }
    if (active === 'hybrid') {
        const loc = detectLocation({settings});
        const elevation = sunElevation(now, loc.latitude, loc.longitude);
        if (liveReading?.source === 'hybrid') {
            return {
                active,
                mode: 'hybrid',
                lux: liveReading.lux,
                maxLux: 2000,
                elevation,
                timestamp: liveReading.timestamp,
            };
        }
        const lux = liveReading?.source === 'sun'
            ? liveReading.lux
            : sunElevationToLux(elevation);
        return {
            active,
            mode: 'hybrid-fallback',
            lux,
            maxLux: 1000,
            elevation,
            timestamp: liveReading?.timestamp ?? null,
        };
    }
    const loc = detectLocation({settings});
    const elevation = sunElevation(now, loc.latitude, loc.longitude);
    const lux = sunElevationToLux(elevation);
    return {active: 'sun', mode: 'sun', lux, maxLux: 1000, elevation, timestamp: null};
}
