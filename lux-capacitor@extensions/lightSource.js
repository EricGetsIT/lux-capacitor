// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DEG = Math.PI / 180;
const ZONE1970_PATH = '/usr/share/zoneinfo/zone1970.tab';
const COLOR_SCHEMA = 'org.gnome.settings-daemon.plugins.color';

/** Resolve the effective light source given the user setting and hardware presence. */
export function resolveLightSource(configured, hasSensor) {
    if (configured === 'sensor' || configured === 'sun' || configured === 'camera')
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

/** Parse coordinates for an IANA timezone name from zone1970.tab contents. */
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
export function detectLocation({settings = null, zoneTabPath = ZONE1970_PATH, timezone = null} = {}) {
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
        try {
            const [ok, bytes] = GLib.file_get_contents(zoneTabPath);
            if (ok) {
                const coords = parseZone1970Coordinates(new TextDecoder().decode(bytes), tz);
                if (coords)
                    return {...coords, source: 'timezone', timezone: tz};
            }
        } catch {
            // zone1970.tab missing.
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

const DEFAULT_CAPTURE_COMMAND = [
    'gst-launch-1.0', '-q', 'v4l2src', 'num-buffers=5', '!',
    'videoconvert', '!', 'videoscale', '!',
    'video/x-raw,format=GRAY8,width=64,height=48', '!', 'fdsink',
];

const CAMERA_HELPER_SCRIPT = `
import json, os, re, signal, subprocess, sys

cfg = json.loads(sys.argv[1])
current = None

def stop_child(proc):
    if proc is None or proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        proc.wait(timeout=0.2)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            proc.wait(timeout=1.0)
        except subprocess.TimeoutExpired:
            pass

def on_signal(_signum, _frame):
    stop_child(current)
    sys.exit(143)

signal.signal(signal.SIGTERM, on_signal)
signal.signal(signal.SIGINT, on_signal)

current = subprocess.Popen(
    cfg["captureCommand"],
    stdout=subprocess.PIPE,
    stderr=subprocess.DEVNULL,
    start_new_session=True,
)
try:
    stdout, _ = current.communicate(timeout=8)
    rc = current.returncode
finally:
    stop_child(current)
    current = None

frame = stdout[-3072:] if stdout else b""
if rc != 0 or len(frame) < 3072:
    sys.exit(1)

out = {"meanLuma": sum(frame) / len(frame)}
v4l2_cmd = cfg.get("v4l2Command")
if v4l2_cmd:
    try:
        current = subprocess.Popen(
            v4l2_cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            v_out, _ = current.communicate(timeout=2)
            v_rc = current.returncode
        finally:
            stop_child(current)
            current = None
        if v_rc == 0 and v_out:
            text = v_out.decode("utf-8", "replace")
            m_exp = re.search(r"exposure_time_absolute:\\s*(\\d+)", text)
            m_gain = re.search(r"gain:\\s*(\\d+)", text)
            if m_exp:
                out["exposureUs"] = int(m_exp.group(1)) * 100
            if m_gain and int(m_gain.group(1)) > 0:
                out["gain"] = max(1.0, int(m_gain.group(1)) / 16.0)
    except Exception:
        pass

print(json.dumps(out))
`.trim();

/**
 * Sample ambient light via a short-lived subprocess (never inside GNOME Shell).
 * Calls callback(lux | null) when finished; returns a handle with cancel() that
 * asynchronously terminates and reaps both the helper and its capture child.
 */
export function probeCameraLux(callback, {
    devicePath = '/dev/video0',
    captureCommand = DEFAULT_CAPTURE_COMMAND,
    v4l2Command = undefined,
    killGraceMs = 500,
} = {}) {
    if (devicePath !== null && !GLib.file_test(devicePath, GLib.FileTest.EXISTS)) {
        callback(null);
        return {cancel() {}};
    }
    const resolvedV4l2 = v4l2Command !== undefined
        ? v4l2Command
        : (devicePath ? ['v4l2-ctl', '-d', devicePath, '--get-ctrl=exposure_time_absolute,gain'] : null);
    const payload = JSON.stringify({captureCommand, v4l2Command: resolvedV4l2});

    let proc;
    try {
        proc = Gio.Subprocess.new(
            ['python3', '-c', CAMERA_HELPER_SCRIPT, payload],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
    } catch {
        callback(null);
        return {cancel() {}};
    }

    const cancellable = new Gio.Cancellable();
    let cancelled = false;
    let reaped = false;
    let waitingReap = false;
    let killTimerId = 0;

    const clearKillTimer = () => {
        if (killTimerId) {
            GLib.source_remove(killTimerId);
            killTimerId = 0;
        }
    };

    const ensureReaped = () => {
        if (reaped || waitingReap)
            return;
        waitingReap = true;
        proc.wait_async(null, (source, res) => {
            reaped = true;
            waitingReap = false;
            clearKillTimer();
            try {
                source.wait_finish(res);
            } catch {
                // Already exited.
            }
        });
    };

    proc.communicate_utf8_async(null, cancellable, (source, result) => {
        let stdout = null;
        let ok = false;
        try {
            [, stdout] = source.communicate_utf8_finish(result);
            reaped = true;
            clearKillTimer();
            ok = source.get_successful();
        } catch {
            ensureReaped();
        }
        if (cancelled)
            return;
        if (!ok) {
            callback(null);
            return;
        }
        try {
            const data = JSON.parse((stdout ?? '').trim());
            callback(estimateCameraLux(data));
        } catch {
            callback(null);
        }
    });

    return {
        cancel() {
            if (cancelled)
                return;
            cancelled = true;
            cancellable.cancel();
            if (reaped)
                return;
            try {
                proc.send_signal(15); // SIGTERM -> helper stops capture child's process group
            } catch {
                // Process already gone.
            }
            ensureReaped();
            if (!reaped && !killTimerId) {
                killTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, killGraceMs, () => {
                    killTimerId = 0;
                    if (!reaped)
                        proc.force_exit();
                    return GLib.SOURCE_REMOVE;
                });
            }
        },
    };
}
