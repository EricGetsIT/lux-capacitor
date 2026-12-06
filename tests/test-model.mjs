// SPDX-License-Identifier: GPL-3.0-or-later
import {curve, preferredBrightness, upsertPreference, advanceBrightness, MAX_PREFERENCES,
    AmbientLightFilter, BRIGHTNESS_EPSILON, brightnessToLightness, lightnessToBrightness,
    screenFadeRate, advanceScreenBrightness, BRIGHTEN_DELAY_US, DIM_DELAY_US,
    normalizeLightReading, normalizePreferences, parseAnchors, removePreference,
    significantLuxChange, limitedCurve} from '../lux-capacitor@extensions/brightnessModel.js';
function assert(ok, message) { if (!ok) throw new Error(message); }
assert(curve(0) === 0.08 && curve(1600) === 1, 'Default curve endpoints changed');
let previous = 0;
for (let lux = 0; lux <= 2000; lux++) {
    const value = curve(lux);
    assert(value >= previous && value <= 1, 'Default curve is not monotone');
    previous = value;
}
const anchors = upsertPreference([], 40, 0.7);
assert(Math.abs(preferredBrightness(40, anchors) - 0.7) < 1e-9, 'Manual preference is not exact');
assert(advanceBrightness(0.2, 0.8, 0) === 0.2, 'Zero elapsed time changed brightness');
assert(advanceBrightness(0.2, 0.8, 1) > 0.2 && advanceBrightness(0.2, 0.8, 1) < 0.8, 'Brightness ramp overshot');
let preferences = [];
for (let i = 0; i < 50; i++) preferences = upsertPreference(preferences, 2 ** i, 0.5);
assert(preferences.length <= MAX_PREFERENCES, 'Preferences grew without bound');
for (const lux of [-1, NaN, Infinity]) {
    let rejected = false;
    try { curve(lux); } catch { rejected = true; }
    assert(rejected, 'Invalid light reading was accepted');
}
assert(normalizeLightReading(0, 'lux') === 0 && normalizeLightReading(12.5, 'lux') === 12.5 &&
    normalizeLightReading(2.5, 'vendor') === 40, 'Incorrect sensor unit conversion');
for (const [level, unit] of [[-1, 'lux'], [NaN, 'lux'], [Infinity, 'vendor'], [8, 'unknown'],
    [2, undefined], [null, 'lux'], ['2', 'vendor'], [Number.MAX_VALUE, 'vendor']])
    assert(normalizeLightReading(level, unit) === null, 'Invalid sensor reading was accepted');
const stored = parseAnchors('[{"lux":500,"brightness":0.8},{"lux":10,"brightness":0.2},{"lux":150,"brightness":0.3}]');
const remaining = removePreference(stored, 150);
assert(JSON.stringify(remaining) === JSON.stringify([stored[0], stored[1]]) && stored.length === 3,
    'Removing a point changed another point or its recency');
assert(JSON.stringify(parseAnchors(JSON.stringify(remaining))) === JSON.stringify(remaining) &&
    remaining.every(a => preferredBrightness(a.lux, remaining) === a.brightness),
    'Remaining points did not survive reloading');
print('PASS: sensor reading normalization and individual learned point removal');

function largestDip(anchors) {
    let highest = 0;
    let dip = 0;
    for (let lux = 0; lux <= 2000; lux += lux < 50 ? 0.25 : 2) {
        const value = preferredBrightness(lux, anchors);
        dip = Math.max(dip, highest - value);
        highest = Math.max(highest, value);
    }
    return dip;
}
for (const [lux, brightness] of [[40, 0.9], [40, 0.1], [500, 0.3], [5, 0.6]]) {
    const single = upsertPreference([], lux, brightness);
    assert(largestDip(single) < 1e-9, `Brightness fell in brighter light around ${lux} lux`);
    assert(Math.abs(preferredBrightness(lux, single) - brightness) < 1e-9, 'Single preference is not exact');
}
const conflicting = upsertPreference(upsertPreference([], 40, 0.9), 150, 0.3);
assert(conflicting.length === 1 && largestDip(conflicting) < 1e-9, 'Contradicting nearby preference was kept');
assert(Math.abs(preferredBrightness(150, conflicting) - 0.3) < 1e-9, 'Newest preference did not win');
const consistent = upsertPreference(upsertPreference([], 40, 0.5), 500, 0.95);
assert(consistent.length === 2 && largestDip(consistent) < 1e-9, 'Consistent preferences were dropped');
const distant = upsertPreference(upsertPreference([], 2, 0.9), 1600, 0.2);
assert(distant.length === 2, 'Distant preference was erased');
let seed = 7;
const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
for (let run = 0; run < 100; run++) {
    let sequence = [];
    for (let i = 0; i < 10; i++)
        sequence = upsertPreference(sequence, Math.expm1(random() * 8), random());
    for (const anchor of sequence)
        assert(Math.abs(preferredBrightness(anchor.lux, sequence) - anchor.brightness) < 1e-9, 'Random preference is not exact');
    const sorted = [...sequence].sort((a, b) => a.lux - b.lux);
    if (sorted.every((anchor, i) => i === 0 || sorted[i - 1].brightness <= anchor.brightness))
        assert(largestDip(sequence) < 1e-9, 'Consistent random preferences produced a dip');
}
const normalized = normalizePreferences([{lux: 40, brightness: 0.9}, {lux: 150, brightness: 0.3}]);
assert(normalized.length === 1 && normalized[0].lux === 150, 'Stored contradictions were not resolved');
assert(significantLuxChange(null, 100) && significantLuxChange(100, 130), 'Real light change was ignored');
assert(!significantLuxChange(100, 105) && !significantLuxChange(0, 0.1), 'Sensor noise changed the target');
print('PASS: brightness curve, preferences, smoothing, bounds, and invalid readings');
print('PASS: monotone preferences, newest choice wins, stored cleanup, and lux dead zone');
for (const lux of [0, 5, 40, 500, 2000])
    assert(limitedCurve(lux) === curve(lux), 'Default limits changed the curve');
const limits = {min: 0.2, max: 0.7};
assert(limitedCurve(0, limits) === 0.2 && limitedCurve(2000, limits) === 0.7, 'Auto limits were ignored');
const outside = upsertPreference([], 40, 0.05);
assert(Math.abs(preferredBrightness(40, outside, limits) - 0.05) < 1e-9, 'Limits overrode a manual preference');
assert(preferredBrightness(2000, [], limits) === 0.7, 'Auto exceeded the maximum');
const step = speed => advanceBrightness(0.2, 0.8, 0.5, speed);
assert(step('subtle') < step('normal') && step('normal') < step('fast'), 'Transition speeds are not ordered');
assert(step(undefined) === step('normal'), 'Default speed changed');
assert(significantLuxChange(100, 110, 'high') && !significantLuxChange(100, 110, 'normal'), 'High sensitivity ignored a change');
assert(!significantLuxChange(100, 125, 'low') && significantLuxChange(100, 125, 'normal'), 'Low sensitivity reacted to a small change');
print('PASS: Auto limits, transition speeds, and light sensitivity');

const second = 1_000_000;
const near = (a, b) => Math.abs(a - b) < 1e-9;
{
    const filter = new AmbientLightFilter();
    filter.record(1, 0);
    filter.record(15, second);
    filter.record(255, 2.5 * second);
    assert(near(filter.fastLux(3 * second), 63), 'Fast mean lost the reading held at the window start');
    filter.record(255, 3 * second);
    assert(filter.samples.length === 3, 'Duplicate reports added weight');
    assert(filter.fastLux(13 * second) === 255 && filter.samples.length === 1,
        'Silent sensor did not retain just the reading still in effect');
}
// Brightening reacts quickly via fast + latest agreement (not blocked by 10 s slow window);
// dimming requires slow agreement plus the longer DIM_DELAY_US wait.
{
    const filter = new AmbientLightFilter();
    filter.record(0, -10 * second);
    filter.record(9999, 0);
    const evaluate = seconds => filter.evaluate(0, 'normal', seconds * second);
    assert(evaluate(0).pending, 'Held rise did not request evaluation');
    assert(evaluate(0.05).retarget === null, 'Started brightening before fast threshold + wait');
    assert(evaluate(0.05 + BRIGHTEN_DELAY_US / second - 0.001).retarget === null, 'Brightened before wait');
    const result = evaluate(0.05 + BRIGHTEN_DELAY_US / second);
    assert(result.retarget !== null && result.retarget > 0, 'Steady brighten did not fire promptly');
}
{
    const filter = new AmbientLightFilter();
    filter.record(9999, -10 * second);
    filter.record(0, 0);
    const evaluate = seconds => filter.evaluate(9999, 'normal', seconds * second);
    assert(evaluate(0).pending, 'Held dim did not request evaluation');
    assert(evaluate(0.1).retarget === null, 'Slow mean was still within its dead band');
    assert(evaluate(0.25).retarget === null, 'Started a fade at the threshold crossing');
    assert(evaluate(0.25 + DIM_DELAY_US / second - 0.001).retarget === null, 'Dimmed before the full wait');
    const result = evaluate(0.25 + DIM_DELAY_US / second);
    assert(result.retarget === 0 && !result.pending, 'Steady dim did not finish on time');
}
{
    const filter = new AmbientLightFilter();
    filter.record(200, -10 * second);
    filter.record(0, 0);
    for (let t = 0; t <= 12; t += 0.25) {
        if (t === 1)
            filter.record(200, t * second);
        assert(filter.evaluate(200, 'normal', t * second).retarget === null, 'A one-second shadow dimmed');
    }
}
{
    const filter = new AmbientLightFilter();
    const ratio = 1.15 ** 1.25;
    const rise = 101 * ratio - 1;
    filter.record(100, -10 * second);
    filter.record(101 / ratio - 1, 0);
    const dip = filter.evaluate(100, 'normal', 10 * second);
    assert(!dip.pending && dip.retarget === null, 'Small dip started dimming');
    filter.record(rise, 10 * second);
    assert(filter.evaluate(100, 'normal', 20 * second).retarget === null, 'Skipped brightening wait');
    assert(filter.evaluate(100, 'normal', 22 * second).retarget === rise, 'Same-sized rise was ignored');
}
{
    const filter = new AmbientLightFilter();
    filter.record(0, 0);
    filter.record(99, second);
    const evaluate = t => filter.evaluate(20, 'normal', t * second);
    evaluate(4);
    filter.record(0, 4 * second);
    assert(evaluate(5).retarget === null, 'Interrupted change fired');
    filter.record(99, 5 * second);
    evaluate(6);
    assert(evaluate(6.2).retarget === null, 'Old wait survived an interruption');
    filter.record(9999, 6.2 * second);
    const result = evaluate(6.3);
    assert(near(result.retarget, Math.expm1((0.9 * Math.log(100) + 0.1 * Math.log(10000)))) && result.pending,
        'Retarget did not use the fast mean or lost a further pending rise');
}
{
    // Uncovering just before the dim wait ends must not dim with averages that remember the dark.
    const filter = new AmbientLightFilter();
    filter.record(200, -10 * second);
    filter.record(0, 0);
    for (let t = 0; t <= 8; t += 0.25) {
        if (t === 2.75)
            filter.record(200, t * second);
        assert(filter.evaluate(200, 'normal', t * second).retarget === null, 'Dimmed after the light came back');
    }
}
print('PASS: time-weighted log-lux windows, asymmetric dead bands and continuous waits');

for (const value of [0, 0.001, (6 / 29) ** 3, 0.018, 0.18, 0.5, 1])
    assert(near(lightnessToBrightness(brightnessToLightness(value)), value), 'L* round trip changed luminance');
assert(near(brightnessToLightness((6 / 29) ** 3), 8) && near(brightnessToLightness(1), 100),
    'CIE L* scale or low-light breakpoint changed');

for (const [from, to] of [[0.2, 0.8], [0.8, 0.2], [0, 1], [1, 0], [0.5, 0.51]]) {
    for (const speed of ['fast', 'normal', 'subtle']) {
        const rate = screenFadeRate(from, to, speed);
        let state = {level: from, velocity: 0};
        const oldStep = advanceBrightness(from, to, 0.1, speed) - from;
        let ticks = 0;
        while (Math.abs(state.level - to) > BRIGHTNESS_EPSILON && ticks < 2000) {
            const next = advanceScreenBrightness(state.level, to, state.velocity, rate, 0.033);
            assert(next.level >= Math.min(to, state.level) && next.level <= Math.max(to, state.level),
                'Fade reversed or overshot');
            if (ticks === 0)
                assert(Math.abs((next.level - from) / oldStep) < 0.1, 'First step kicked');
            state = next;
            ticks++;
        }
        let old = from;
        let oldTicks = 0;
        while (Math.abs(old - to) > BRIGHTNESS_EPSILON) {
            old = advanceBrightness(old, to, 0.1, speed);
            oldTicks++;
        }
        assert(Math.abs(ticks * 0.033 / (oldTicks * 0.1) - 1) <= 0.2,
            `Settle time changed for ${speed} ${from} -> ${to}`);
    }
}
{
    const moving = advanceScreenBrightness(0.2, 0.8, 0, screenFadeRate(0.2, 0.8, 'normal'), 0.5);
    const closer = moving.level + 0.005;
    const rate = screenFadeRate(moving.level, closer, 'normal');
    const next = advanceScreenBrightness(moving.level, closer, moving.velocity, rate, 0.033);
    assert(next.level > moving.level && next.level < closer && next.velocity > 0,
        'Moving fade overshot a nearer target');
}
print('PASS: perceptual fades start gently, approach monotonically, and preserve settling times');

