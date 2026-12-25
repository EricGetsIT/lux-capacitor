// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    AmbientLightFilter,
    BATTERY_DIM_FACTOR,
    BRIGHTNESS_EPSILON,
    CAMERA_DEADBAND_SCALE,
    CAMERA_FADE_SCALE,
    advanceScreenBrightness,
    normalizeLightReading,
    parseAnchors,
    preferredBrightness,
    screenFadeRate,
    upsertPreference,
} from './brightnessModel.js';
import {removeSource} from './keyboardController.js';
import {
    combineHybridLux,
    detectLocation,
    probeCameraLux,
    resolveLightSource,
    sunElevation,
    sunElevationToLux,
    writeLiveReading,
} from './lightSource.js';
export {BRIGHTNESS_EPSILON};

const SENSOR_XML = `
<node>
  <interface name="net.hadess.SensorProxy">
    <method name="ClaimLight"/>
    <method name="ReleaseLight"/>
    <property name="HasAmbientLight" type="b" access="read"/>
    <property name="LightLevel" type="d" access="read"/>
    <property name="LightLevelUnit" type="s" access="read"/>
  </interface>
</node>`;
const SensorProxy = Gio.DBusProxy.makeProxyWrapper(SENSOR_XML);

const UPOWER_XML = `
<node>
  <interface name="org.freedesktop.UPower">
    <property name="OnBattery" type="b" access="read"/>
    <property name="LidIsClosed" type="b" access="read"/>
    <property name="LidIsPresent" type="b" access="read"/>
  </interface>
</node>`;
const UPowerProxy = Gio.DBusProxy.makeProxyWrapper(UPOWER_XML);
const SCREEN_OPTION_KEYS = ['transition-speed', 'light-sensitivity',
    'screen-min-brightness', 'screen-max-brightness', 'dim-on-battery'];
const LIGHT_SOURCE_KEYS = ['light-source', 'camera-interval-minutes', 'camera-device',
    'use-manual-location', 'manual-latitude', 'manual-longitude'];

const TICK_MS = 33;
const LUX_CHECK_MS = 250;
const MANUAL_HOLD_US = 1_500_000;
const SENSOR_SETTLE_US = 5_000_000;
const SAVE_DELAY_MS = 500;
const SETTLE_MS = 200;

// Track stopping camera probes across stop/start and GNOME disable/enable lifecycles
// so a new controller never launches a second capture before the previous process exits.
const stoppingCameraProbes = new Set();
const teardownWaiters = new Set();

function notifyTeardownWaiters() {
    if (stoppingCameraProbes.size > 0)
        return;
    for (const waiter of [...teardownWaiters])
        waiter();
}

/**
 * Wrap a costly brightness write so that a burst of calls becomes one write of the
 * latest value, after no new value has arrived for settleMs.
 */
export function settledWrite(write, settleMs = SETTLE_MS) {
    let timerId = 0;
    let latest = [];
    const settled = (...args) => {
        latest = args;
        removeSource(timerId);
        timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, settleMs, () => {
            timerId = 0;
            write(...latest);
            return GLib.SOURCE_REMOVE;
        });
    };
    settled.cancel = () => {
        timerId = removeSource(timerId);
    };
    settled.flush = () => {
        if (!timerId)
            return;
        settled.cancel();
        write(...latest);
    };
    Object.defineProperty(settled, 'pending', {get: () => timerId !== 0});
    return settled;
}

function needsWrite(shown, level, step) {
    if (step) {
        const maxLevel = Math.round(1 / step);
        return Math.round(level * maxLevel) !== Math.round(shown * maxLevel);
    }
    return Math.abs(level - shown) >= BRIGHTNESS_EPSILON;
}

// backend.value is 0..1, or null while unavailable. backend.instant skips the fade
// where every write is costly. The desktop calls onUserChange() for manual changes only.
export class ScreenController {
    constructor({
        settings,
        backend,
        keyboard = null,
        onStateChanged = () => {},
        getLockState = () => null,
        probeCamera = probeCameraLux,
        publishReading = writeLiveReading,
    }) {
        this._settings = settings;
        this._backend = backend;
        this._keyboard = keyboard;
        this._onStateChanged = onStateChanged;
        this._getLockState = getLockState;
        this._probeCamera = probeCamera;
        this._publishReading = publishReading;
        this._destroyed = true;
        this._sensorGeneration = 0;
        this._cameraProbeGeneration = 0;
    }

    get autoEnabled() {
        return this._autoEnabled;
    }

    start() {
        if (!this._destroyed)
            return;
        this._destroyed = false;
        this._anchors = this._loadAnchors();
        this._anchorUnit = this._settings.get_string('anchor-unit');
        this._saveAnchorsId = 0;
        this._autoEnabled = this._settings.get_boolean('enabled');
        this._lux = null;
        this._luxSource = null;
        this._targetLux = null;
        this._luxFilter = new AmbientLightFilter();
        this._luxTimerId = 0;
        this._unit = null;
        this._target = null;
        this._level = null;
        this._velocity = 0;
        this._fadeRate = null;
        this._holdUntil = 0;
        this._lastTick = 0;
        this._timerId = 0;
        this._sensorRetryId = 0;
        this._claimRetryId = 0;
        this._sensorSettleId = 0;
        this._fallbackTimerId = 0;
        this._hybridSunTimerId = 0;
        this._hybridAnchor = null;
        this._fallbackMode = null;
        this._cameraProbe = null;
        this._cameraPendingStart = false;
        this._cameraSampledWhileEligible = false;
        this._teardownWaiter = () => this._onCameraTeardownComplete();
        this._sensor = null;
        this._sensorChecked = false;
        this._cancellable = new Gio.Cancellable();
        this._sensorClaimed = false;
        this._claimPending = false;
        this._sensorGeneration++;
        this._lastKeyboardAuto = this._keyboard?.autoEnabled ?? false;
        this._onBattery = false;
        this._lidClosed = false;
        this._lidState = 'unknown';
        this._upower = null;
        this._powerChangedId = 0;
        this._upowerOwnerId = 0;
        this._writingAnchors = false;
        this._readScreenOptions();

        this._settingsIds = [
            this._settings.connect('changed::enabled', () => this._onEnabledChanged()),
            this._settings.connect('changed::anchors', () => this._onAnchorsChanged()),
            ...SCREEN_OPTION_KEYS.map(key =>
                this._settings.connect(`changed::${key}`, () => this._onScreenOptionsChanged())),
            ...LIGHT_SOURCE_KEYS.map(key =>
                this._settings.connect(`changed::${key}`, () => this._updateLightSource(true))),
        ];
        this._connectSensor();
        this._connectUPower();
        this._updateLightSource();
    }

    stop() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        // Disable runs on logout, so write a pending preference now.
        if (this._saveAnchorsId) {
            this._saveAnchorsId = removeSource(this._saveAnchorsId);
            this._saveAnchors();
        }
        this._sensorRetryId = removeSource(this._sensorRetryId);
        this._claimRetryId = removeSource(this._claimRetryId);
        teardownWaiters.delete(this._teardownWaiter);
        this._stopFallbackSource();
        this._releaseSensor();
        this._resetSensorState();
        this._publishReading(null);
        this._cancellable?.cancel();

        if (this._sensor) {
            this._sensor.disconnect(this._sensorPropertiesId);
            this._sensor.disconnect(this._sensorOwnerId);
            this._sensor = null;
        }
        for (const id of this._settingsIds)
            this._settings.disconnect(id);
        this._settingsIds = [];
        if (this._upower) {
            if (this._powerChangedId)
                this._upower.disconnect(this._powerChangedId);
            if (this._upowerOwnerId)
                this._upower.disconnect(this._upowerOwnerId);
            this._powerChangedId = 0;
            this._upowerOwnerId = 0;
            this._upower = null;
        }
        this._lidState = 'unknown';
        this._cancellable = null;
    }

    onUserChange() {
        if (this._destroyed || !this._autoEnabled || this._targetLux === null)
            return;
        const value = this._backend.value;
        if (!Number.isFinite(value))
            return;

        const now = GLib.get_monotonic_time();
        const lux = this._luxFilter.fastLux(now);
        // Learn the undimmed level so the preference also applies on AC.
        this._anchors = upsertPreference(this._anchors, lux,
            Math.min(1, value / this._batteryFactor()));
        this._anchorUnit = this._unit ?? '';
        this._scheduleAnchorSave();
        this._targetLux = lux;
        this._target = value;
        this._holdUntil = now + MANUAL_HOLD_US;
        this._stopTimer();
        this._luxFilter.restartWait();
        this._evaluateLux(now);
    }

    retarget() {
        if (this._autoEnabled && this._targetLux !== null && this._target !== null) {
            // A replacement display starts at its own hardware level.
            if (this._level !== null && Math.abs(this._level - this._backend.value) >
                Math.max(BRIGHTNESS_EPSILON, this._backend.stepSize ?? 0))
                this._stopTimer();
            this._setTarget(this._target);
        }
    }

    _onEnabledChanged() {
        const enabled = this._settings.get_boolean('enabled');
        if (enabled === this._autoEnabled)
            return;
        this._autoEnabled = enabled;

        // Turning Auto off or on resets learned preferences to the default curve.
        this._clearAnchors();
        this._resetLuxFilter();
        this._target = null;
        this._holdUntil = 0;
        this._stopTimer();

        if (enabled) {
            this._updateLightSource();
            if (this._sensorClaimed) {
                this._readLux();
            } else if (this._sensorDesired()) {
                this._claimSensor();
            } else if (!this._lidClosed && this._lux !== null) {
                const active = this._activeLightSource();
                const matches = this._luxSource === active ||
                    ((active === 'camera' || active === 'hybrid') && !this._cameraEligible() && this._luxSource === 'sun');
                // Join an existing fallback source immediately with its most recent eligible reading.
                if (matches)
                    this._screenReading(this._lux, GLib.get_monotonic_time());
            }
        } else {
            this._updateSensorClaim();
            this._updateLightSource();
        }
        this._onStateChanged();
    }

    onKeyboardChanged() {
        if (this._destroyed)
            return;
        const autoEnabled = this._keyboard?.autoEnabled ?? false;
        const autoChanged = autoEnabled !== this._lastKeyboardAuto;
        const resumedAuto = autoEnabled && !this._lastKeyboardAuto;
        this._lastKeyboardAuto = autoEnabled;
        if (autoChanged)
            this._updateLightSource();
        if (resumedAuto) {
            if (this._sensorClaimed)
                this._readLux();
            else if (!this._lidClosed && this._lux !== null &&
                this._luxSource === this._activeLightSource())
                this._keyboard?.onSensorLevel(this._lux);
        }
    }

    onLockStateChanged() {
        this._onCameraEligibilityChanged();
    }

    whenCameraStopped(cb) {
        if (!this._cameraProbe && stoppingCameraProbes.size === 0) {
            cb();
            return;
        }
        const waiter = () => {
            if (this._cameraProbe || stoppingCameraProbes.size > 0)
                return;
            teardownWaiters.delete(waiter);
            cb();
        };
        teardownWaiters.add(waiter);
    }

    _configuredLightSource() {
        try {
            return this._settings.get_string('light-source') || 'auto';
        } catch {
            return 'auto';
        }
    }

    _activeLightSource() {
        const hasSensor = this._sensorClaimed ||
            (!!this._sensor?.HasAmbientLight && !!this._sensor?.get_name_owner());
        return resolveLightSource(this._configuredLightSource(), hasSensor);
    }

    _cameraDevice() {
        try {
            return this._settings.get_string('camera-device') || undefined;
        } catch {
            return undefined;
        }
    }

    _usesCamera() {
        const configured = this._configuredLightSource();
        return configured === 'camera' || configured === 'hybrid';
    }

    _cameraEligible() {
        if (this._destroyed)
            return false;
        if (!this._usesCamera())
            return false;
        if (!this._autoEnabled && !this._keyboard?.autoEnabled)
            return false;
        if (this._getLockState() !== false)
            return false;
        return this._lidState === 'open' || this._lidState === 'lidless';
    }

    _onCameraEligibilityChanged() {
        if (this._destroyed)
            return;
        if (!this._usesCamera()) {
            this._cancelCameraProbe();
            this._hybridAnchor = null;
            this._cameraSampledWhileEligible = false;
            return;
        }
        if (!this._cameraEligible()) {
            this._cancelCameraProbe();
            this._hybridAnchor = null;
            this._cameraSampledWhileEligible = false;
            if (!this._lidClosed && (this._autoEnabled || !!this._keyboard?.autoEnabled))
                this._sampleSun();
            return;
        }
        if (!this._cameraSampledWhileEligible)
            this._sampleCamera();
    }

    _onCameraTeardownComplete() {
        teardownWaiters.delete(this._teardownWaiter);
        if (this._destroyed || !this._cameraPendingStart)
            return;
        this._cameraPendingStart = false;
        if (this._cameraEligible() && !this._cameraProbe && stoppingCameraProbes.size === 0)
            this._sampleCamera();
    }

    _sensorDesired() {
        const source = this._configuredLightSource();
        if (source === 'sun' || source === 'camera' || source === 'hybrid')
            return false;
        return !this._lidClosed && (this._autoEnabled || !!this._keyboard?.autoEnabled);
    }

    _updateLightSource(configChanged = false) {
        if (this._destroyed)
            return;
        this._updateSensorClaim();
        const configured = this._configuredLightSource();
        if (configured === 'auto') {
            this._cancelCameraProbe();
            this._cameraSampledWhileEligible = false;
            if (!this._sensorChecked)
                return;
            // While iio-sensor-proxy is restarting (e.g. after suspend), wait for it instead of flashing sun mode.
            if (this._sensor && !this._sensor.get_name_owner()) {
                this._stopFallbackSource();
                return;
            }
        }
        const active = this._activeLightSource();
        const wantAny = !this._lidClosed && (this._autoEnabled || !!this._keyboard?.autoEnabled);
        if (!wantAny || active === 'sensor') {
            this._stopFallbackSource();
            return;
        }
        if (active === 'sun') {
            if (this._fallbackMode === 'sun' && this._fallbackTimerId && !configChanged)
                return;
            this._stopFallbackSource();
            this._fallbackMode = 'sun';
            this._sampleSun();
            this._fallbackTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
                this._sampleSun();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (active === 'camera' || active === 'hybrid') {
            let minutes = 5;
            try {
                minutes = Math.max(1, Math.min(30, this._settings.get_int('camera-interval-minutes')));
            } catch {
                // Default 5 minutes in minimal test settings mocks.
            }
            const modeKey = `${active}:${minutes}:${this._cameraDevice() ?? ''}`;
            if (this._fallbackMode === modeKey && this._fallbackTimerId &&
                !(active === 'hybrid' && configChanged))
                return;
            this._stopFallbackSource();
            this._fallbackMode = modeKey;
            this._sampleCamera();
            this._fallbackTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, minutes * 60, () => {
                this._sampleCamera();
                return GLib.SOURCE_CONTINUE;
            });
            if (active === 'hybrid') {
                this._hybridSunTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
                    this._sampleHybridSun();
                    return GLib.SOURCE_CONTINUE;
                });
            }
        }
    }

    _cancelCameraProbe() {
        this._cameraPendingStart = false;
        teardownWaiters.delete(this._teardownWaiter);
        this._cameraProbeGeneration++;
        const probe = this._cameraProbe;
        if (!probe || probe.stopping)
            return;
        probe.stopping = true;
        stoppingCameraProbes.add(probe);
        const finishStop = () => {
            if (probe.done)
                return;
            probe.done = true;
            stoppingCameraProbes.delete(probe);
            if (this._cameraProbe === probe)
                this._cameraProbe = null;
            notifyTeardownWaiters();
        };
        if (typeof probe.handle?.whenStopped === 'function') {
            probe.handle.whenStopped(finishStop);
            probe.handle.cancel?.();
        } else {
            probe.handle?.cancel?.();
            finishStop();
        }
    }

    _stopFallbackSource() {
        const hadFallback = this._fallbackMode !== null || this._fallbackTimerId !== 0 ||
            this._hybridSunTimerId !== 0 || this._cameraProbe !== null;
        this._fallbackTimerId = removeSource(this._fallbackTimerId);
        this._hybridSunTimerId = removeSource(this._hybridSunTimerId);
        this._hybridAnchor = null;
        this._fallbackMode = null;
        this._cancelCameraProbe();
        this._cameraSampledWhileEligible = false;
        if (hadFallback && (this._luxSource === 'sun' || this._luxSource === 'camera' || this._luxSource === 'hybrid')) {
            this._lux = null;
            this._luxSource = null;
            this._resetLuxFilter();
            this._stopTimer();
        }
    }

    _currentSunLux() {
        const loc = detectLocation({settings: this._settings});
        return sunElevationToLux(sunElevation(new Date(), loc.latitude, loc.longitude));
    }

    _sampleSun() {
        if (this._destroyed || this._lidClosed)
            return;
        this._applyReading(this._currentSunLux(), 'lux', GLib.get_monotonic_time(), 'sun');
    }

    _sampleHybridSun() {
        if (this._destroyed || this._lidClosed || this._configuredLightSource() !== 'hybrid')
            return;
        if (!this._hybridAnchor || !this._cameraEligible()) {
            if (this._autoEnabled || !!this._keyboard?.autoEnabled)
                this._sampleSun();
            return;
        }
        const currentSunLux = this._currentSunLux();
        const lux = combineHybridLux({...this._hybridAnchor, currentSunLux});
        this._applyReading(lux, 'lux', GLib.get_monotonic_time(), 'hybrid');
    }

    _sampleCamera() {
        if (!this._cameraEligible()) {
            this._cancelCameraProbe();
            this._hybridAnchor = null;
            this._cameraSampledWhileEligible = false;
            if (!this._destroyed && !this._lidClosed && (this._autoEnabled || !!this._keyboard?.autoEnabled))
                this._sampleSun();
            return;
        }
        // Wait for any stopping probe (including from a previous controller lifecycle) before spawning another.
        if (this._cameraProbe?.stopping || stoppingCameraProbes.size > 0) {
            this._cameraPendingStart = true;
            teardownWaiters.add(this._teardownWaiter);
            return;
        }
        if (this._cameraProbe)
            return;
        const probe = {generation: ++this._cameraProbeGeneration, handle: null, stopping: false, done: false};
        this._cameraProbe = probe;
        this._cameraSampledWhileEligible = true;
        probe.handle = this._probeCamera(lux => {
            if (probe.stopping || this._cameraProbe !== probe ||
                probe.generation !== this._cameraProbeGeneration)
                return;
            probe.done = true;
            this._cameraProbe = null;
            if (!this._cameraEligible())
                return;
            if (lux !== null) {
                if (this._configuredLightSource() === 'hybrid') {
                    const currentSunLux = this._currentSunLux();
                    this._hybridAnchor = {cameraLux: lux, sunLuxAtSample: currentSunLux};
                    const combined = combineHybridLux({...this._hybridAnchor, currentSunLux});
                    this._applyReading(combined, 'lux', GLib.get_monotonic_time(), 'hybrid');
                } else {
                    this._applyReading(lux, 'lux', GLib.get_monotonic_time(), 'camera');
                }
            } else {
                this._hybridAnchor = null;
                this._sampleSun();
            }
        }, {devicePath: this._cameraDevice()});
    }

    _updateSensorClaim() {
        if (this._sensorDesired()) {
            if (!this._sensorClaimed)
                this._claimSensor();
        } else {
            this._releaseSensor();
            this._claimRetryId = removeSource(this._claimRetryId);
        }
    }

    _loadAnchors() {
        // Earlier versions could store contradicting preferences.
        return parseAnchors(this._settings.get_string('anchors'));
    }

    _scheduleAnchorSave() {
        // A slider drag emits many updates; write the settled preference once.
        removeSource(this._saveAnchorsId);
        this._saveAnchorsId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SAVE_DELAY_MS,
            () => {
                this._saveAnchorsId = 0;
                this._saveAnchors();
                return GLib.SOURCE_REMOVE;
            });
    }

    _saveAnchors() {
        this._writingAnchors = true;
        try {
            this._settings.set_string('anchors', JSON.stringify(this._anchors));
            this._settings.set_string('anchor-unit', this._anchorUnit);
        } finally {
            this._writingAnchors = false;
        }
    }

    _onAnchorsChanged() {
        // The preferences window resets learned brightness through settings.
        if (this._writingAnchors)
            return;
        this._saveAnchorsId = removeSource(this._saveAnchorsId);
        this._anchors = this._loadAnchors();
        this._anchorUnit = this._settings.get_string('anchor-unit');
        this._retargetNow();
    }

    _readScreenOptions() {
        this._speed = this._settings.get_string('transition-speed');
        this._sensitivity = this._settings.get_string('light-sensitivity');
        this._limits = {
            min: this._settings.get_int('screen-min-brightness') / 100,
            max: this._settings.get_int('screen-max-brightness') / 100,
        };
        this._dimOnBattery = this._settings.get_boolean('dim-on-battery');
    }

    _onScreenOptionsChanged() {
        this._readScreenOptions();
        this._retargetNow();
    }

    _retargetNow() {
        this._resetLuxFilter();
        this._fadeRate = null;
        if (this._autoEnabled && this._lux !== null)
            this._screenReading(this._lux, GLib.get_monotonic_time());
    }

    _resetLuxFilter() {
        this._luxTimerId = removeSource(this._luxTimerId);
        this._luxFilter = new AmbientLightFilter();
        this._targetLux = null;
    }

    _batteryFactor() {
        return this._dimOnBattery && this._onBattery ? BATTERY_DIM_FACTOR : 1;
    }

    _connectUPower() {
        const cancellable = this._cancellable;
        new UPowerProxy(Gio.DBus.system, 'org.freedesktop.UPower',
            '/org/freedesktop/UPower', (proxy, error) => {
                // A request cancelled by stop() can finish after a quick
                // re-enable; it belongs to the previous session.
                if (this._destroyed || cancellable !== this._cancellable)
                    return;
                if (error) {
                    console.error(`Lux Capacitor: power status unavailable: ${error}`);
                    this._lidState = 'unknown';
                    this._onCameraEligibilityChanged();
                    return;
                }
                this._upower = proxy;
                this._powerChangedId = proxy.connect('g-properties-changed',
                    () => this._onPowerChanged());
                this._upowerOwnerId = proxy.connect('notify::g-name-owner',
                    () => this._onUPowerOwnerChanged());
                this._onPowerChanged();
            }, cancellable);
    }

    _onUPowerOwnerChanged() {
        if (!this._upower?.get_name_owner()) {
            this._lidState = 'unknown';
            this._onCameraEligibilityChanged();
            return;
        }
        this._onPowerChanged();
    }

    _readUPowerBoolean(name) {
        if (!this._upower)
            return null;
        if (typeof this._upower.get_cached_property === 'function') {
            const cached = this._upower.get_cached_property(name);
            const val = cached ? cached.deep_unpack() : null;
            return typeof val === 'boolean' ? val : null;
        }
        const val = this._upower[name];
        return typeof val === 'boolean' ? val : null;
    }

    _onPowerChanged() {
        const hasOwner = typeof this._upower?.get_name_owner === 'function'
            ? !!this._upower.get_name_owner() : !!this._upower;
        let nextLidState = 'unknown';
        if (this._upower && hasOwner) {
            const lidPresent = this._readUPowerBoolean('LidIsPresent');
            const lidClosed = this._readUPowerBoolean('LidIsClosed');
            if (lidPresent === false)
                nextLidState = 'lidless';
            else if (lidPresent === true && lidClosed === true)
                nextLidState = 'closed';
            else if (lidPresent === true && lidClosed === false)
                nextLidState = 'open';
        }
        const lidStateChanged = nextLidState !== this._lidState;
        this._lidState = nextLidState;

        // Preserve a known closed lid across UPower property invalidation (unknown);
        // only confirmed open or lidless reopens the lid.
        const lidClosed = nextLidState === 'closed' ? true
            : (nextLidState === 'open' || nextLidState === 'lidless') ? false
            : this._lidClosed;
        if (lidClosed !== this._lidClosed) {
            this._lidClosed = lidClosed;
            this._onLidChanged();
        } else if (lidStateChanged) {
            this._onCameraEligibilityChanged();
        }
        const onBattery = !!this._upower?.OnBattery;
        if (onBattery === this._onBattery)
            return;
        this._onBattery = onBattery;
        if (this._dimOnBattery)
            this._retargetNow();
    }

    // A closed lid covers the light sensor, which then reads darkness, and
    // hides the built-in screen and keyboard. Docked laptops keep running
    // like this, so release the sensor and turn the keyboard light off until
    // the lid opens; the reopened sensor's first reading retargets both.
    _onLidChanged() {
        this._keyboard?.setLidClosed(this._lidClosed);
        if (this._lidClosed) {
            this._resetLuxFilter();
            this._stopTimer();
            this._lux = null;
        }
        this._targetLux = null;
        this._updateLightSource();
        this._onStateChanged();
    }

    _clearAnchors() {
        this._saveAnchorsId = removeSource(this._saveAnchorsId);
        this._anchors = [];
        this._anchorUnit = '';
        this._saveAnchors();
    }

    _connectSensor() {
        const cancellable = this._cancellable;
        new SensorProxy(Gio.DBus.system, 'net.hadess.SensorProxy',
            '/net/hadess/SensorProxy', (proxy, error) => {
                if (this._destroyed || cancellable !== this._cancellable)
                    return;
                if (error) {
                    console.error(`Lux Capacitor: light sensor unavailable: ${error}`);
                    this._sensorChecked = true;
                    this._updateLightSource();
                    this._onStateChanged();
                    this._sensorRetryId = GLib.timeout_add_seconds(
                        GLib.PRIORITY_DEFAULT, 15, () => {
                            this._sensorRetryId = 0;
                            this._connectSensor();
                            return GLib.SOURCE_REMOVE;
                        });
                    return;
                }

                this._sensor = proxy;
                this._sensorChecked = true;
                this._sensorPropertiesId = proxy.connect('g-properties-changed',
                    () => this._onSensorPropertiesChanged());
                this._sensorOwnerId = proxy.connect('notify::g-name-owner',
                    () => this._onSensorOwnerChanged());
                this._onStateChanged();
                this._updateLightSource();
                if (this._sensorDesired())
                    this._claimSensor();
            }, cancellable);
    }

    _onSensorOwnerChanged() {
        const hadSensor = this._sensorClaimed || this._fallbackMode === null;
        if (hadSensor)
            this._resetSensorState();
        this._sensorGeneration++;
        this._claimPending = false;
        this._sensorClaimed = false;
        this._updateLightSource();
        if (this._sensor?.get_name_owner() && this._sensorDesired())
            this._claimSensor();
        this._onStateChanged();
    }

    _onSensorPropertiesChanged() {
        this._updateLightSource();
        if (this._sensorDesired() && !this._sensorClaimed && !this._claimPending)
            this._claimSensor();
        if (this._sensorClaimed)
            this._readLux();
        this._onStateChanged();
    }

    _claimSensor() {
        if (!this._sensorDesired() || !this._sensor?.HasAmbientLight ||
            !this._sensor.get_name_owner() || this._sensorClaimed ||
            this._claimPending || this._claimRetryId)
            return;
        this._claimPending = true;
        const proxy = this._sensor;
        const generation = this._sensorGeneration;
        proxy.ClaimLightRemote((_result, error) => {
            if (generation !== this._sensorGeneration)
                return;
            this._claimPending = false;
            if (error) {
                if (!this._destroyed)
                    console.error(`Lux Capacitor: could not claim light sensor: ${error}`);
                if (!this._destroyed && this._sensorDesired() && !this._claimRetryId) {
                    this._claimRetryId = GLib.timeout_add_seconds(
                        GLib.PRIORITY_DEFAULT, 15, () => {
                            this._claimRetryId = 0;
                            this._claimSensor();
                            return GLib.SOURCE_REMOVE;
                        });
                }
                this._onStateChanged();
                return;
            }
            if (this._destroyed || !this._sensorDesired()) {
                // A ClaimLight response can arrive after the toggle or the
                // extension has been turned off. Release that exact claim.
                proxy.ReleaseLightRemote(() => {});
                return;
            }
            this._sensorClaimed = true;
            this._sensorClaimedAt = GLib.get_monotonic_time();
            this._readLux();
            this._onStateChanged();
        });
    }

    _releaseSensor() {
        if (!this._sensorClaimed)
            return;
        this._resetSensorState();
        this._sensorClaimed = false;
        if (!this._sensor)
            return;
        this._sensor.ReleaseLightRemote((_result, error) => {
            if (error && !this._destroyed)
                console.error(`Lux Capacitor: could not release light sensor: ${error}`);
        });
        this._onStateChanged();
    }

    _resetSensorState() {
        this._sensorSettleId = removeSource(this._sensorSettleId);
        this._resetLuxFilter();
        this._stopTimer();
        this._lux = null;
        this._luxSource = null;
    }

    _readLux() {
        if (!this._sensorClaimed || !this._sensorDesired())
            return;
        const unit = this._sensor.LightLevelUnit;
        const lux = normalizeLightReading(this._sensor.LightLevel, unit);
        if (lux === null)
            return;

        // The restarted sensor service reports 0 until its first real sample.
        const now = GLib.get_monotonic_time();
        const remainingUs = this._sensorClaimedAt + SENSOR_SETTLE_US - now;
        if (lux === 0 && remainingUs > 0) {
            if (!this._sensorSettleId) {
                this._sensorSettleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                    Math.ceil(remainingUs / 1000), () => {
                        this._sensorSettleId = 0;
                        this._readLux();
                        return GLib.SOURCE_REMOVE;
                    });
            }
            return;
        }
        this._sensorSettleId = removeSource(this._sensorSettleId);
        this._applyReading(lux, unit, now, 'sensor');
    }

    _applyReading(lux, unit, now, source = 'sensor') {
        const anchorsChangedUnit = this._anchorUnit && this._anchorUnit !== unit;
        if (anchorsChangedUnit)
            this._clearAnchors();
        if (anchorsChangedUnit || unit !== this._unit) {
            this._resetLuxFilter();
            this._stopTimer();
        }
        this._unit = unit;
        this._lux = lux;
        this._luxSource = source;
        this._publishReading({source, lux, timestamp: Date.now()});
        if (this._autoEnabled)
            this._screenReading(lux, now);
        this._keyboard?.onSensorLevel(lux);
        this._onStateChanged();
    }

    _screenReading(lux, now) {
        this._luxFilter.record(lux, now);
        if (this._targetLux === null) {
            this._retarget(lux);
            return;
        }
        // Light going the other way stops a running fade where it is; the waits decide what comes next.
        const isCameraDriven = this._luxSource === 'camera' || this._luxSource === 'hybrid';
        const deadbandScale = isCameraDriven ? CAMERA_DEADBAND_SCALE : 1;
        if (this._timerId && this._level !== null && this._target !== null) {
            const fading = Math.sign(this._target - this._level);
            const light = this._luxFilter.latestDirection(this._targetLux, this._sensitivity, deadbandScale);
            if (light && fading && light !== fading) {
                this._target = this._level;
                this._stopTimer();
            }
        }
        this._evaluateLux(now);
    }

    _evaluateLux(now) {
        const isCameraDriven = this._luxSource === 'camera' || this._luxSource === 'hybrid';
        const deadbandScale = isCameraDriven ? CAMERA_DEADBAND_SCALE : 1;
        const {retarget, pending} = this._luxFilter.evaluate(
            this._targetLux, this._sensitivity, now, deadbandScale);
        if (retarget !== null)
            this._retarget(retarget);
        if (!pending) {
            this._luxTimerId = removeSource(this._luxTimerId);
        } else if (!this._luxTimerId) {
            this._luxTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LUX_CHECK_MS, () => {
                this._evaluateLux(GLib.get_monotonic_time());
                return !!this._luxTimerId;
            });
        }
    }

    _retarget(lux) {
        this._targetLux = lux;
        this._setTarget(preferredBrightness(lux, this._anchors, this._limits) *
            this._batteryFactor());
    }

    _setTarget(target) {
        if (!this._autoEnabled || !Number.isFinite(target))
            return;
        if (target !== this._target)
            this._fadeRate = null;
        this._target = target;
        if (this._timerId)
            return;
        const shown = this._backend.value;
        if (shown === null || !needsWrite(shown, target, this._backend.stepSize))
            return;

        this._level = null;
        const now = GLib.get_monotonic_time();
        this._lastTick = Math.max(now, this._holdUntil);
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TICK_MS, () => this._tick());
        if (now < this._holdUntil)
            GLib.MainContext.default().find_source_by_id(this._timerId)
                .set_ready_time(this._holdUntil + TICK_MS * 1000);
    }

    _tick() {
        const shown = this._backend.value;
        if (!this._autoEnabled || shown === null || this._target === null) {
            this._timerId = 0;
            this._velocity = 0;
            return GLib.SOURCE_REMOVE;
        }
        const now = GLib.get_monotonic_time();
        const dt = Math.min((now - this._lastTick) / 1_000_000, 1);
        this._lastTick = now;
        if (now < this._holdUntil)
            return GLib.SOURCE_CONTINUE;

        // PowerDevil acknowledges discrete writes asynchronously and signals user changes separately.
        const step = this._backend.stepSize;
        if (this._level === null || (!step && Math.abs(this._level - shown) >= BRIGHTNESS_EPSILON)) {
            this._level = shown;
            this._velocity = 0;
            this._fadeRate = null;
        }
        const isCameraDriven = this._luxSource === 'camera' || this._luxSource === 'hybrid';
        const fadeScale = isCameraDriven ? CAMERA_FADE_SCALE : 1;
        this._fadeRate ??= screenFadeRate(this._level, this._target, this._speed, fadeScale);
        const next = advanceScreenBrightness(this._level, this._target, this._velocity, this._fadeRate, dt);
        const done = this._backend.instant || Math.abs(next.level - this._target) <= BRIGHTNESS_EPSILON;
        this._level = done ? this._target : next.level;
        this._velocity = done ? 0 : next.velocity;
        if (needsWrite(shown, this._level, step))
            this._backend.setSilently(this._level);
        if (done) {
            this._timerId = 0;
            return GLib.SOURCE_REMOVE;
        }
        return GLib.SOURCE_CONTINUE;
    }

    _stopTimer() {
        this._timerId = removeSource(this._timerId);
        this._velocity = 0;
        this._fadeRate = null;
        this._level = null;
    }
}
