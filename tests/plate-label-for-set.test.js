import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { formatLoadoutLabel } from '../shared/weight-rounding.js';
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
  const state = { workoutController: null, dayPlan: null, formatLoadoutLabel };
  const fn = new Function('scope', `with (scope) { ${source}; return plateLabelForSet; }`)(
    new Proxy(state, { has: (target, key) => key in target }));
  return (plan, view, set, equipment, isResting = false) => {
    state.workoutController = { plan: () => plan };
    return fn(view, set, equipment, isResting);
  };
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
