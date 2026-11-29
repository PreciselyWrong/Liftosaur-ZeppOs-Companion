import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MEMORY_LEVELS,
  MEMORY_THRESHOLDS,
  MEMORY_HYSTERESIS_BYTES,
  MEMORY_SAMPLE_INTERVAL_MS,
  createMemoryGovernor,
  evaluateMemoryLevel,
} from '../shared/memory-governor.js';

const KB = 1024;
const TOTAL = 3 * 1024 * KB;

function reading(freeKb) {
  return { systemTotal: TOTAL, systemUsed: TOTAL - freeKb * KB };
}

test('memory governor assigns levels at the documented free-memory thresholds', () => {
  assert.equal(MEMORY_THRESHOLDS.AMBER_BYTES, 384 * KB);
  assert.equal(MEMORY_THRESHOLDS.RED_BYTES, 256 * KB);
  assert.equal(MEMORY_THRESHOLDS.CRITICAL_BYTES, 160 * KB);
  assert.equal(MEMORY_HYSTERESIS_BYTES, 32 * KB);
  assert.equal(MEMORY_SAMPLE_INTERVAL_MS, 15_000);

  assert.equal(evaluateMemoryLevel(reading(512)), MEMORY_LEVELS.GREEN);
  assert.equal(evaluateMemoryLevel(reading(384)), MEMORY_LEVELS.GREEN);
  assert.equal(evaluateMemoryLevel(reading(383)), MEMORY_LEVELS.AMBER);
  assert.equal(evaluateMemoryLevel(reading(256)), MEMORY_LEVELS.AMBER);
  assert.equal(evaluateMemoryLevel(reading(255)), MEMORY_LEVELS.RED);
  assert.equal(evaluateMemoryLevel(reading(160)), MEMORY_LEVELS.RED);
  assert.equal(evaluateMemoryLevel(reading(159)), MEMORY_LEVELS.CRITICAL);
  assert.equal(evaluateMemoryLevel(reading(0)), MEMORY_LEVELS.CRITICAL);
});

test('memory governor applies 32 KB hysteresis when recovering between levels', () => {
  let freeKb = 500;
  let now = 0;
  const transitions = [];
  const gov = createMemoryGovernor({
    readMemory: () => reading(freeKb),
    now: () => now,
    onLevelChange: (next, prev) => transitions.push([prev, next]),
  });

  // Start Green -> drop to Amber at 380 KB
  assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.GREEN);
  freeKb = 380;
  assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.AMBER);

  // Recovering to 415 KB (< 384 + 32 = 416 KB) stays Amber
  freeKb = 415;
  assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.AMBER);

  // At 416 KB recovers to Green
  freeKb = 416;
  assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.GREEN);

  // Drop directly from Green to Critical at 150 KB
  freeKb = 150;
  assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.CRITICAL);

  // 191 KB (< 160 + 32 = 192 KB) stays Critical
  freeKb = 191;
  assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.CRITICAL);

  // 192 KB recovers to Red
  freeKb = 192;
  assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.RED);

  // 287 KB (< 256 + 32 = 288 KB) stays Red
  freeKb = 287;
  assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.RED);

  // 288 KB recovers to Amber
  freeKb = 288;
  assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.AMBER);

  // Degrading from Amber to Red happens immediately below 256 KB
  freeKb = 255;
  assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.RED);

  // Jumping directly from Red to Green at 416 KB
  freeKb = 416;
  assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.GREEN);

  assert.deepEqual(transitions, [
    [MEMORY_LEVELS.GREEN, MEMORY_LEVELS.AMBER],
    [MEMORY_LEVELS.AMBER, MEMORY_LEVELS.GREEN],
    [MEMORY_LEVELS.GREEN, MEMORY_LEVELS.CRITICAL],
    [MEMORY_LEVELS.CRITICAL, MEMORY_LEVELS.RED],
    [MEMORY_LEVELS.RED, MEMORY_LEVELS.AMBER],
    [MEMORY_LEVELS.AMBER, MEMORY_LEVELS.RED],
    [MEMORY_LEVELS.RED, MEMORY_LEVELS.GREEN],
  ]);
});

test('memory governor samples at most every 15 seconds unless forced', () => {
  let freeKb = 500;
  let now = 1000;
  let reads = 0;
  const gov = createMemoryGovernor({
    readMemory: () => {
      reads += 1;
      return reading(freeKb);
    },
    now: () => now,
  });

  // First sample reads
  assert.equal(gov.sample(), MEMORY_LEVELS.GREEN);
  assert.equal(reads, 1);

  // Within 15 s does not call readMemory even if underlying memory dropped
  freeKb = 100;
  now = 15_999;
  assert.equal(gov.sample(), MEMORY_LEVELS.GREEN);
  assert.equal(reads, 1);

  // At 15 s boundary reads again
  now = 16_000;
  assert.equal(gov.sample(), MEMORY_LEVELS.CRITICAL);
  assert.equal(reads, 2);

  // Forced sample (e.g. before image request) reads immediately and resets the 15 s window
  freeKb = 500;
  now = 20_000;
  assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.GREEN);
  assert.equal(reads, 3);

  now = 34_999;
  assert.equal(gov.sample(), MEMORY_LEVELS.GREEN);
  assert.equal(reads, 3);

  now = 35_000;
  assert.equal(gov.sample(), MEMORY_LEVELS.GREEN);
  assert.equal(reads, 4);
});

test('memory governor defaults to Green when memory cannot be read', () => {
  let mem = reading(100);
  const gov = createMemoryGovernor({
    readMemory: () => {
      if (mem === 'throw') throw new Error('unavailable');
      return mem;
    },
    now: () => 0,
  });

  assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.CRITICAL);

  for (const unreadable of [null, undefined, {}, { systemTotal: 0, systemUsed: 0 }, { systemTotal: NaN, systemUsed: 10 }, 'throw']) {
    mem = reading(100);
    gov.sample({ force: true });
    assert.equal(gov.level(), MEMORY_LEVELS.CRITICAL);

    mem = unreadable;
    assert.equal(gov.sample({ force: true }), MEMORY_LEVELS.GREEN);
    assert.equal(gov.level(), MEMORY_LEVELS.GREEN);
  }
});

test('memory governor exposes per-level degradation predicates without gating taps', () => {
  let freeKb = 500;
  const gov = createMemoryGovernor({ readMemory: () => reading(freeKb), now: () => 0 });

  // GREEN
  gov.sample({ force: true });
  assert.equal(gov.allowsImagePreload(), true);
  assert.equal(gov.allowsHaloAnimation(), true);
  assert.equal(gov.pollIntervalMultiplier(), 1);
  assert.equal(gov.allowsImageRequests(), true);
  assert.equal(gov.allowsImageDecode(), true);
  assert.equal(gov.allowsDecorativeHalos(), true);
  assert.equal(gov.allowsDiagnosticsLineWrites(), true);
  assert.equal(gov.allowsWholePlanRewrite(), true);
  assert.equal(gov.allowsPolling(), true);
  assert.equal(gov.shouldDropCachedDetails(), false);
  assert.equal(gov.showsLowMemoryChip(), false);

  // AMBER
  freeKb = 300;
  gov.sample({ force: true });
  assert.equal(gov.level(), MEMORY_LEVELS.AMBER);
  assert.equal(gov.allowsImagePreload(), false);
  assert.equal(gov.allowsHaloAnimation(), false);
  assert.equal(gov.pollIntervalMultiplier(), 2);
  assert.equal(gov.allowsImageRequests(), true);
  assert.equal(gov.allowsImageDecode(), true);
  assert.equal(gov.allowsDecorativeHalos(), true);
  assert.equal(gov.allowsDiagnosticsLineWrites(), true);
  assert.equal(gov.allowsWholePlanRewrite(), true);
  assert.equal(gov.allowsPolling(), true);
  assert.equal(gov.shouldDropCachedDetails(), false);
  assert.equal(gov.showsLowMemoryChip(), false);

  // RED
  freeKb = 200;
  gov.sample({ force: true });
  assert.equal(gov.level(), MEMORY_LEVELS.RED);
  assert.equal(gov.allowsImagePreload(), false);
  assert.equal(gov.allowsHaloAnimation(), false);
  assert.equal(gov.pollIntervalMultiplier(), 2);
  assert.equal(gov.allowsImageRequests(), false);
  assert.equal(gov.allowsImageDecode(), false);
  assert.equal(gov.allowsDecorativeHalos(), false);
  assert.equal(gov.allowsDiagnosticsLineWrites(), true);
  assert.equal(gov.allowsWholePlanRewrite(), false);
  assert.equal(gov.allowsPolling(), true);
  assert.equal(gov.shouldDropCachedDetails(), false);
  assert.equal(gov.showsLowMemoryChip(), false);

  // CRITICAL
  freeKb = 100;
  gov.sample({ force: true });
  assert.equal(gov.level(), MEMORY_LEVELS.CRITICAL);
  assert.equal(gov.allowsImagePreload(), false);
  assert.equal(gov.allowsHaloAnimation(), false);
  assert.equal(gov.allowsImageRequests(), false);
  assert.equal(gov.allowsImageDecode(), false);
  assert.equal(gov.allowsDecorativeHalos(), false);
  assert.equal(gov.allowsDiagnosticsLineWrites(), false);
  assert.equal(gov.allowsWholePlanRewrite(), false);
  assert.equal(gov.allowsPolling(), false);
  assert.equal(gov.shouldDropCachedDetails(), true);
  assert.equal(gov.showsLowMemoryChip(), true);
});

function governorAt(freeKb, mode) {
  let now = 0;
  const gov = createMemoryGovernor({ readMemory: () => reading(freeKb), now: () => (now += MEMORY_SAMPLE_INTERVAL_MS) });
  gov.setMode(mode);
  gov.sample({ force: true });
  return gov;
}

test('light mode never protects less than auto: at a measured Critical it keeps every Critical protection', () => {
  const auto = governorAt(100, 'auto');
  const light = governorAt(100, 'light');
  for (const name of ['level', 'allowsPolling', 'shouldDropCachedDetails', 'showsLowMemoryChip', 'allowsDiagnosticsLineWrites', 'allowsWholePlanRewrite', 'allowsImageDecode']) {
    assert.equal(light[name](), auto[name](), name);
  }
  assert.equal(light.level(), MEMORY_LEVELS.CRITICAL);
});

test('light mode is at least Red when memory is plentiful, and the more severe level otherwise', () => {
  assert.equal(governorAt(500, 'light').level(), MEMORY_LEVELS.RED);
  assert.equal(governorAt(300, 'light').level(), MEMORY_LEVELS.RED);
  assert.equal(governorAt(200, 'light').level(), MEMORY_LEVELS.RED);
  assert.equal(governorAt(100, 'light').level(), MEMORY_LEVELS.CRITICAL);
});

test('full mode pins the display level to Green but session saving follows the measured level', () => {
  const full = governorAt(100, 'full');
  assert.equal(full.level(), MEMORY_LEVELS.GREEN, 'images, halos and polling stay on as asked');
  assert.equal(full.allowsWholePlanRewrite(), false, 'the session store is told memory is low');
  assert.equal(full.allowsDiagnosticsLineWrites(), false, 'no optional flash append at the worst moment');
  const roomy = governorAt(500, 'full');
  assert.equal(roomy.allowsWholePlanRewrite(), true);
  assert.equal(roomy.allowsDiagnosticsLineWrites(), true);
});

test('light mode escalates from Red to Critical when the measured level degrades, and auto adds nothing more', () => {
  const changes = [];
  const gov = createMemoryGovernor({ readMemory: () => reading(100), now: () => 0, onLevelChange: (next, previous) => changes.push([previous, next]) });
  gov.setMode('light');
  gov.sample({ force: true });
  gov.setMode('auto');
  assert.deepEqual(changes, [[MEMORY_LEVELS.GREEN, MEMORY_LEVELS.RED], [MEMORY_LEVELS.RED, MEMORY_LEVELS.CRITICAL]]);
});
