import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { createWorkoutController } from '../shared/workout-controller.js';
import { createMemoryStorageAdapter, createSessionStore } from '../shared/session-storage.js';
import { SET_CORRECTION_LAYOUT } from '../shared/watch-layout.js';
import { workoutToDayPlan } from '../shared/workout-api-plan.js';

// Band-assisted sets are prescribed with a negative weight.
function start(weights, store = createSessionStore(createMemoryStorageAdapter())) {
  let clock = 1000;
  const plan = workoutToDayPlan({
    programId: 'program', dayName: 'Day', dayData: { week: 1, dayInWeek: 1 }, startTime: 1000,
    entries: [{ entryId: 'pullup', exerciseId: 'pullUp', name: 'Pull Up', sets:
      weights.map((weight, index) => ({ index, setId: `set-${index}`, weight, reps: 8, timer: 90 })) }],
  });
  const options = { mapWorkout: workoutToDayPlan, now: () => (clock += 1000), store };
  const controller = createWorkoutController(options);
  controller.loadPlan(plan, { sync: { mode: 'DIRECT', startConfirmed: true } });
  controller.startWorkout();
  return { controller, restore: () => {
    const restored = createWorkoutController(options);
    assert.equal(restored.restore().success, true);
    return restored;
  } };
}

const pendingWeight = (controller) => controller.view().pending.set.weight;

test('one tap on an assisted set moves it by one step instead of dropping it to zero', () => {
  const { controller } = start(['-18kg', '-18kg']);
  controller.adjustWeight(1);
  assert.equal(pendingWeight(controller), -15.5);
  controller.adjustWeight(-1);
  controller.adjustWeight(-1);
  assert.equal(pendingWeight(controller), -20.5);
  controller.completeSet();
  assert.equal(controller.getLastWorkoutSetWrite().completed.weight, '-20.5kg');
});

test('an assisted set can cross zero both ways, and a restart keeps the value', () => {
  const { controller, restore } = start(['-5kg']);
  for (let i = 0; i < 3; i++) controller.adjustWeight(1);
  assert.equal(pendingWeight(controller), 2.5);
  for (let i = 0; i < 2; i++) controller.adjustWeight(-1);
  assert.equal(pendingWeight(controller), -2.5);
  assert.equal(pendingWeight(restore()), -2.5);
});

test('a loaded or bodyweight set still stops at zero', () => {
  for (const weight of ['2.5kg', '0kg']) {
    const { controller } = start([weight]);
    for (let i = 0; i < 3; i++) controller.adjustWeight(-1);
    assert.equal(pendingWeight(controller), 0, weight);
  }
});

test('a completed assisted set can be corrected below zero', () => {
  const { controller, restore } = start(['-18kg', '-18kg']);
  controller.completeSet();
  const { draft } = controller.createLastSetDraft();
  assert.equal(draft.weight, -18);
  assert.deepEqual(controller.saveLastSetCorrection({ ...draft, weight: -20.5 }), { success: true });
  assert.equal(controller.getLastWorkoutSetWrite().completed.weight, '-20.5kg');
  assert.equal(restore().createLastSetDraft().draft.weight, -20.5);
});

test('an assisted set corrected to zero can go back below it', () => {
  const { controller } = start(['-18kg', '-18kg']);
  controller.completeSet();
  controller.saveLastSetCorrection({ ...controller.createLastSetDraft().draft, weight: 0 });
  const result = controller.saveLastSetCorrection({ ...controller.createLastSetDraft().draft, weight: -18 });
  assert.deepEqual(result, { success: true });
});

function editorSteppers(product, draft) {
  const source = fs.readFileSync(new URL(`../${product}/common/index.js`, import.meta.url), 'utf8');
  const steppers = {};
  const env = {
    SET_CORRECTION_LAYOUT, lastSetDraft: draft, lastSetEditError: null, THEME: {},
    px: (n) => n, font: () => 20, formatMarqueeText: (text) => text,
    widget: {}, align: {}, text_style: {}, addWidget() {}, cancelEditLastSet() {}, saveEditLastSet() {},
    renderStepper: (props) => { steppers[props.label] = props; }, renderUI() {}, scheduleRenderUI() {},
  };
  vm.createContext(env);
  const begin = source.indexOf('function renderEditLastSetScreen(');
  vm.runInContext(source.slice(begin, source.indexOf('\nfunction ', begin + 1)), env);
  env.renderEditLastSetScreen();
  return steppers;
}

for (const product of ['page', 'data-widget']) {
  test(`${product}: the correction editor steps an assisted weight and keeps zero as the floor of a loaded one`, () => {
    for (const [target, plus, minus] of [['-18kg', -15.5, -20.5], ['2.5kg', 5, 0]]) {
      const { controller } = start([target, target]);
      controller.completeSet();
      const { draft } = controller.createLastSetDraft();
      const stepper = editorSteppers(product, draft).KG;
      stepper.onPlus();
      assert.equal(draft.weight, plus);
      stepper.onMinus();
      stepper.onMinus();
      assert.equal(draft.weight, minus);
      if (target === '2.5kg') {
        stepper.onMinus();
        assert.equal(draft.weight, 0);
      }
    }
  });
}
