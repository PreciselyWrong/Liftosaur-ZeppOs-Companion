import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { formatLoadoutLabel } from '../shared/weight-rounding.js';
import { plateLabelFromGrid } from '../shared/plate-grid.js';
import { encodeCompactPlan, decodeCompactPlan } from '../shared/compact-plan.js';
import { weightStepperDisplay } from '../shared/workout-display-settings.js';

const widgetSource = readFileSync(new URL('../data-widget/common/index.js', import.meta.url), 'utf8');

const BARBELL = {
  bar: { kg: '20kg' }, multiplier: 2, isFixed: false, fixed: [],
  plates: [{ weight: '20kg', num: 4 }, { weight: '10kg', num: 4 }, { weight: '5kg', num: 4 }],
};

function plateLabelForSet() {
  const start = widgetSource.indexOf('function plateLabelForSet(');
  assert.ok(start >= 0);
  const source = widgetSource.slice(start, widgetSource.indexOf('\n}', start) + 2);
  const calls = { format: 0, grid: 0 };
  const state = {
    workoutController: null, dayPlan: null,
    formatLoadoutLabel: (...args) => { calls.format += 1; return formatLoadoutLabel(...args); },
    plateLabelFromGrid: (...args) => { calls.grid += 1; return plateLabelFromGrid(...args); },
  };
  const fn = new Function('scope', `with (scope) { ${source}; return plateLabelForSet; }`)(
    new Proxy(state, { has: (target, key) => key in target }));
  const label = (plan, view, set, equipment, isResting = false) => {
    state.workoutController = { plan: () => plan };
    return fn(view, set, equipment, isResting);
  };
  label.calls = calls;
  return label;
}

const view = { unit: 'kg', currentExerciseIndex: 0, pending: null };
const planWith = (plateLabel) => ({ exercises: [{ sets: [{ setId: 's1', plateLabel, targetWeight: 80 }], warmupSets: [] }] });
const live = (weight) => ({ setId: 's1', weight, targetWeight: 80, plates: null, isWarmup: false, workSetIndex: 1 });

test('an unedited set shows the label the phone computed', () => {
  const label = plateLabelForSet();
  assert.equal(label(planWith('phone label'), view, live(80), BARBELL), 'phone label');
});

test('an unedited set without a phone label gets its breakdown from the equipment the watch kept', () => {
  const label = plateLabelForSet();
  const expected = formatLoadoutLabel(80, BARBELL, 'kg', null, 80);
  assert.ok(expected, 'the kept equipment can load 80 kg');
  assert.equal(label(planWith(null), view, live(80), BARBELL), expected);
});

test('an unedited set without a phone label and without equipment has no breakdown', () => {
  const label = plateLabelForSet();
  assert.equal(label(planWith(null), view, live(80), null), formatLoadoutLabel(80, null, 'kg', null, 80));
});

test('an edited weight is computed from the equipment, whatever the phone said', () => {
  const label = plateLabelForSet();
  assert.equal(label(planWith('phone label'), view, live(90), BARBELL), formatLoadoutLabel(90, BARBELL, 'kg', null, 80));
});

test('with Plate breakdown off the stepper shows the weight and unit and no label', () => {
  const label = plateLabelForSet();
  const text = label(planWith(null), view, live(80), BARBELL);
  assert.deepEqual(weightStepperDisplay(80, 'kg', text, false), { value: '80 KG', label: '' });
  assert.deepEqual(weightStepperDisplay(80, 'kg', text, true), { value: '80', label: text });
});

const barbell = (unit, bar, plates) => ({
  bar: { [unit]: `${bar}${unit}` }, multiplier: 2, isFixed: false, fixed: [],
  plates: plates.map(([w, num]) => ({ weight: `${w}${unit}`, num })),
});
const EQUIPMENT = {
  barbell: barbell('kg', 20, [[20, 4], [10, 2], [5, 2], [2.5, 2], [1.25, 2]]),
  barbellLb: barbell('lb', 45, [[45, 4], [25, 2], [10, 2], [5, 2], [2.5, 2]]),
  machine: { bar: { kg: '0kg' }, multiplier: 1, isFixed: false, fixed: [], plates: [{ weight: '10kg', num: 8 }, { weight: '5kg', num: 4 }] },
  dumbbell: { bar: {}, multiplier: 1, isFixed: true, plates: [], fixed: ['8kg', '10kg', '12.5kg', '15kg', '17.5kg', '20kg'] },
};
const gridSet = (setId, weight, unit, extra = {}) => ({
  setId, targetWeight: weight, originalWeight: `${weight}${unit}`, unit, targetReps: 5, isWarmup: false, ...extra,
});
const gridExercise = (id, loadingEquipment, sets) => ({
  entryId: id, exerciseId: id, name: id, loadingEquipment, sets, warmupSets: [],
});
const GRID_PLAN = decodeCompactPlan(JSON.parse(JSON.stringify(encodeCompactPlan({
  unit: 'kg',
  exercises: [
    gridExercise('squat', EQUIPMENT.barbell, [gridSet('a', 100, 'kg')]),
    gridExercise('press', EQUIPMENT.machine, [gridSet('b', 50, 'kg')]),
    gridExercise('curl', EQUIPMENT.dumbbell, [gridSet('c', 15, 'kg')]),
    gridExercise('rack', EQUIPMENT.barbellLb, [gridSet('d', 135, 'lb')]),
  ],
}))), { includePlateGrid: true });
const editedSet = (setId, weight, targetWeight, unit, plates = null) => ({
  setId, weight, targetWeight, unit, plates, isWarmup: false, workSetIndex: 1,
});

test('an edited weight on the phone grid shows the label the solver would, without running it', () => {
  const cases = [
    [0, 'barbell', 'kg', 100, [102.5, 110, 120, 90, 82.5]],
    [1, 'machine', 'kg', 50, [52.5, 60, 40, 55]],
    [2, 'dumbbell', 'kg', 15, [17.5, 12.5, 20, 10]],
    [3, 'barbellLb', 'lb', 135, [140, 155, 115, 175]],
  ];
  for (const [index, name, unit, target, weights] of cases) {
    for (const weight of weights) {
      const label = plateLabelForSet();
      const set = editedSet(GRID_PLAN.exercises[index].sets[0].setId, weight, target, unit);
      const shown = label(GRID_PLAN, { unit: 'kg', currentExerciseIndex: index, pending: null }, set, EQUIPMENT[name]);
      assert.equal(shown, formatLoadoutLabel(weight, EQUIPMENT[name], unit, null, target) || null, `${name} ${weight}${unit}`);
      assert.equal(label.calls.format, 0, `${name} ${weight}${unit}: the grid answered`);
      assert.equal(label.calls.grid, 1);
    }
  }
});

test('a set in another unit than the plan is looked up with its own unit', () => {
  const label = plateLabelForSet();
  const set = editedSet('d', 140, 135, 'lb');
  assert.equal(label(GRID_PLAN, { unit: 'kg', currentExerciseIndex: 3, pending: null }, set, EQUIPMENT.barbellLb),
    formatLoadoutLabel(140, EQUIPMENT.barbellLb, 'lb', null, 135));
  assert.equal(label.calls.format, 0, 'found on the lb grid, not looked up as kg');
});

test('a weight off the grid, or a plan without grids, still gets the solver breakdown', () => {
  const squat = (plan) => (label) => label(plan, { unit: 'kg', currentExerciseIndex: 0, pending: null },
    editedSet('a', 300, 100, 'kg'), EQUIPMENT.barbell);
  const far = plateLabelForSet();
  assert.equal(squat(GRID_PLAN)(far), formatLoadoutLabel(300, EQUIPMENT.barbell, 'kg', null, 100));
  assert.equal(far.calls.format, 1);
  const noGrid = plateLabelForSet();
  const legacy = { ...GRID_PLAN, plateGrids: undefined, exercises: GRID_PLAN.exercises.map((e) => ({ ...e, plateGrids: undefined })) };
  assert.equal(squat(legacy)(noGrid), formatLoadoutLabel(300, EQUIPMENT.barbell, 'kg', null, 100));
  const near = plateLabelForSet();
  assert.equal(near(legacy, { unit: 'kg', currentExerciseIndex: 0, pending: null }, editedSet('a', 105, 100, 'kg'), EQUIPMENT.barbell),
    formatLoadoutLabel(105, EQUIPMENT.barbell, 'kg', null, 100), 'an old session without grids keeps its breakdown');
  assert.equal(near.calls.format, 1);
});

test('a null grid entry is a weight with no label, not a reason to run the solver', () => {
  const label = plateLabelForSet();
  const lo = GRID_PLAN.plateGrids[GRID_PLAN.exercises[1].plateGrids[0]][1];
  const shown = label(GRID_PLAN, { unit: 'kg', currentExerciseIndex: 1, pending: null }, editedSet('b', lo, 50, 'kg'), EQUIPMENT.machine);
  assert.equal(shown, formatLoadoutLabel(lo, EQUIPMENT.machine, 'kg', null, 50) || null);
  assert.equal(label.calls.format, 0);
});

test('direct plates are ignored for an edited weight, as the solver ignores them', () => {
  const label = plateLabelForSet();
  const plates = [{ weight: '5kg', num: 1 }];
  const shown = label(GRID_PLAN, { unit: 'kg', currentExerciseIndex: 0, pending: null }, editedSet('a', 110, 100, 'kg', plates), EQUIPMENT.barbell);
  assert.equal(shown, formatLoadoutLabel(110, EQUIPMENT.barbell, 'kg', plates, 100));
  assert.equal(label.calls.format, 0);
});
