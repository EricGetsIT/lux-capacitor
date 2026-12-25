// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {removeSource} from './keyboardController.js';
import {settledWrite} from './screenController.js';

const BRIGHTNESS_FEATURE = '10';
const COMMAND_TIMEOUT_S = 20;
const POLL_S = 10;
const RETRY_S = 60;
const RETRY_MAX_S = 300;
// Monitors may round a written level; a smaller difference is not a manual change.
const MANUAL_CHANGE = 0.02;

/** I2C bus numbers of the usable monitors in `ddcutil detect --brief` output. */
export function parseDetectedBuses(text) {
    return text.split(/\n\s*\n/)
        .filter(block => /^Display \d+/m.test(block))
        .map(block => block.match(/\/dev\/i2c-(\d+)/)?.[1])
        .filter(bus => bus !== undefined);
}

/** Current and maximum level in `ddcutil getvcp 10 --brief` output, or null. */
export function parseBrightness(text) {
    const match = text.match(/^VCP 10 C (\d+) (\d+)/m);
    const [raw, max] = match ? [Number(match[1]), Number(match[2])] : [0, 0];
    return max > 0 && raw <= max ? {raw, max} : null;
}

function runDdcutil(args, cancellable, done) {
    try {
        const process = Gio.Subprocess.new(
            ['timeout', String(COMMAND_TIMEOUT_S), 'ddcutil', ...args],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        process.communicate_utf8_async(null, cancellable, (source, result) => {
            let output = null;
            try {
                const [, stdout] = source.communicate_utf8_finish(result);
                output = source.get_successful() ? stdout : null;
            } catch {
                // Cancelled while stopping, or the output was unreadable.
            }
            done(output);
        });
        return process;
    } catch {
        done(null);
        return null;
    }
}

// External monitors over DDC/CI. Every monitor follows the same level. Commands
// run one at a time: the bus is slow and does not tolerate overlapping requests.
// shortcut: a monitor that is plugged in later or rejected a write is used again only after
// a restart or once no monitor answers,
// listen for DRM hotplug events if that is reported.
export class DdcScreenBackend {
    constructor({run = runDdcutil, settleMs = undefined} = {}) {
        this._run = run;
        this._write = settledWrite(() => this._writeLevel(), settleMs);
        this._displays = [];
        this._level = null;
        this._timerId = 0;
    }

    get value() {
        return this._level;
    }

    get instant() {
        return true;
    }

    get stepSize() {
        return this._displays.length ? 1 / this._displays[0].max : 0;
    }

    start(screen) {
        this._screen = screen;
        this._cancellable = new Gio.Cancellable();
        this._busy = false;
        this._writeAgain = false;
        this._failures = 0;
        this._detect();
    }

    // Run commands in order; onDone gets their outputs, with null for each that failed.
    _runAll(commands, onDone) {
        const cancellable = this._cancellable;
        const outputs = [];
        this._busy = true;
        const next = () => {
            if (outputs.length === commands.length) {
                this._busy = false;
                onDone(outputs);
                return;
            }
            this._process = this._run(commands[outputs.length], cancellable, output => {
                if (cancellable.is_cancelled())
                    return;
                outputs.push(output);
                next();
            });
        };
        next();
    }

    _schedule(seconds, callback) {
        removeSource(this._timerId);
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._timerId = 0;
            callback();
            return GLib.SOURCE_REMOVE;
        });
    }

    _detect() {
        this._runAll([['detect', '--brief']], ([detected]) => {
            const buses = parseDetectedBuses(detected ?? '');
            this._runAll(buses.map(bus => this._readCommand(bus)), outputs => {
                this._onDetected(buses
                    .map((bus, index) => ({bus, ...parseBrightness(outputs[index] ?? '')}))
                    .filter(({max}) => max));
            });
        });
    }

    _onDetected(displays) {
        if (!displays.length) {
            this._onFailure();
            return;
        }
        this._failures = 0;
        this._displays = displays;
        this._level = displays[0].raw / displays[0].max;
        this._schedule(POLL_S, () => this._poll());
        this._screen.retarget();
        if (displays.some(({raw, max}) => Math.abs(raw / max - this._level) > MANUAL_CHANGE))
            this._alignMonitors();
    }

    // Auto writes nothing while the first monitor is already at the target.
    _alignMonitors() {
        if (this._screen.autoEnabled && this._displays.length > 1)
            this._write();
    }

    _onFailure() {
        if (this._failures === 0) {
            console.warn('Lux Capacitor: no monitor accepted brightness control through ddcutil. ' +
                'Enable DDC/CI in the monitor menu and check that `ddcutil getvcp 10` works without sudo.');
        }
        this._write.cancel();
        this._writeAgain = false;
        this._displays = [];
        this._level = null;
        // The monitor may only be asleep. Detection is slow, so back off.
        this._schedule(Math.min(RETRY_MAX_S, RETRY_S * 2 ** this._failures++), () => this._detect());
    }

    _readCommand(bus) {
        return ['getvcp', BRIGHTNESS_FEATURE, '--brief', '--bus', bus];
    }

    // DDC/CI does not announce changes made with the monitor's own buttons.
    _poll({learn = true} = {}) {
        this._schedule(POLL_S, () => this._poll());
        if (this._busy || this._write.pending)
            return;
        this._runAll([this._readCommand(this._displays[0].bus)], ([output]) => {
            const reading = parseBrightness(output ?? '');
            if (!reading) {
                this._onFailure();
                return;
            }
            const {raw, max} = reading;
            const expected = Math.round(this._level * max);
            // A newer Auto level makes this reading outdated.
            if (this._writeAgain) {
                this._writeLevel();
            } else if (!this._write.pending && Math.abs(raw - expected) > MANUAL_CHANGE * max) {
                this._level = raw / max;
                if (learn) {
                    this._screen.onUserChange();
                    this._alignMonitors();
                } else {
                    this._screen.retarget();
                }
            }
        });
    }

    setSilently(value) {
        if (this._level === null)
            return;
        this._level = Math.max(0, Math.min(1, value));
        this._write();
    }

    _writeLevel() {
        if (this._busy) {
            this._writeAgain = true;
            return;
        }
        this._writeAgain = false;
        if (!this._screen.autoEnabled) {
            // Auto was switched off meanwhile: keep the monitor's level instead.
            this._poll({learn: false});
            return;
        }
        const displays = this._displays;
        this._runAll(displays.map(({bus, max}) =>
            ['setvcp', BRIGHTNESS_FEATURE, String(Math.round(this._level * max)), '--bus', bus]),
        outputs => {
            this._displays = displays.filter((_display, index) => outputs[index] !== null);
            if (!this._displays.length)
                this._onFailure();
            else if (this._writeAgain)
                this._writeLevel();
        });
    }

    stop() {
        this._write.cancel();
        this._timerId = removeSource(this._timerId);
        this._cancellable?.cancel();
        if (this._busy)
            this._process?.send_signal(15); // SIGTERM; timeout passes it on to ddcutil
        this._displays = [];
        this._level = null;
        this._screen = null;
    }
}
