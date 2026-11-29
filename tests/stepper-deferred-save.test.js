import { extensionActiveSetLayout, stepperRowLayout, fitStepperValueSize } from '../shared/watch-layout.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { normalizeWorkoutDisplaySettings, weightStepperDisplay } from '../shared/workout-display-settings.js';
import { formatEditableSetValue } from '../shared/workout-extension-nav.js';
import { createWorkoutController } from '../shared/workout-controller.js';
import { createMemoryStorageAdapter, createSessionStore } from '../shared/session-storage.js';
import { EVENT_TYPES } from '../shared/workout-session.js';
import { workoutToDayPlan } from '../shared/workout-api-plan.js';
import { MESSAGE_TYPES } from '../shared/protocol.js';
import { loadWatchPage } from './helpers/watch-page.js';
import { createFakeZosFs } from './helpers/fake-zos-fs.js';
import { buildApiWorkout, createFakeCloud, createPhoneLink, flush } from './helpers/phone-harness.js';
import { createWorkoutService } from '../app-side/workout-service.js';
import { createDummyProgramService } from '../app-side/dummy-program-service.js';

const plan = {
  source: 'WORKOUT_API', programId: 'program', dayName: 'Day', week: 1, dayInWeek: 1, unit: 'kg',
  exercises: [{ index: 1, id: 'exercise', entryId: 'entry', name: 'Squat', warmupSets: [],
    sets: [1, 2].map((index) => ({ index, setId: `set-${index}`, targetReps: 5, targetWeight: 20, restSeconds: 60 })) }],
};

function fixture() {
  const store = createSessionStore(createMemoryStorageAdapter());
  const saved = [];
  const save = store.save.bind(store);
  store.save = (snapshot) => {
    saved.push(snapshot.journal.map((event) => event.type));
    return save(snapshot);
  };
  let changes = 0;
  const controller = createWorkoutController({ store, now: () => 1000, mapWorkout: () => plan, onChange: () => { changes += 1; } });
  controller.loadPlan(plan, { persist: true });
  controller.startWorkout();
  saved.length = 0;
  changes = 0;
  return { controller, store, saved, changes: () => changes };
}

test('a deferred stepper tap changes the session and writes nothing', () => {
  const { controller, saved } = fixture();
  for (let i = 0; i < 10; i++) controller.adjustWeight(1, { defer: true });
  controller.adjustReps(1, { defer: true });
  controller.adjustRpe(0.5, { defer: true });
  assert.equal(saved.length, 0, 'no flash write for the burst');
  const set = controller.view().currentSet;
  assert.equal(set.weight, 45, 'memory holds the edit at once');
  assert.equal(set.reps, 6);
});

test('persist() is the flush: it writes the pending adjustments once and then costs nothing', () => {
  const { controller, saved, store } = fixture();
  controller.adjustWeight(2, { defer: true });
  assert.equal(controller.persist(), true);
  assert.equal(saved.length, 1);
  assert.ok(saved[0].includes(EVENT_TYPES.ADJUST_WEIGHT));
  controller.persist();
  assert.equal(saved.length, 1, 'nothing pending, nothing written');
  assert.ok(store.load().journal.some((event) => event.type === EVENT_TYPES.ADJUST_WEIGHT));
});

test('a completed set is written with the pending adjustments already in the same save', () => {
  const { controller, saved, store } = fixture();
  for (let i = 0; i < 10; i++) controller.adjustWeight(1, { defer: true });
  controller.completeSet();
  assert.equal(saved.length, 1, 'the burst costs no write of its own, the completion writes both');
  assert.deepEqual(saved[0].slice(-2), [EVENT_TYPES.ADJUST_WEIGHT, EVENT_TYPES.COMPLETE_SET]);
  const restored = createWorkoutController({ store, now: () => 1000, mapWorkout: () => plan });
  assert.equal(restored.restore().success, true);
  assert.equal(restored.getCompletedSets()[0].weight, 45, 'the completed set kept the adjusted weight');
});

test('every action that mutates the session persists the pending adjustments with it', () => {
  for (const act of [
    (c) => c.nextSet(), (c) => c.finishWorkout(), (c) => c.pauseWorkout(), (c) => c.adjustRest(15),
    (c) => c.addSet(0),
  ]) {
    const { controller, saved } = fixture();
    controller.adjustReps(1, { defer: true });
    act(controller);
    assert.ok(saved.length >= 1 && saved.some((types) => types.includes(EVENT_TYPES.ADJUST_REPS)), String(act));
  }
});

test('an undeferred adjustment still persists and notifies at once', () => {
  const { controller, saved, changes } = fixture();
  controller.adjustWeight(1);
  assert.equal(saved.length, 1);
  assert.equal(changes(), 1);
});


test('adopting a phone change writes the pending adjustments with it', async () => {
  const cloud = createFakeCloud(buildApiWorkout([[0, 3]]));
  const link = createPhoneLink(cloud);
  link.setAuto(true);
  let time = 1_000_000;
  const store = createSessionStore(createMemoryStorageAdapter());
  const saved = [];
  const save = store.save.bind(store);
  store.save = (snapshot) => { saved.push(snapshot.journal.map((event) => event.type)); return save(snapshot); };
  const controller = createWorkoutController({ mapWorkout: workoutToDayPlan, store, request: link.request, now: () => time });
  const next = await link.phoneHandle(MESSAGE_TYPES.GET_WORKOUT_NEXT, {});
  controller.loadPlan(workoutToDayPlan(next.payload.workout), { clearStore: true });
  controller.startWorkout();
  await controller.ensureStarted();
  await flush();
  time += 10 * 60_000;
  await controller.pollCurrent();
  await flush();
  const edited = cloud.current();
  edited.entries[0].sets[2].weight = '71kg';
  cloud.setCurrent(edited);
  controller.adjustReps(1, { defer: true });
  saved.length = 0;
  time += 10 * 60_000;
  assert.equal(await controller.pollCurrent(), true);
  assert.ok(saved.length >= 1);
  assert.ok(saved.at(-1).includes(EVENT_TYPES.ADJUST_REPS), 'the adjustment survives the adoption on disk');
});

const START = 1_700_000_000_000;

async function watchWithFlashLog() {
  const cloud = createFakeCloud(buildApiWorkout([[0, 2], [0, 1]]));
  await cloud.client.startRunningWorkout({ startTime: START - 60_000 });
  const catalogService = { ...createDummyProgramService(), mode: 'CLOUD' };
  const link = createPhoneLink(cloud, { workoutService: createWorkoutService({ client: cloud.client, catalogService }) });
  link.setAuto(true);
  const fs = createFakeZosFs();
  const watch = await loadWatchPage('workout', { link, start: START, fs });
  await flush();
  watch.clock.advance(2000);
  await flush();
  // Session files only: the diagnostics health summary has its own cadence.
  let sessionWrites = 0;
  fs.fault = ({ kind, path }) => {
    if (kind !== 'remove' && String(path).includes('lifto-ext-session')) sessionWrites += 1;
    return null;
  };
  const writes = () => sessionWrites;
  const press = (text, index = 0) => {
    const targets = watch.screen.widgets.filter((w) => w.visible && typeof w.props.click_func === 'function' && String(w.props.text ?? '') === text);
    targets[index].props.click_func(targets[index]);
  };
  const shown = (text) => watch.screen.texts().some((value) => value.includes(text));
  return { watch, cloud, fs, writes, press, shown };
}

test('ten weight taps touch no flash until the tapping stops, then cost one write', async () => {
  const { watch, writes, press, shown } = await watchWithFlashLog();
  for (let i = 0; i < 10; i++) {
    press('+', 0);
    watch.clock.advance(100);
  }
  assert.ok(shown('85'), 'the screen follows every tap');
  assert.equal(writes(), 0, 'no write while the taps keep coming');
  watch.clock.advance(199);
  assert.equal(writes(), 0, 'not before the pause is 300 ms long (100 ms already passed after the last tap)');
  watch.clock.advance(2);
  await flush();
  assert.equal(writes(), 1, 'one write after the last tap');
  watch.clock.advance(5000);
  assert.equal(writes(), 1, 'and nothing more');
});

test('a burst of weight taps followed by Done costs exactly the completion write', async () => {
  const { watch, cloud, writes, press } = await watchWithFlashLog();
  for (let i = 0; i < 10; i++) press('+', 0);
  assert.equal(writes(), 0);
  press('Done');
  assert.equal(writes(), 1, 'the completion write carries the pending adjustments');
  watch.clock.advance(5000);
  await flush();
  assert.equal(writes() <= 2, true);
  assert.equal(cloud.log.length, 1, 'the completed set still reaches the account');
});

test('onPause writes the pending adjustment at once and the timer does not write again', async () => {
  const { watch, writes, press } = await watchWithFlashLog();
  press('+', 1);
  assert.equal(writes(), 0);
  watch.page.onPause();
  assert.equal(writes(), 1);
  watch.clock.advance(5000);
  assert.equal(writes(), 1);
});

test('leaving the screen for the overview writes the pending adjustment first', async () => {
  const { watch, writes, press } = await watchWithFlashLog();
  press('+', 0);
  assert.equal(writes(), 0);
  const title = watch.screen.widgets.find((w) => w.visible && typeof w.props.click_func === 'function' && w.props.text === '≡');
  assert.ok(title, 'the menu button opens the overview');
  title.props.click_func(title);
  watch.clock.advance(0);
  assert.equal(writes(), 1);
});

test('a bare onDestroy cancels the debounce timer and touches no storage', async () => {
  const { watch, writes, press } = await watchWithFlashLog();
  press('+', 0);
  watch.page.onDestroy();
  assert.equal(writes(), 0, 'onDestroy writes nothing');
  watch.clock.advance(5000);
  assert.equal(writes(), 0, 'the timer is gone');
});

test('every teardown path that precedes onDestroy leaves the adjustment on disk', async () => {
  const paths = {
    onPause: (watch) => watch.page.onPause(),
    'completing the set': (watch) => watch.tapText('Done'),
    'opening the overview': (watch) => {
      watch.tap((w) => w.props.text === '≡');
      watch.clock.advance(0);
    },
  };
  for (const [name, leave] of Object.entries(paths)) {
    const { watch, press, fs } = await watchWithFlashLog();
    press('+', 0);
    press('+', 0);
    leave(watch);
    watch.page.onDestroy();
    const link = createPhoneLink(createFakeCloud(buildApiWorkout([[0, 2], [0, 1]])));
    const relaunched = await loadWatchPage('workout', { link, start: START + 60_000, fs });
    const read = (code) => vm.runInContext(code, relaunched.context);
    const adjusted = read('workoutController.getCompletedSets().concat([workoutController.view().currentSet]).some((set) => set && set.weight === 65)');
    assert.equal(adjusted, true, `${name}: two weight taps survive the teardown`);
  }
});

const widgetSource = fs.readFileSync(path.join(import.meta.dirname, '..', 'data-widget', 'common', 'index.js'), 'utf8');
const sliceFunction = (name) => {
  const start = widgetSource.indexOf(`function ${name}(`);
  return widgetSource.slice(start, widgetSource.indexOf('\n}\n', start) + 3);
};

// The widget's own refresh with a counted label formatter, as the lifter's taps would drive it.
function refreshHarness({ showPlateBreakdown }) {
  const set = { weight: 60, targetWeight: 60, reps: 5, rpe: 8, isAmrap: false, logRpe: false, setId: 's1', workSetIndex: 1, plates: null };
  const view = { state: 'ACTIVE_SET', rest: null, pending: null, currentSet: set, loadingEquipment: { bar: 20 }, unit: 'kg', currentExerciseIndex: 0 };
  const calls = { labels: 0, grid: 0, props: 0 };
  const props = {
    'weight-value': { text: '60', color: 1 }, 'weight-label': { text: 'x' }, 'reps-value': { text: '5', color: 1 },
    'rpe-value': { text: '8', color: 1 }, exerciseTitle: { color: 1 },
  };
  const env = {
    workoutController: { view: () => view, plan: () => null },
    SESSION_STATES: { REST: 'REST' },
    accountSettings: { showPlateBreakdown },
    normalizeWorkoutDisplaySettings, weightStepperDisplay, formatEditableSetValue,
    formatLoadoutLabel: () => { calls.labels += 1; return '1x20 KG'; },
    plateLabelFromGrid: () => { calls.grid += 1; return undefined; },
    consumeControllerUiChange() {}, isPurpleRestRing: () => false, THEME: { textPrimary: 1, primaryLight: 2 },
    dayPlan: null, controllerUiDirty: false, px: (value) => value, hiddenSteppers: {},
    extensionActiveSetLayout, stepperRowLayout, fitStepperValueSize, LAYOUT: { fit: (props) => props },
    liveWidgets: Object.fromEntries(Object.entries(props).map(([key, value]) => [key, { props: value }])),
    updateLiveWidget(key, changes) {
      for (const [name, value] of Object.entries(changes)) {
        if (props[key][name] !== value) { props[key][name] = value; calls.props += 1; }
      }
      return true;
    },
  };
  const api = new Function('env', `with (env) { ${sliceFunction('plateLabelForSet')}\n${sliceFunction('refreshActiveSetControls')}\nreturn refreshActiveSetControls; }`)(env);
  return { refresh: api, set, calls, props };
}

test('a reps or RPE tap computes no plate label and writes only the value that changed', () => {
  const { refresh, set, calls, props } = refreshHarness({ showPlateBreakdown: true });
  refresh();
  const baseline = { ...calls };
  set.reps = 6;
  refresh();
  set.rpe = 8.5;
  refresh();
  assert.equal(calls.labels, baseline.labels, 'no label work for reps or RPE');
  assert.equal(calls.props - baseline.props, 2, 'one property per tap');
  assert.equal(props['reps-value'].text, '6');
});

test('ten weight taps compute one label per displayed weight, none when the breakdown is off', () => {
  const on = refreshHarness({ showPlateBreakdown: true });
  for (let i = 1; i <= 10; i++) { on.set.weight = 60 + i * 2.5; on.refresh(); }
  assert.equal(on.calls.labels, 10, 'one per changed weight');
  assert.equal(on.props['weight-value'].text, '85');
  const off = refreshHarness({ showPlateBreakdown: false });
  for (let i = 1; i <= 10; i++) { off.set.weight = 60 + i * 2.5; off.refresh(); }
  assert.equal(off.calls.labels + off.calls.grid, 0, 'no label work, grid lookup included, with Plate breakdown off');
});

test('a weight that did not change costs no label computation', () => {
  const { refresh, calls } = refreshHarness({ showPlateBreakdown: true });
  refresh();
  const before = calls.labels;
  refresh();
  refresh();
  assert.equal(calls.labels, before);
});

test('a deferred tap holds image work until the delayed write is done and quiet', () => {
  const delay = Number(/const STEPPER_SAVE_DELAY_MS = (\d+);/.exec(widgetSource)[1]);
  const defers = [];
  const env = {
    workoutController: { adjustWeight() {} },
    exerciseImages: { defer: (ms) => defers.push(ms) },
    STEPPER_SAVE_DELAY_MS: delay, UI_WORK_QUIET_MS: 1000,
    setTimeout: () => 1, clearTimeout() {}, stepperSaveTimer: null,
  };
  const adjust = new Function('env', `with (env) { ${sliceFunction('cancelStepperSave')}\n${sliceFunction('flushStepperSave')}\n${sliceFunction('adjustSet')}\nreturn adjustSet; }`)(env);
  adjust('adjustWeight', 1);
  assert.equal(defers.length, 1, 'every tap holds image work');
  assert.ok(defers[0] >= delay + 1000, 'past the delayed write and the quiet moment after it');
});
