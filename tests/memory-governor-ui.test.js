import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { loadWatchPage } from './helpers/watch-page.js';
import { buildApiWorkout, createFakeCloud, createPhoneLink, flush } from './helpers/phone-harness.js';
import { createWorkoutService } from '../app-side/workout-service.js';
import { createDummyProgramService } from '../app-side/dummy-program-service.js';
import { createExerciseImageClient } from '../shared/exercise-image-client.js';

const START = 1_700_000_000_000;
const KB = 1024;
const TOTAL = 3 * 1024 * KB;

function makeMemoryApp(getFreeKb) {
  return {
    getPackageInfo: () => ({ appId: 12345 }),
    getPerformance: () => ({
      memory: {
        app: [{ appid: 12345, used: 800 * KB, peak: 900 * KB }],
        system: { total: TOTAL, used: TOTAL - getFreeKb() * KB },
      },
    }),
  };
}

async function settle(watch) {
  await flush();
  watch.clock.advance(0);
  await flush();
}

async function bootWorkout({ getFreeKb, imagesEnabled = true }) {
  const template = buildApiWorkout([[0, 2], [0, 2]]);
  template.entries.forEach((entry, index) => {
    entry.imageUrl = `https://www.liftosaur.com/externalimages/exercises/single/small/exercise-${index}.png`;
  });
  const cloud = createFakeCloud(template);
  await cloud.client.startRunningWorkout({ startTime: START - 60_000 });
  const catalogService = { ...createDummyProgramService(), mode: 'CLOUD' };
  const link = createPhoneLink(cloud, { workoutService: createWorkoutService({ client: cloud.client, catalogService }) });
  link.setAuto(true);
  const watch = await loadWatchPage('workout', {
    link,
    start: START,
    app: makeMemoryApp(getFreeKb),
  });
  await settle(watch);
  if (imagesEnabled) {
    vm.runInContext('accountSettings = { ...accountSettings, exerciseImages: true }; exerciseImages.setEnabled(true);', watch.context);
    await settle(watch);
  }
  return { ...watch, cloud, link };
}

test('exercise image client clears LOW_MEMORY refusals so images recover after memory returns', async () => {
  let headroom = false;
  const requests = [];
  const client = createExerciseImageClient({
    request: async (_, payload) => {
      requests.push(payload);
      return { payload: { status: 'queued' } };
    },
    removeFile() {},
    hasMemoryHeadroom: () => headroom,
  });
  client.setEnabled(true);
  const url = 'https://www.liftosaur.com/externalimages/exercises/single/small/squat.png';

  // Fail 3 times (beyond MAX_AUTO_RETRIES) due to LOW_MEMORY
  for (let i = 0; i < 3; i++) {
    client.load(url, { retry: i > 0 });
    await flush();
  }
  assert.equal(requests.length, 0);
  assert.equal(client.get(url).status, 'unavailable');

  // Recover memory and clear low-memory failures: plain load immediately sends a request
  headroom = true;
  client.clearLowMemoryFailures();
  client.load(url);
  await flush();
  assert.equal(requests.length, 1);
  client.dispose();
});

test('Workout under Red sends no image requests and creates no decorative halos; recovers automatically on Green', async () => {
  let freeKb = 200; // RED (< 256 KB)
  const watch = await bootWorkout({ getFreeKb: () => freeKb, imagesEnabled: true });

  // Complete a set to enter REST (Prepare screen requests image and renders rest bezel)
  watch.tapText('Done');
  await settle(watch);
  // Advance past UI quiet window (1000 ms) so any allowed image request would fire
  watch.clock.advance(2000);
  await settle(watch);

  const imageRequestsUnderRed = watch.events.filter((e) => e.type === 'GET_EXERCISE_IMAGE');
  assert.equal(imageRequestsUnderRed.length, 0, 'No image request may be sent under Red');

  const arcsUnderRed = watch.screen.widgets.filter((w) => w.type === 'ARC');
  assert.equal(arcsUnderRed.length, 1, 'Under Red only the main bezel ARC is created (no decorative halos)');

  // Now recover memory to Green (>= 384 + 32 = 416 KB) and advance 15 s for the governor sample
  freeKb = 450;
  watch.clock.advance(16_000);
  await settle(watch);
  // Allow UI quiet window after redraw
  watch.clock.advance(1500);
  await settle(watch);

  const imageRequestsAfterRecovery = watch.events.filter((e) => e.type === 'GET_EXERCISE_IMAGE');
  assert.ok(imageRequestsAfterRecovery.length >= 1, 'After recovering to Green an image request goes out automatically');

  const arcsAfterRecovery = watch.screen.widgets.filter((w) => w.type === 'ARC');
  assert.equal(arcsAfterRecovery.length, 5, 'After recovering to Green decorative halos return');
});

test('Workout under Critical suppresses polling, shows Low memory chip, and never gates set taps', async () => {
  let freeKb = 120; // CRITICAL (< 160 KB)
  const watch = await bootWorkout({ getFreeKb: () => freeKb, imagesEnabled: false });

  // Let governor sample on tick
  watch.clock.advance(1000);
  await settle(watch);

  assert.ok(
    watch.screen.texts().some((text) => text === 'Low memory'),
    'Low memory chip must be shown under Critical'
  );

  const pollsBefore = watch.events.filter((e) => e.type === 'GET_WORKOUT_CURRENT').length;
  // Advance well past passive poll interval (120 s and 240 s)
  watch.clock.advance(300_000);
  await settle(watch);
  const pollsAfter = watch.events.filter((e) => e.type === 'GET_WORKOUT_CURRENT').length;
  assert.equal(pollsAfter, pollsBefore, 'No polling under Critical');

  // Set tap must still work immediately and send SYNC_WORKOUT_SETS
  const syncsBefore = watch.events.filter((e) => e.type === 'SYNC_WORKOUT_SETS').length;
  watch.tapText('Done');
  await settle(watch);
  const syncsAfter = watch.events.filter((e) => e.type === 'SYNC_WORKOUT_SETS').length;
  assert.ok(syncsAfter > syncsBefore, 'Pending set writes are still sent on taps under Critical');
  assert.ok(watch.screen.texts().some((text) => text.includes('Start set')), 'Set tap transitions to rest immediately');
});

test('Workout under Amber stops image preloads and doubles passive poll interval', async () => {
  let freeKb = 300; // AMBER (< 384 KB, >= 256 KB)
  const watch = await bootWorkout({ getFreeKb: () => freeKb, imagesEnabled: true });

  // Advance 130 s (past normal 120 s passive poll interval, but below doubled 240 s)
  const pollsBefore = watch.events.filter((e) => e.type === 'GET_WORKOUT_CURRENT').length;
  watch.clock.advance(130_000);
  await settle(watch);
  assert.equal(
    watch.events.filter((e) => e.type === 'GET_WORKOUT_CURRENT').length,
    pollsBefore,
    'Under Amber, passive poll does not fire at 120 s (interval is doubled to 240 s)'
  );

  // Advance another 120 s (total 250 s > 240 s): passive poll fires now
  watch.clock.advance(120_000);
  await settle(watch);
  assert.ok(
    watch.events.filter((e) => e.type === 'GET_WORKOUT_CURRENT').length > pollsBefore,
    'Under Amber, passive poll fires after doubled 240 s interval'
  );
});

test('Workout rest view tick does not create or delete widgets, starts no ANIM, and calls setProperty only for changed values', async () => {
  let freeKb = 500; // GREEN
  const watch = await bootWorkout({ getFreeKb: () => freeKb, imagesEnabled: false });

  // Track ANIM calls on any newly created widget
  let animCalls = 0;
  const origCreate = watch.screen.createWidget;
  watch.context.__zepp['@zos/ui'].createWidget = (type, props) => {
    const w = origCreate(type, props);
    const origSet = w.setProperty;
    w.setProperty = function (key, value) {
      if (key === 'ANIM') animCalls += 1;
      return origSet.call(this, key, value);
    };
    return w;
  };

  // Enter rest view
  watch.tapText('Done');
  await settle(watch);
  assert.equal(animCalls, 0, 'Rest halos are static and never call prop.ANIM');

  // Instrument setProperty on all current widgets
  const setPropLog = [];
  for (const w of watch.screen.widgets) {
    const orig = w.setProperty;
    w.setProperty = function (key, value) {
      setPropLog.push({ type: w.type, key, value: value && typeof value === 'object' ? { ...value } : value });
      return orig.call(this, key, value);
    };
  }

  const createsBefore = watch.screen.stats.creates;
  const deletesBefore = watch.screen.stats.deletes;

  // Same-second 250 ms tick: nothing changed -> 0 creates, 0 deletes, 0 setProperty calls
  watch.clock.advance(250);
  await settle(watch);
  assert.equal(watch.screen.stats.creates, createsBefore, 'Same-second rest tick creates no widgets');
  assert.equal(watch.screen.stats.deletes, deletesBefore, 'Same-second rest tick deletes no widgets');
  assert.equal(setPropLog.length, 0, 'Same-second rest tick calls setProperty zero times');

  // Advance to next second: still 0 creates, 0 deletes, 0 ANIM calls, and only changed widgets get setProperty
  watch.clock.advance(1000);
  await settle(watch);
  assert.equal(watch.screen.stats.creates, createsBefore, 'Second-change rest tick creates no widgets');
  assert.equal(watch.screen.stats.deletes, deletesBefore, 'Second-change rest tick deletes no widgets');
  assert.equal(setPropLog.filter((c) => c.key === 'ANIM').length, 0, 'Halos are static with no ANIM calls');
  assert.ok(setPropLog.length > 0, 'Changed rest widgets receive setProperty updates');
});

test('Diagnostics lines still write under Red, suspend only under Critical, and health counters/probes stay active', async () => {
  let freeKb = 200; // RED
  const logs = [];
  const fsFiles = new Map();
  const fakeFs = {
    openSync: ({ path: p }) => p,
    writeSync: ({ fd, buffer }) => {
      const text = Buffer.from(buffer).toString('utf8');
      fsFiles.set(fd, (fsFiles.get(fd) || '') + text);
      return text.length;
    },
    closeSync: () => {},
    readFileSync: ({ path: p }) => (fsFiles.has(p) ? fsFiles.get(p) : undefined),
    writeFileSync: ({ path: p, data }) => { fsFiles.set(p, typeof data === 'string' ? data : Buffer.from(data).toString('utf8')); },
    rmSync: ({ path: p }) => { fsFiles.delete(p); },
    statSync: ({ path: p }) => (fsFiles.has(p) ? { size: fsFiles.get(p).length } : undefined),
    O_WRONLY: 1, O_CREAT: 2, O_APPEND: 4, O_TRUNC: 8, O_RDONLY: 0,
  };
  const template = buildApiWorkout([[0, 2], [0, 2]]);
  const cloud = createFakeCloud(template);
  await cloud.client.startRunningWorkout({ startTime: START - 60_000 });
  const catalogService = { ...createDummyProgramService(), mode: 'CLOUD' };
  const link = createPhoneLink(cloud, { workoutService: createWorkoutService({ client: cloud.client, catalogService }) });
  link.setAuto(true);
  const watch = await loadWatchPage('workout', {
    link,
    start: START,
    fs: fakeFs,
    log: (msg) => logs.push(String(msg)),
    app: makeMemoryApp(() => freeKb),
  });
  await settle(watch);
  // Advance 1 s so memoryGovernor.sample() reads freeKb=200 (RED) and enable diagnostics
  watch.clock.advance(1000);
  await settle(watch);
  vm.runInContext(`workoutDiagnostics.setEnabled(true);`, watch.context);

  const memLevelUnderRed = vm.runInContext(`memoryGovernor.level()`, watch.context);
  assert.equal(memLevelUnderRed, 'RED');

  vm.runInContext(`diagnosticsStorage.appendLines(['red-line-1']);`, watch.context);
  const diagContentRed = [...fsFiles.entries()].filter(([k]) => k.includes('diag') && !k.includes('health')).map(([, v]) => v).join('');
  assert.ok(diagContentRed.includes('red-line-1'), 'Diagnostics line writes must remain active under Red');

  // Drop to Critical (< 160 KB) and advance 15 s for governor sample
  freeKb = 120;
  watch.clock.advance(16_000);
  await settle(watch);

  vm.runInContext(`diagnosticsStorage.appendLines(['critical-line-1']);`, watch.context);
  const diagContentCritical = [...fsFiles.entries()].filter(([k]) => k.includes('diag') && !k.includes('health')).map(([, v]) => v).join('');
  assert.ok(!diagContentCritical.includes('critical-line-1'), 'Diagnostics line writes must suspend under Critical');

  // Health counters and console.log memory probe still work under Critical
  vm.runInContext(`workoutDiagnostics.notePersist(12, 512); memoryProbe.probe('critical-test');`, watch.context);
  assert.ok(logs.some((line) => line.includes('critical-test')), 'memoryProbe console.log must never be suspended');
});

test('createSessionStore receives isMemoryLow (not dead options) and logs level changes once', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const source = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'data-widget', 'common', 'index.js'), 'utf8');
  assert.doesNotMatch(source, /\bgetMemoryLevel\s*:/, 'Dead option getMemoryLevel must be removed');
  assert.doesNotMatch(source, /\ballowPlanRewrite\s*:/, 'Dead option allowPlanRewrite must be removed');
  assert.match(source, /isMemoryLow:\s*\(\)\s*=>\s*!memoryGovernor\.allowsWholePlanRewrite\(\)/, 'Must pass isMemoryLow');

  let freeKb = 500; // GREEN
  const logs = [];
  const template = buildApiWorkout([[0, 2], [0, 2]]);
  const cloud = createFakeCloud(template);
  await cloud.client.startRunningWorkout({ startTime: START - 60_000 });
  const catalogService = { ...createDummyProgramService(), mode: 'CLOUD' };
  const link = createPhoneLink(cloud, { workoutService: createWorkoutService({ client: cloud.client, catalogService }) });
  link.setAuto(true);
  const watch = await loadWatchPage('workout', {
    link,
    start: START,
    log: (msg) => logs.push(String(msg)),
    app: makeMemoryApp(() => freeKb),
  });
  await settle(watch);

  // Drop to RED (200 KB) and advance 15 s
  freeKb = 200;
  watch.clock.advance(16_000);
  await settle(watch);
  const levelLogs = logs.filter((l) => l.includes('[lifto-mem] level '));
  assert.equal(levelLogs.length, 1, 'Logs exactly one transition line on level change');
  assert.equal(levelLogs[0], `[lifto-mem] level GREEN -> RED free=${200 * KB}`);

  // Another 15 s at same RED level logs nothing new
  watch.clock.advance(16_000);
  await settle(watch);
  assert.equal(logs.filter((l) => l.includes('[lifto-mem] level ')).length, 1);
});

test('Rest countdown and rest-end alert update on 250 ms tick while clock, poll, and halo angles stay at 1 Hz', async () => {
  let freeKb = 500; // GREEN
  const template = buildApiWorkout([[0, 2], [0, 2]]);
  const cloud = createFakeCloud(template);
  await cloud.client.startRunningWorkout({ startTime: START - 60_000 });
  const catalogService = { ...createDummyProgramService(), mode: 'CLOUD' };
  const link = createPhoneLink(cloud, { workoutService: createWorkoutService({ client: cloud.client, catalogService }) });
  link.setAuto(true);
  const watch = await loadWatchPage('workout', {
    link,
    start: START,
    app: makeMemoryApp(() => freeKb),
  });
  await settle(watch);

  // Track vibrator starts, clock updates, and poll calls
  let vibrations = 0;
  vm.runInContext(
    `(() => {
      const origVibrate = triggerRestVibration;
      triggerRestVibration = () => { vibrations_count++; return origVibrate(); };
    })()`,
    Object.assign(watch.context, { vibrations_count: 0 })
  );

  // Enter REST (default rest in buildApiWorkout is 60 s)
  watch.tapText('Done');
  await settle(watch);

  const actionBtn = watch.screen.find((w) => w.type === 'BUTTON' && typeof w.props.text === 'string' && w.props.text.includes('Start set'));
  assert.ok(actionBtn, 'Rest action button exists');
  const initialText = actionBtn.props.text;

  // Instrument halo setProperty calls, updateClock, and pollCurrent
  let clockUpdates = 0;
  let pollCalls = 0;
  const haloAngleUpdates = [];
  vm.runInContext(
    `(() => {
      const origUpdateClock = updateClock;
      updateClock = (...args) => { __testClockUpdates++; return origUpdateClock(...args); };
      const origPoll = workoutController.pollCurrent.bind(workoutController);
      workoutController.pollCurrent = (...args) => { __testPollCalls++; return origPoll(...args); };
    })()`,
    Object.assign(watch.context, { __testClockUpdates: 0, __testPollCalls: 0 })
  );
  for (const w of watch.screen.widgets) {
    if (w.type === 'ARC') {
      const orig = w.setProperty;
      w.setProperty = function (key, value) {
        if (key === 'MORE' && value && 'start_angle' in value) {
          haloAngleUpdates.push({ at: watch.clock.now(), angle: value.start_angle });
        }
        return orig.call(this, key, value);
      };
    }
  }

  // Advance by 250 ms steps across 2 seconds (8 ticks of 250 ms)
  const countdownChanges = [];
  let lastText = initialText;
  for (let i = 0; i < 8; i++) {
    watch.clock.advance(250);
    await flush();
    if (actionBtn.props.text !== lastText) {
      countdownChanges.push(i);
      lastText = actionBtn.props.text;
    }
  }
  assert.ok(countdownChanges.length >= 2, 'Rest countdown updates promptly on 250 ms ticks across second boundaries');
  clockUpdates = watch.context.__testClockUpdates;
  pollCalls = watch.context.__testPollCalls;
  assert.ok(clockUpdates <= 3, `Time-of-day clock stays at 1 Hz (got ${clockUpdates} in 2s)`);
  assert.ok(pollCalls <= 3, `Polling check stays at 1 Hz (got ${pollCalls} in 2s)`);
  assert.ok(haloAngleUpdates.length <= 15, `Halo angles update at 1 Hz, not 4 Hz (got ${haloAngleUpdates.length} ARC angle updates in 2s)`);

  // Advance to right before rest ends and verify rest-end alert fires within 250 ms of rest end
  const remaining = vm.runInContext('workoutController.view().rest.remaining', watch.context);
  watch.clock.advance(Math.max(0, (remaining - 1) * 1000));
  await flush();
  const vibBefore = watch.context.vibrations_count;
  for (let i = 0; i < 6; i++) {
    watch.clock.advance(250);
    await flush();
    if (watch.context.vibrations_count > vibBefore) break;
  }
  assert.ok(watch.context.vibrations_count > vibBefore, 'Rest-end alert fires on the 250 ms tick when rest ends');
});

test('Low memory chip at Critical does not overlap action button, top bar, rest ring, or footer clock', async () => {
  const watch = await bootWorkout({ getFreeKb: () => 120, imagesEnabled: false });
  // Ensure we are on 480x480 or default screen and enter REST so rest ring + action button + top bar + footer are all rendered
  watch.tapText('Done');
  await settle(watch);
  watch.clock.advance(1000);
  await settle(watch);

  const chip = watch.screen.find((w) => w.props.text === 'Low memory');
  assert.ok(chip, 'Low memory chip must be rendered under Critical');
  const box = (w) => ({ x: w.props.x, y: w.props.y, w: w.props.w, h: w.props.h });
  const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const chipBox = box(chip);

  // Must fit inside the 466x466 (or 480x480) round screen chord
  const radius = 233;
  const corners = [
    [chipBox.x, chipBox.y],
    [chipBox.x + chipBox.w, chipBox.y],
    [chipBox.x, chipBox.y + chipBox.h],
    [chipBox.x + chipBox.w, chipBox.y + chipBox.h],
  ];
  for (const [cx, cy] of corners) {
    assert.ok((cx - radius) ** 2 + (cy - radius) ** 2 <= radius ** 2, `Chip corner (${cx},${cy}) must fit round screen`);
  }

  // Must not overlap any tappable control
  const tappables = watch.screen.widgets.filter((w) => w !== chip && w.visible && typeof w.props.click_func === 'function');
  assert.ok(tappables.length > 0, 'Tappable controls exist');
  for (const target of tappables) {
    assert.ok(!overlaps(chipBox, box(target)), `Low memory chip must not overlap tappable control ${target.props.text || target.type}`);
  }

  // Must not overlap the footer clock
  const clockWidget = watch.screen.find((w) => w.type === 'TEXT' && typeof w.props.text === 'string' && /^\d{1,2}:\d{2}/.test(w.props.text));
  assert.ok(clockWidget, 'Footer clock widget exists');
  assert.ok(!overlaps(chipBox, box(clockWidget)), 'Low memory chip must not overlap footer clock');

  // Must not overlap the top border of the rest ring (restBezel)
  const restRing = watch.screen.find((w) => w.type === 'ARC');
  assert.ok(restRing, 'Rest ring ARC exists');
  const ringTopStrip = { x: restRing.props.x, y: restRing.props.y, w: restRing.props.w, h: restRing.props.line_width };
  assert.ok(!overlaps(chipBox, ringTopStrip), 'Low memory chip must not overlap rest ring top stroke');
});
