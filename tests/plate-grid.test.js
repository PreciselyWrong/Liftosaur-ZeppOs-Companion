import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'esbuild';

import { encodeCompactPlan, decodeCompactPlan } from '../shared/compact-plan.js';
import { gridStepFor, plateLabelFromGrid } from '../shared/plate-grid.js';
import { formatLoadoutLabel } from '../shared/weight-rounding.js';
import { weightStepFor } from '../shared/workout-session.js';
import { MINIFY_OPTIONS } from '../tools/prepare-dev-project.js';

const root = path.resolve(import.meta.dirname, '..');

const barbell = (unit, bar, plates) => ({
  bar: { [unit]: `${bar}${unit}` }, multiplier: 2, isFixed: false, fixed: [],
  plates: plates.map(([w, num]) => ({ weight: `${w}${unit}`, num })),
});
const BARBELL_KG = barbell('kg', 20, [[20, 4], [10, 2], [5, 2], [2.5, 2], [1.25, 2]]);
const BARBELL_LB = barbell('lb', 45, [[45, 4], [25, 2], [10, 2], [5, 2], [2.5, 2]]);
const MACHINE_KG = { bar: { kg: '0kg' }, multiplier: 1, isFixed: false, fixed: [], plates: [{ weight: '10kg', num: 8 }, { weight: '5kg', num: 4 }] };
const fixed = (unit, list) => ({ bar: {}, multiplier: 1, isFixed: true, plates: [], fixed: list.map((w) => `${w}${unit}`) });
const DUMBBELL_KG = fixed('kg', [8, 10, 12.5, 15, 17.5, 20, 22.5, 25]);
const KETTLEBELL_LB = fixed('lb', [10, 15, 25, 35, 45]);

const set = (setId, weight, extra = {}) => ({
  setId, targetWeight: weight, originalWeight: weight === null ? null : `${weight}kg`, unit: 'kg', targetReps: 5, isWarmup: false, ...extra,
});
const ex = (id, equipment, sets, extra = {}) => ({
  entryId: id, exerciseId: id, name: id, loadingEquipment: equipment, sets, warmupSets: [], ...extra,
});

const PLAN = {
  unit: 'kg',
  exercises: [
    ex('squat', BARBELL_KG, [set('a', 100), set('b', 120)], { warmupSets: [set('w', 60, { isWarmup: true })] }),
    ex('bench', BARBELL_KG, [set('c', 80, { plates: [{ weight: '20kg', num: 1 }, { weight: '10kg', num: 1 }] })]),
    ex('press', MACHINE_KG, [set('d', 50, { isUnilateral: true })]),
    ex('curl', DUMBBELL_KG, [set('e', 15)]),
    ex('swing', KETTLEBELL_LB, [set('f', 35, { unit: 'lb' })]),
    ex('rack', BARBELL_LB, [set('g', 135, { unit: 'lb' })]),
    ex('pullup', null, [set('h', 0)]),
    ex('empty', BARBELL_KG, [set('i', 20)]),
    ex('light', MACHINE_KG, [set('j', 5)]),
  ],
};

function roundTrip(plan) {
  return decodeCompactPlan(JSON.parse(JSON.stringify(encodeCompactPlan(plan))), { includePlateGrid: true });
}

// The widget calls formatLoadoutLabel with the edited weight, the set's own plates and its prescribed weight.
function widgetLabel(weight, equipment, unit) {
  return formatLoadoutLabel(weight, equipment, unit, [{ weight: `5${unit}`, num: 1 }], weight + weightStepFor(unit));
}

function onGrid(decoded, exercise) {
  const out = [];
  for (const ref of exercise.plateGrids || []) {
    const [u, lo, step, idx] = decoded.plateGrids[ref];
    for (let i = 0; i < idx.length; i += 1) out.push([u || decoded.unit, lo + i * step]);
  }
  return out;
}

describe('plate grids', () => {
  const decoded = roundTrip(PLAN);

  test('every weight on the grid answers what the widget computes, per equipment kind and unit', () => {
    let checked = 0;
    for (let n = 0; n < PLAN.exercises.length; n += 1) {
      const exercise = decoded.exercises[n];
      const entries = onGrid(decoded, exercise);
      if (exercise.name === 'pullup') continue;
      assert.ok(entries.length > 0, `${exercise.name} has a grid`);
      for (const [unit, weight] of entries) {
        const expected = widgetLabel(weight, PLAN.exercises[n].loadingEquipment, unit);
        assert.equal(plateLabelFromGrid(decoded, exercise, weight, unit), expected || null, `${exercise.name} ${weight}${unit}`);
        checked += 1;
      }
    }
    assert.ok(checked > 150);
  });

  test('covers plates, empty bar, NEAR, USE, machine and unilateral labels', () => {
    const labels = new Set(decoded.plateLabels);
    assert.ok([...labels].some((l) => l.startsWith('EMPTY BAR')));
    assert.ok([...labels].some((l) => l.startsWith('NEAR ')));
    assert.ok([...labels].some((l) => l.startsWith('USE ') && l.endsWith('KG')));
    assert.ok([...labels].some((l) => l.startsWith('USE ') && l.endsWith('LB')));
    assert.ok([...labels].some((l) => l.includes('×')));
    assert.equal(plateLabelFromGrid(decoded, decoded.exercises[3], 15, 'kg'), 'USE 15 KG');
    assert.equal(plateLabelFromGrid(decoded, decoded.exercises[3], 16, 'kg'), undefined);
    assert.match(plateLabelFromGrid(decoded, decoded.exercises[4], 40, 'lb'), /^NEAR /);
  });

  test('a weight off the grid answers undefined, an empty entry answers null', () => {
    const squat = decoded.exercises[0];
    assert.equal(plateLabelFromGrid(decoded, squat, 100.1, 'kg'), undefined);
    assert.equal(plateLabelFromGrid(decoded, squat, 1000, 'kg'), undefined);
    assert.equal(plateLabelFromGrid(decoded, squat, -2.5, 'kg'), undefined);
    assert.equal(plateLabelFromGrid(decoded, squat, 100, 'lb'), undefined);
    assert.equal(plateLabelFromGrid(decoded, squat, null, 'kg'), undefined);
    assert.equal(plateLabelFromGrid(decoded, squat, NaN, 'kg'), undefined);
    const machine = decoded.exercises[8];
    const empties = onGrid(decoded, machine).filter(([u, w]) => plateLabelFromGrid(decoded, machine, w, u) === null);
    assert.ok(empties.length > 0, 'machine at zero load has no label');
  });

  test('windows span the prescribed weights plus 8 steps, never below zero or the bar', () => {
    const spans = roundTrip({ unit: 'kg', exercises: [ex('s', BARBELL_KG, [set('a', 100), set('b', 120)], { warmupSets: [set('w', 60, { isWarmup: true })] }),
      ex('m', MACHINE_KG, [set('c', 50)])] });
    const [u, lo, step, idx] = spans.plateGrids[spans.exercises[0].plateGrids[0]];
    assert.equal(u, 0);
    assert.equal(step, 2.5);
    assert.equal(lo, 40);
    assert.equal(lo + (idx.length - 1) * step, 140);
    assert.equal(spans.plateGrids[spans.exercises[1].plateGrids[0]][1], 30);
    assert.equal(decoded.plateGrids[decoded.exercises[7].plateGrids[0]][1], 20);
    assert.equal(decoded.plateGrids[decoded.exercises[8].plateGrids[0]][1], 0);
    const small = roundTrip({ unit: 'kg', exercises: [ex('s', BARBELL_KG, [set('a', 22.5)])] });
    assert.equal(small.plateGrids[0][1], 20);
  });

  test('grids are shared by equipment and unit, and keyed by unit', () => {
    assert.equal(decoded.plateGrids.length, 5);
    assert.equal(decoded.plateGrids.filter((g) => g[0] === 'lb').length, 2);
    assert.equal(decoded.exercises[0].plateGrids[0], decoded.exercises[1].plateGrids[0]);
    assert.equal(decoded.exercises[6].plateGrids, undefined);
    assert.equal(plateLabelFromGrid(decoded, decoded.exercises[6], 0, 'kg'), undefined);
  });

  test('a set that asks for its weight starts its grid at zero', () => {
    const asked = roundTrip({ unit: 'kg', exercises: [ex('a', DUMBBELL_KG, [set('a', null, { askWeight: true })])] });
    assert.equal(asked.plateGrids[0][1], 0);
    assert.equal(plateLabelFromGrid(asked, asked.exercises[0], 10, 'kg'), 'USE 10 KG');
  });

  test('weights that are not a multiple of the step get their own grid', () => {
    const odd = roundTrip({ unit: 'kg', exercises: [ex('o', BARBELL_KG, [set('a', 100), set('b', 101.25)])] });
    assert.equal(odd.exercises[0].plateGrids.length, 2);
    for (const weight of [100, 102.5, 101.25, 103.75, 98.75]) {
      assert.equal(plateLabelFromGrid(odd, odd.exercises[0], weight, 'kg'), widgetLabel(weight, BARBELL_KG, 'kg') || null);
    }
  });

  test('the grids and the plan fields that existed before survive the round trip', () => {
    const plain = decodeCompactPlan(JSON.parse(JSON.stringify(encodeCompactPlan(PLAN))));
    assert.equal(plain.plateGrids, undefined);
    assert.equal(plain.exercises[0].plateGrids, undefined);
    const wire = encodeCompactPlan(PLAN);
    assert.deepEqual(decoded.plateGrids, wire.g);
    assert.deepEqual(decoded.plateLabels, wire.gl);
    assert.equal(decoded.exercises[0].sets[0].targetWeight, 100);
  });

  test('a plan without equipment carries no grid', () => {
    const wire = encodeCompactPlan({ unit: 'kg', exercises: [ex('a', null, [set('a', 10)])] });
    assert.equal(wire.g, undefined);
    assert.equal(wire.gl, undefined);
  });

  test('the grid step is the stepper step', () => {
    for (const unit of ['kg', 'lb', 'stone', undefined]) assert.equal(gridStepFor(unit), weightStepFor(unit));
    const lb = roundTrip({ unit: 'lb', exercises: [ex('r', BARBELL_LB, [set('a', 135, { unit: 'lb' })])] });
    assert.equal(lb.plateGrids[0][2], weightStepFor('lb'));
  });
});

describe('plate grid decoder size', () => {
  test('lookup alone stays tiny when minified', async (t) => {
    const result = await build({
      ...MINIFY_OPTIONS,
      stdin: { contents: `export { plateLabelFromGrid } from './shared/plate-grid.js';`, resolveDir: root, loader: 'js' },
      bundle: true,
      write: false,
      logLevel: 'silent',
    });
    const bytes = result.outputFiles[0].contents.length;
    t.diagnostic(`plateLabelFromGrid minified: ${bytes} bytes`);
    assert.ok(bytes < 600, `plateLabelFromGrid minified (${bytes} B) must stay under 600 B`);
  });
});
