/**
 * Plate label grids: the phone precomputes the loading label of every weight the stepper can
 * reach, so the watch only looks a value up and never loads the loadout solver.
 *
 * Wire shape (part of the compact plan, see shared/compact-plan.js):
 *   g?:  Array of grids, one per (equipment, unit, phase of the weight on the stepper step):
 *        [unitOr0, lo, step, idx[]]
 *          unitOr0  0 = plan unit, else the unit string
 *          lo       lowest weight of the grid, in that unit
 *          step     stepper step (weightStepFor): weight i is lo + i * step
 *          idx[i]   index into gl, or -1 when the equipment gives no label for that weight
 *   gl?: Array of deduplicated label strings.
 *   Each exercise tuple carries, at index 10, the array of grid indexes its equipment uses.
 *
 * Each label is what formatLoadoutLabel answers for an edited weight (no direct plates), which
 * is the only case the watch asks the grid: an unedited set keeps its own per-set label.
 * The window spans the prescribed weights of the sets on that equipment, plus WINDOW_STEPS
 * steps on each side, never below zero nor below the bar.
 */

import { formatLoadoutLabel, parseWeightString } from './weight-rounding.js';

// The stepper step of shared/workout-session.js weightStepFor; a test keeps the two equal. It is not
// imported because that module would come into the watch bundle along with the decoder.
export function gridStepFor(unit) {
  return unit === 'lb' ? 5 : 2.5;
}

const WINDOW_STEPS = 8;
const EPS = 1e-9;

// Tolerance matches the widget's edited-weight test, so a weight off the grid is never guessed.
export function plateLabelFromGrid(plan, exercise, weight, unit) {
  const refs = exercise && exercise.plateGrids;
  if (!refs || typeof weight !== 'number') return undefined;
  for (let n = 0; n < refs.length; n += 1) {
    const g = plan.plateGrids[refs[n]];
    if ((g[0] || plan.unit) !== unit) continue;
    const i = Math.round((weight - g[1]) / g[2]);
    if (i >= 0 && i < g[3].length && Math.abs(g[1] + i * g[2] - weight) <= EPS) {
      const k = g[3][i];
      return k < 0 ? null : plan.plateLabels[k];
    }
  }
  return undefined;
}

function phaseOf(weight, step) {
  return Math.round((weight - Math.floor(weight / step + EPS) * step) * 1e6) / 1e6;
}

// Phone side. `exercises` are the day plan exercises, `eqKeys[i]` identifies the loading equipment of
// exercise i (equal keys share grids) or is null. Returns the wire parts and each exercise's grid indexes.
export function buildPlateGrids(exercises, eqKeys, planUnit) {
  const groups = new Map();
  const refs = exercises.map((ex, i) => {
    if (eqKeys[i] === null || !ex.loadingEquipment) return null;
    const mine = new Set();
    for (const s of [...(ex.warmupSets || []), ...(ex.sets || [])]) {
      // A set that asks for its weight starts the stepper from zero.
      const weight = Number.isFinite(s.targetWeight) ? s.targetWeight : (s.askWeight ? 0 : null);
      if (weight === null) continue;
      const unit = s.unit || 'kg';
      const step = gridStepFor(unit);
      const key = `${eqKeys[i]}|${unit}|${phaseOf(weight, step)}`;
      let group = groups.get(key);
      if (!group) {
        group = { equipment: ex.loadingEquipment, unit, step, min: weight, max: weight };
        groups.set(key, group);
      }
      group.min = Math.min(group.min, weight);
      group.max = Math.max(group.max, weight);
      mine.add(group);
    }
    return mine;
  });

  const grids = [];
  const labels = [];
  const labelIndex = new Map();
  for (const group of groups.values()) {
    const { equipment, unit, step } = group;
    const bar = parseWeightString(equipment.bar && equipment.bar[unit], unit);
    const floor = Math.max(0, bar ? bar.value : 0);
    let lo = group.min - WINDOW_STEPS * step;
    if (lo < floor - EPS) lo += step * Math.ceil((floor - lo) / step - EPS);
    const count = Math.round((group.max + WINDOW_STEPS * step - lo) / step) + 1;
    const idx = [];
    for (let i = 0; i < count; i += 1) {
      const label = formatLoadoutLabel(lo + i * step, equipment, unit, null, null);
      if (!label) {
        idx.push(-1);
      } else {
        if (!labelIndex.has(label)) {
          labelIndex.set(label, labels.length);
          labels.push(label);
        }
        idx.push(labelIndex.get(label));
      }
    }
    group.index = grids.length;
    grids.push([unit === planUnit ? 0 : unit, lo, step, idx]);
  }

  return { grids, labels, refs: refs.map((mine) => (mine && mine.size ? [...mine].map((g) => g.index) : null)) };
}
