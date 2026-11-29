/**
 * Compact wire codec for Day Plans (v1).
 *
 * The phone builds the day plan via `workoutToDayPlan` and encodes it with
 * `encodeCompactPlan` when the watch opts in (`accept: 1`). The watch decodes
 * it with `decodeCompactPlan`, which has no external imports so bundlers
 * tree-shake the encoder out of watch bundles.
 *
 * Wire shape (omitting default null/false/empty fields):
 * {
 *   v: 1,                      // format version tag
 *   rev?: string,              // phone-computed revision for unchanged polls
 *   u?: string,                // plan.unit (omitted if null)
 *   p?: string,                // programId
 *   pn?: string,               // programName
 *   dn?: string,               // dayName
 *   w?: number,                // week
 *   diw?: number,              // dayInWeek
 *   t?: number,                // startTime
 *   c?: 1,                     // isCurrent (1 when true)
 *   src?: string,              // source (omitted when 'WORKOUT_API')
 *   eq?: Array,                // deduplicated loadingEquipment table:
 *                              //   [0, unitOr0, bar, sides, [w,n,...]] attached plates
 *                              //   [1, unitOr0, [w,...]]               fixed weights
 *                              //   [2, unitOr0, bar, sides, [w,n,...]] inferred plates
 *                              //   [3, rawObject]                      fallback
 *   en?: string[],             // deduplicated exercise.equipment strings
 *   pl?: string[],             // deduplicated precomputed plateLabel strings
 *   pt?: Array,                // deduplicated set.plates arrays as flat [w, n, ...]
 *   x: Array,                  // exercise tuples (trailing nulls/0s trimmed):
 *                              //   [entryId, exerciseIdOr1, name, sets, warmupSets,
 *                              //    flags, enIdx, eqIdx, superset, promptedVars, gridIdxs]
 *                              //   exerciseId === 1 means same as entryId.
 *                              //   flags bit 0 (1): hasUpdateScript
 *   g?: Array,                 // plate label grids, one per (equipment, unit, step phase):
 *                              //   [unitOr0, lo, step, idx[]]; weight lo + i * step has the label
 *                              //   gl[idx[i]] (-1: none). See shared/plate-grid.js. Always sent
 *                              //   with a full plan: the watch cannot borrow them from the plan it holds.
 *   gl?: string[],             // deduplicated grid label strings
 *   d?: Array,                 // optional details tuples parallel to x (omitted on
 *                              // unchanged-details refresh; [] when no exercise has any):
 *                              //   [description, notes, exerciseNotes, historyNotes, imageUrl?]
 *                              //   imageUrl is present on decoded exercise iff tuple.length > 4
 * }
 *
 * Set tuple (trailing nulls trimmed):
 *   [setId, flags, targetReps, targetWeight, restSeconds, ptIdx, plIdx,
 *    targetRepsMax, rpe, setTimer, completed, extra]
 *   flags bits:
 *     1   isAmrap
 *     2   logRpe
 *     4   askWeight
 *     8   isUnilateral
 *     16  isWarmup differs from container default
 *     32  serverIndex === 0-based position in sets/warmupSets
 *     64  timer === null while restSeconds !== null
 *     128 plates is [] (empty array, vs null)
 *   extra (rare overrides object): { si?, u?, ow?, tm? }
 */

import { formatLoadoutLabel } from './weight-rounding.js';
import { buildPlateGrids } from './plate-grid.js';

const F_AMRAP = 1;
const F_LOG_RPE = 2;
const F_ASK_WEIGHT = 4;
const F_UNILATERAL = 8;
const F_FLIP_WARMUP = 16;
const F_SI_POS = 32;
const F_NO_TIMER = 64;
const F_PLATES_EMPTY = 128;

const EX_UPDATE_SCRIPT = 1;

function trimNulls(arr) {
  let end = arr.length;
  while (end > 0 && arr[end - 1] === null) end -= 1;
  arr.length = end;
  return arr;
}

function intern(table, map, key, value) {
  let idx = map.get(key);
  if (idx === undefined) {
    idx = table.length;
    map.set(key, idx);
    table.push(value);
  }
  return idx;
}

function parseUnitNum(str, unit) {
  if (typeof str !== 'string' || !unit || !str.endsWith(unit)) return null;
  const num = parseFloat(str.slice(0, -unit.length));
  return Number.isFinite(num) && `${num}${unit}` === str ? num : null;
}

function encodeEquipment(eq, planUnit) {
  if (!eq || typeof eq !== 'object') return null;
  if (eq.isFixed === true && Array.isArray(eq.fixed) && eq.fixed.length > 0 && eq.multiplier === 1
    && Array.isArray(eq.plates) && eq.plates.length === 0 && eq.bar && Object.keys(eq.bar).length === 0 && !eq.inferred) {
    const first = String(eq.fixed[0]);
    const m = first.match(/^-?[0-9]*\.?[0-9]+([a-z]+)$/i);
    const unit = m ? m[1] : null;
    if (unit) {
      const nums = eq.fixed.map((v) => parseUnitNum(v, unit));
      if (nums.every((n) => n !== null)) {
        return [1, unit === planUnit ? 0 : unit, nums];
      }
    }
  }
  if (eq.isFixed === false && eq.bar && typeof eq.bar === 'object' && Array.isArray(eq.plates)
    && Number.isInteger(eq.multiplier)) {
    const barKeys = Object.keys(eq.bar);
    const isInferred = eq.inferred === true && !('fixed' in eq);
    const isAttached = !eq.inferred && Array.isArray(eq.fixed) && eq.fixed.length === 0;
    if (barKeys.length === 1 && (isInferred || isAttached)) {
      const unit = barKeys[0];
      const barNum = parseUnitNum(eq.bar[unit], unit);
      if (barNum !== null) {
        const flat = [];
        let ok = true;
        for (const p of eq.plates) {
          const w = parseUnitNum(p?.weight, unit);
          if (w === null || !Number.isInteger(p?.num)) { ok = false; break; }
          flat.push(w, p.num);
        }
        if (ok) {
          return [isInferred ? 2 : 0, unit === planUnit ? 0 : unit, barNum, eq.multiplier, flat];
        }
      }
    }
  }
  return [3, eq];
}

function encodePlates(plates, setUnit) {
  const flat = [];
  for (const p of plates) {
    const w = parseUnitNum(p?.weight, setUnit);
    flat.push(w !== null ? w : p.weight, p.num);
  }
  return flat;
}

function defaultOriginalWeight(targetWeight, setUnit) {
  if (targetWeight === null) return null;
  return setUnit ? `${targetWeight}${setUnit}` : targetWeight;
}

export function encodeCompactPlan(dayPlan, { includeDetails = true, rev = null } = {}) {
  if (!dayPlan || typeof dayPlan !== 'object') return null;

  const planUnit = dayPlan.unit ?? null;
  const eq = [];
  const eqMap = new Map();
  const en = [];
  const enMap = new Map();
  const pl = [];
  const plMap = new Map();
  const pt = [];
  const ptMap = new Map();

  const encodeSet = (s, pos, defaultWarmup, loadingEq) => {
    const setUnit = s.unit ?? null;
    const targetWeight = s.targetWeight ?? null;
    let flags = 0;
    if (s.isAmrap) flags |= F_AMRAP;
    if (s.logRpe) flags |= F_LOG_RPE;
    if (s.askWeight) flags |= F_ASK_WEIGHT;
    if (s.isUnilateral) flags |= F_UNILATERAL;
    if (Boolean(s.isWarmup) !== defaultWarmup) flags |= F_FLIP_WARMUP;

    let extra = null;
    const addExtra = (k, v) => {
      if (!extra) extra = {};
      extra[k] = v;
    };

    if (s.serverIndex === pos) flags |= F_SI_POS;
    else if (s.serverIndex !== null && s.serverIndex !== undefined) addExtra('si', s.serverIndex);

    if (setUnit !== planUnit) addExtra('u', setUnit);

    const defOw = defaultOriginalWeight(targetWeight, setUnit);
    const ow = s.originalWeight !== undefined ? s.originalWeight : null;
    if (ow !== defOw) addExtra('ow', ow);

    const rest = s.restSeconds ?? null;
    const timer = s.timer ?? null;
    if (rest !== null && timer === null) flags |= F_NO_TIMER;
    else if (timer !== rest) addExtra('tm', timer);

    let ptIdx = null;
    if (Array.isArray(s.plates)) {
      if (s.plates.length === 0) {
        flags |= F_PLATES_EMPTY;
      } else {
        const flat = encodePlates(s.plates, setUnit);
        ptIdx = intern(pt, ptMap, JSON.stringify(flat), flat);
      }
    }

    let plIdx = null;
    if (targetWeight !== null || (Array.isArray(s.plates) && s.plates.length > 0)) {
      const label = formatLoadoutLabel(targetWeight, loadingEq, setUnit || 'kg', s.plates, targetWeight);
      if (label) plIdx = intern(pl, plMap, label, label);
    }

    return trimNulls([
      s.setId ?? null,
      flags,
      s.targetReps ?? null,
      targetWeight,
      rest,
      ptIdx,
      plIdx,
      s.targetRepsMax ?? null,
      s.rpe ?? s.targetRpe ?? null,
      s.setTimer ?? null,
      s.completed ?? null,
      extra,
    ]);
  };

  const x = [];
  const d = [];

  const exercises = dayPlan.exercises || [];
  const eqKeys = exercises.map((ex) => (ex.loadingEquipment ? JSON.stringify(encodeEquipment(ex.loadingEquipment, planUnit)) : null));
  const plateGrids = buildPlateGrids(exercises, eqKeys, planUnit);

  for (const [exIndex, ex] of exercises.entries()) {
    const sets = (ex.sets || []).map((s, i) => encodeSet(s, i, false, ex.loadingEquipment));
    const warmups = (ex.warmupSets || []).map((s, i) => encodeSet(s, i, true, ex.loadingEquipment));
    const exFlags = ex.hasUpdateScript ? EX_UPDATE_SCRIPT : 0;
    const enIdx = ex.equipment != null ? intern(en, enMap, ex.equipment, ex.equipment) : null;
    let eqIdx = null;
    if (ex.loadingEquipment) {
      const encodedEq = encodeEquipment(ex.loadingEquipment, planUnit);
      eqIdx = intern(eq, eqMap, JSON.stringify(encodedEq), encodedEq);
    }
    const entryId = ex.entryId ?? null;
    const exerciseId = ex.exerciseId ?? null;
    const compactExId = entryId !== null && exerciseId === entryId ? 1 : exerciseId;

    const exTuple = trimNulls([
      entryId,
      compactExId,
      ex.name ?? null,
      sets.length ? sets : null,
      warmups.length ? warmups : null,
      exFlags || null,
      enIdx,
      eqIdx,
      ex.supersetGroup ?? ex.supersetTag ?? null,
      ex.promptedVars ?? null,
      plateGrids.refs[exIndex],
    ]);
    x.push(exTuple);

    if (includeDetails) {
      const hasImageUrl = Object.prototype.hasOwnProperty.call(ex, 'imageUrl') && ex.imageUrl !== undefined;
      if (hasImageUrl) {
        d.push([ex.description ?? null, ex.notes ?? null, ex.exerciseNotes ?? null, ex.historyNotes ?? null, ex.imageUrl]);
      } else {
        const det = trimNulls([ex.description ?? null, ex.notes ?? null, ex.exerciseNotes ?? null, ex.historyNotes ?? null]);
        d.push(det.length ? det : 0);
      }
    }
  }

  const out = { v: 1 };
  if (typeof rev === 'string') out.rev = rev;
  if (planUnit !== null) out.u = planUnit;
  if (dayPlan.programId != null) out.p = dayPlan.programId;
  if (dayPlan.programName != null) out.pn = dayPlan.programName;
  if (dayPlan.dayName != null) out.dn = dayPlan.dayName;
  if (dayPlan.week != null) out.w = dayPlan.week;
  if (dayPlan.dayInWeek != null) out.diw = dayPlan.dayInWeek;
  if (dayPlan.startTime != null) out.t = dayPlan.startTime;
  if (dayPlan.isCurrent) out.c = 1;
  if (dayPlan.source && dayPlan.source !== 'WORKOUT_API') out.src = dayPlan.source;
  if (eq.length) out.eq = eq;
  if (en.length) out.en = en;
  if (pl.length) out.pl = pl;
  if (pt.length) out.pt = pt;
  if (plateGrids.grids.length) {
    out.g = plateGrids.grids;
    out.gl = plateGrids.labels;
  }
  out.x = x;
  // An empty part still says the details were sent, so the watch can tell "none" from "left out".
  if (includeDetails) out.d = d.some((item) => item !== 0) ? d : [];
  return out;
}

function decodeEquipment(entry, planUnit) {
  const kind = entry[0];
  if (kind === 3) return entry[1];
  const unit = entry[1] === 0 ? planUnit : entry[1];
  if (kind === 1) {
    return {
      bar: {},
      multiplier: 1,
      isFixed: true,
      plates: [],
      fixed: entry[2].map((w) => `${w}${unit}`),
    };
  }
  const plates = [];
  const flat = entry[4];
  for (let i = 0; i < flat.length; i += 2) {
    plates.push({ weight: `${flat[i]}${unit}`, num: flat[i + 1] });
  }
  const out = {
    bar: { [unit]: `${entry[2]}${unit}` },
    multiplier: entry[3],
    isFixed: false,
    plates,
  };
  if (kind === 2) out.inferred = true;
  else out.fixed = [];
  return out;
}

function orNull(v) {
  return v == null ? null : v;
}

export function decodeCompactPlan(compact, { includePlateLabel = false, includePlateGrid = false, units = null } = {}) {
  if (!compact || typeof compact !== 'object' || compact.v !== 1 || !Array.isArray(compact.x)) {
    return null;
  }

  const planUnit = orNull(compact.u) ?? (units || null);
  const eqTable = compact.eq ? compact.eq.map((e) => decodeEquipment(e, planUnit)) : null;
  const enTable = compact.en || null;
  const plTable = compact.pl || null;
  const ptTable = compact.pt || null;
  const details = Array.isArray(compact.d) ? compact.d : null;

  const decodeSet = (s, i, defaultWarmup) => {
    const flags = s[1] || 0;
    const extra = s[11] || null;
    const setUnit = extra && 'u' in extra ? extra.u : planUnit;
    const targetWeight = orNull(s[3]);
    const restSeconds = orNull(s[4]);
    const rpe = orNull(s[8]);
    let plates = null;
    if (flags & F_PLATES_EMPTY) {
      plates = [];
    } else if (s[5] != null && ptTable) {
      const flat = ptTable[s[5]];
      plates = [];
      for (let j = 0; j < flat.length; j += 2) {
        plates.push({
          weight: typeof flat[j] === 'number' ? `${flat[j]}${setUnit}` : flat[j],
          num: flat[j + 1],
        });
      }
    }

    const out = {
      setId: orNull(s[0]),
      serverIndex: (flags & F_SI_POS) ? i : (extra && 'si' in extra ? extra.si : null),
      index: i + 1,
      isWarmup: (flags & F_FLIP_WARMUP) ? !defaultWarmup : defaultWarmup,
      targetReps: orNull(s[2]),
      targetRepsMax: orNull(s[7]),
      isAmrap: Boolean(flags & F_AMRAP),
      targetWeight,
      originalWeight: extra && 'ow' in extra ? extra.ow : defaultOriginalWeight(targetWeight, setUnit),
      unit: setUnit,
      plates,
      rpe,
      targetRpe: rpe,
      logRpe: Boolean(flags & F_LOG_RPE),
      askWeight: Boolean(flags & F_ASK_WEIGHT),
      isUnilateral: Boolean(flags & F_UNILATERAL),
      restSeconds,
      timer: extra && 'tm' in extra ? extra.tm : ((flags & F_NO_TIMER) ? null : restSeconds),
      setTimer: orNull(s[9]),
      completed: orNull(s[10]),
    };
    if (includePlateLabel) {
      out.plateLabel = s[6] != null && plTable ? plTable[s[6]] : null;
    }
    return out;
  };

  const exercises = compact.x.map((e, i) => {
    const entryId = orNull(e[0]);
    const exerciseId = e[1] === 1 ? entryId : orNull(e[1]);
    const exFlags = e[5] || 0;
    const superset = orNull(e[8]);
    const det = details && Array.isArray(details[i]) ? details[i] : null;
    const warmupRaw = Array.isArray(e[4]) ? e[4] : [];
    const setsRaw = Array.isArray(e[3]) ? e[3] : [];

    const ex = {
      index: i + 1,
      id: entryId || `ex-${i + 1}`,
      entryId,
      exerciseId,
      name: e[2] || `Exercise ${i + 1}`,
      equipment: e[6] != null && enTable ? enTable[e[6]] : null,
      loadingEquipment: e[7] != null && eqTable ? eqTable[e[7]] : null,
      supersetGroup: superset,
      supersetTag: superset,
      notes: det ? orNull(det[1]) : null,
      exerciseNotes: det ? orNull(det[2]) : null,
      historyNotes: det ? orNull(det[3]) : null,
      description: det ? orNull(det[0]) : null,
      hasUpdateScript: Boolean(exFlags & EX_UPDATE_SCRIPT),
      promptedVars: orNull(e[9]),
      warmupSets: warmupRaw.map((s, idx) => decodeSet(s, idx, true)),
      sets: setsRaw.map((s, idx) => decodeSet(s, idx, false)),
    };
    if (det && det.length > 4) ex.imageUrl = det[4];
    if (includePlateGrid && e[10]) ex.plateGrids = e[10];
    return ex;
  });

  const plan = {
    programId: orNull(compact.p),
    programName: orNull(compact.pn),
    dayName: orNull(compact.dn),
    week: orNull(compact.w),
    dayInWeek: orNull(compact.diw),
    startTime: orNull(compact.t),
    isCurrent: compact.c === 1,
    unit: planUnit,
    source: compact.src || 'WORKOUT_API',
    exercises,
  };
  // Kept as received: the watch looks a weight up by index and never expands a grid.
  if (includePlateGrid && compact.g) {
    plan.plateGrids = compact.g;
    plan.plateLabels = compact.gl;
  }
  return plan;
}

export const PHONE_UPDATE_REQUIRED_CODE = 'PHONE_UPDATE_REQUIRED';
export const PHONE_UPDATE_REQUIRED_MESSAGE = 'Update Lifto on phone';

export function createPhoneUpdateError() {
  const err = new Error(PHONE_UPDATE_REQUIRED_MESSAGE);
  err.code = PHONE_UPDATE_REQUIRED_CODE;
  return err;
}

const COMPACT_REQUESTS = ['GET_WORKOUT_CURRENT', 'GET_WORKOUT_NEXT', 'START_WORKOUT'];

// The opt-in lives in the transport, so the controller is the same for a phone that asks for raw workouts.
export function withCompactAccept(type, payload) {
  return COMPACT_REQUESTS.includes(type) ? { ...payload, accept: 1 } : payload;
}

export function createCompactPlanAdapter({ getUnits = null, includePlateLabel = true, includePlateGrid = true } = {}) {
  return {
    read(replyPayload) {
      if (replyPayload && Object.prototype.hasOwnProperty.call(replyPayload, 'plan')) return replyPayload.plan;
      // No workout is no workout in either form: the browse path must go on, an update is not needed.
      if (replyPayload && replyPayload.workout === null) return null;
      throw createPhoneUpdateError();
    },
    runnable(snapshot) {
      return Boolean(snapshot && snapshot.v === 1 && Array.isArray(snapshot.x) && snapshot.x.length > 0);
    },
    startTime(snapshot) {
      return snapshot && Number.isFinite(snapshot.t) ? snapshot.t : null;
    },
    programId(snapshot) {
      return snapshot?.p ?? null;
    },
    // A plan sent without its details part can only borrow them from the plan the watch holds.
    complete(snapshot) {
      return Boolean(snapshot) && Array.isArray(snapshot.d);
    },
    signature(_replyPayload, snapshot) {
      return typeof snapshot?.rev === 'string' && snapshot.rev ? snapshot.rev : null;
    },
    dayPlan(snapshot, options = {}) {
      const units = (typeof getUnits === 'function' ? getUnits() : null) || options.units || null;
      return decodeCompactPlan(snapshot, { includePlateLabel, includePlateGrid, units });
    },
  };
}
