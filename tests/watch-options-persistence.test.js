import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { loadWatchPage } from './helpers/watch-page.js';
import { createFakeZosFs } from './helpers/fake-zos-fs.js';
import { buildApiWorkout, createFakeCloud, createPhoneLink, flush } from './helpers/phone-harness.js';
import { createWorkoutService } from '../app-side/workout-service.js';
import { createDummyProgramService } from '../app-side/dummy-program-service.js';

// The options live on the phone. The watch keeps the last ones it received so a launch, with or without
// the phone, draws and behaves the way the lifter configured before the first reply.
const START = 1_700_000_000_000;
const OPTIONS_KEY = 'liftosaur.extension.options.v1';

class CountingStorage extends Map {
  writes = 0;
  set(key, value) {
    if (key === OPTIONS_KEY) this.writes += 1;
    return super.set(key, value);
  }
}

const settle = async (watch, ms = 0) => {
  await flush();
  watch.clock.advance(ms);
  await flush();
};

async function launch({ settings = {}, storage = new CountingStorage(), fs = createFakeZosFs(), cloud = null, auto = true, start = START, restSeconds = 60 } = {}) {
  cloud ||= createFakeCloud(buildApiWorkout([[0, 3]], { restSeconds }));
  if (!cloud.current()) await cloud.client.startRunningWorkout({ startTime: START - 60_000 });
  const catalogService = { ...createDummyProgramService(), mode: 'CLOUD' };
  const workoutService = createWorkoutService({ client: cloud.client, catalogService, getLocalSettings: () => ({ exerciseImages: false, ...settings }) });
  const link = createPhoneLink(cloud, { workoutService });
  link.setAuto(auto);
  const watch = await loadWatchPage('workout', { link, start, fs, storage });
  if (auto) await settle(watch, 2000);
  return { ...watch, cloud, link, storage, fs };
}

const stepperRows = (watch) => [...new Set(watch.screen.widgets
  .filter((w) => w.visible && (w.props.text === '+' || w.props.text === '-')).map((w) => w.props.y))].sort((a, b) => a - b);
const shown = (watch, text) => watch.screen.texts().some((value) => value.includes(text));
const level = (watch) => vm.runInContext('memoryGovernor.level()', watch.context);
const spyOnVibration = (watch) => {
  watch.context.__vibrations = [];
  vm.runInContext('vibrator = { setMode() {}, start() { __vibrations.push(Date.now()); }, stop() {}, getType() { return 0; } };', watch.context);
  return watch.context.__vibrations;
};

test('a restored session draws its first frame with the stored options, before any reply', async () => {
  const first = await launch({ settings: { showWeightStepper: 'false' } });
  assert.deepEqual(stepperRows(first), [218], 'one stepper row, centred');
  first.page.onPause();
  first.page.onDestroy();
  const restored = await launch({ settings: { showWeightStepper: 'false' }, storage: first.storage, fs: first.fs, cloud: first.cloud, auto: false, start: START + 60_000 });
  assert.deepEqual(stepperRows(restored), [218], 'the first frame already has the final layout');
  assert.equal(shown(restored, 'REPS'), true);
  assert.equal(shown(restored, 'KG'), false);
  await settle(restored);
  assert.equal(restored.link.queue.length > 0, true, 'the reply is still pending, so the frame came from the stored options');
});

test('an offline launch honors the stored options', async () => {
  const first = await launch({ settings: { restVibration: 'false', restWarning: 'off', memoryMode: 'light' } });
  first.page.onPause();
  first.page.onDestroy();
  const offline = await launch({ settings: { restVibration: 'false', restWarning: 'off' }, storage: first.storage, fs: first.fs, cloud: first.cloud, auto: false, start: START + 60_000 });
  assert.equal(level(offline), 'RED', 'memoryMode light already covers the launch');
  const vibrations = spyOnVibration(offline);
  offline.tapText('Done');
  await settle(offline, 70_000);
  assert.equal(vibrations.length, 0, 'restVibration stays off without a reply');
});

test('the stored value is the compact opts, written once per change and never on a tap or an identical reply', async () => {
  const storage = new CountingStorage();
  const first = await launch({ settings: { showClock: 'false', restHalo: 'false' }, storage });
  assert.deepEqual(JSON.parse(storage.get(OPTIONS_KEY) ?? 'null'), { sk: 'false', rh: 'false' });
  assert.equal(storage.writes, 1);
  first.tapText('+');
  first.page.onPause();
  first.page.onResume();
  await settle(first, 2000);
  assert.equal(storage.writes, 1, 'taps, pauses and identical replies write nothing');
  first.page.onPause();
  first.page.onDestroy();
  const next = await launch({ settings: { showClock: 'false', restHalo: 'false', restWarning: '5' }, storage, fs: first.fs, cloud: first.cloud, start: START + 60_000 });
  assert.deepEqual(JSON.parse(storage.get(OPTIONS_KEY)), { sk: 'false', rh: 'false', rw: '5' });
  assert.equal(storage.writes, 2, 'a changed reply updates the stored value once');
  next.page.onPause();
  next.page.onResume();
  await settle(next, 2000);
  assert.equal(storage.writes, 2);
});

test('going back to every default clears the stored value instead of storing an empty object', async () => {
  const storage = new CountingStorage();
  const first = await launch({ settings: { showClock: 'false' }, storage });
  first.page.onPause();
  first.page.onDestroy();
  await launch({ settings: {}, storage, fs: first.fs, cloud: first.cloud, start: START + 60_000 });
  assert.equal(storage.has(OPTIONS_KEY), false);
});

async function relaunchWith(storage, settings = {}) {
  const first = await launch({ settings });
  first.page.onPause();
  first.page.onDestroy();
  return launch({ settings, storage, fs: first.fs, cloud: first.cloud, auto: false, start: START + 60_000 });
}

test('a corrupt or unreadable stored value gives the defaults and never blocks the launch', async () => {
  for (const bad of ['{not json', '42', 'null', '[1]', '{"sw":42,"zz":"x"}']) {
    const watch = await relaunchWith(new CountingStorage([[OPTIONS_KEY, bad]]));
    assert.deepEqual(stepperRows(watch), [178, 260], `defaults after ${bad}`);
  }
  class Unreadable extends CountingStorage {
    get() { throw new Error('flash read failed'); }
  }
  assert.deepEqual(stepperRows(await relaunchWith(new Unreadable())), [178, 260]);
  class Unwritable extends CountingStorage {
    set() { throw new Error('flash write failed'); }
  }
  const writing = await launch({ settings: { showWeightStepper: 'false' }, storage: new Unwritable() });
  assert.deepEqual(stepperRows(writing), [218], 'a failed write does not stop the reply from applying');
});

test('a reply that hides a stepper during a set moves no tap target until the next screen', async () => {
  const settings = {};
  const watch = await launch({ settings });
  assert.deepEqual(stepperRows(watch), [178, 260]);
  settings.showWeightStepper = 'false';
  watch.page.onPause();
  watch.page.onResume();
  await settle(watch, 500);
  watch.tapText('+');
  await settle(watch, 2000);
  assert.deepEqual(stepperRows(watch), [178, 260], 'the rows the lifter is aiming at have not moved');
  vm.runInContext('renderUI()', watch.context);
  assert.deepEqual(stepperRows(watch), [178, 260], 'a full redraw during the same set keeps them where they were');
  watch.tapText('Done');
  await settle(watch, 1000);
  assert.deepEqual(stepperRows(watch), [218], 'the next screen is drawn with the new layout');
});

test('changing restWarning during a rest does not make the warning or the end sound twice', async () => {
  const settings = { restWarning: '8' };
  const watch = await launch({ settings, restSeconds: 20 });
  const vibrations = spyOnVibration(watch);
  watch.tapText('Done');
  await settle(watch);
  watch.clock.advance(13_000);
  await settle(watch);
  assert.equal(vibrations.length, 1, 'the 8 s warning sounded');
  settings.restWarning = '10';
  watch.page.onPause();
  watch.page.onResume();
  await settle(watch);
  watch.clock.advance(10_000);
  await settle(watch);
  assert.equal(vibrations.length, 2, 'one warning and one end, nothing repeated');
});
