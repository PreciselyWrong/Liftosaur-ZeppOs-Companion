/**
 * Stateless Workout Service.
 *
 * Side Service may be destroyed between operations. This service delegates
 * catalog operations to the catalog service and workout runtime operations
 * directly to the Liftosaur API client. Read responses also carry exercise
 * customizations and recent session comments for the watch details screen.
 * It performs no workout guessing, write retry, or conflict resolution. The settings
 * response also carries the phone-owned display preference used by the watch.
 * Workout replies carry the gym equipment of each plate-loaded or fixed-weight
 * exercise, so the watch can break down a weight the lifter edits.
 */

import { createWorkoutDetailsLoader } from './workout-details.js';
import { normalizeGetReadySeconds } from '../shared/timed-settings.js';
import { normalizeExerciseImages } from '../shared/exercise-images.js';
import { normalizeWorkoutDisplaySettings } from '../shared/workout-display-settings.js';
import { watchOptionsReply } from '../shared/watch-options.js';
import { normalizeScreenOnDuration } from '../shared/screen-on.js';
import { parseWeightString, resolveEquipmentId } from '../shared/weight-rounding.js';
import { withRequestTimeout } from '../shared/request-timeout.js';
import { workoutSignature } from '../shared/protocol.js';
import { workoutToDayPlan } from '../shared/workout-api-plan.js';
import { encodeCompactPlan } from '../shared/compact-plan.js';

const LOADED_TYPES = ['plates', 'fixed'];
const PRE_START_EQUIPMENT_TTL_MS = 120000;
// Below the 20 s the watch waits for a reply, so a lost call fails there and frees the shared request.
const REMOTE_SETTINGS_TIMEOUT_MS = 15000;
const ACCOUNT_UNITS_TIMEOUT_MS = 3000;

function entrySequenceKey(workout) {
  if (!Array.isArray(workout?.entries)) return null;
  return JSON.stringify(workout.entries.map((e) => [e?.entryId ?? null, e?.exerciseId ?? null]));
}

function round5(value) {
  return Math.round(value * 100000) / 100000;
}

function entryLoading(entry) {
  for (const set of [...(entry.warmupSets || []), ...(entry.sets || [])]) {
    const loading = set?.loading;
    if (LOADED_TYPES.includes(loading?.instruction?.type) && typeof loading.unit === 'string') return loading;
  }
  return null;
}

function weightsIn(values, unit) {
  return (values || [])
    .map((value) => parseWeightString(value, unit))
    .filter((parsed) => parsed && parsed.unit === unit && parsed.value > 0)
    .map((parsed) => round5(parsed.value));
}

/**
 * The part of one `GET /gyms/:id/equipment` item the watch needs, in the
 * workout's unit only, or null when it does not match how the server loads the
 * set. The flat `bar`, `multiplier`, `plates` and `fixed` fields are the
 * documented view derived from `setup`; a fixed setup's plain `values` are
 * added because a custom fixed equipment may list its weights only there.
 */
function compactEquipment(item, loading) {
  if (!item || item.isDeleted) return null;
  const unit = loading.unit.trim().toLowerCase() === 'lbs' ? 'lb' : loading.unit.trim().toLowerCase();
  const { instruction } = loading;

  if (instruction.type === 'fixed') {
    if (!item.isFixed) return null;
    const setupValues = item.setup?.type === 'fixed' && item.setup.unit === unit && Array.isArray(item.setup.values)
      ? item.setup.values.map((value) => `${value}${unit}`)
      : [];
    const fixed = [...new Set(weightsIn([...(item.fixed || []), ...setupValues], unit))].sort((a, b) => a - b);
    return fixed.length ? { unit, fixed } : null;
  }

  const sides = item.multiplier || 1;
  const bar = parseWeightString(item.bar?.[unit], unit);
  if (item.isFixed || !bar || bar.unit !== unit || sides !== instruction.sides) return null;
  const plates = (item.plates || [])
    .map((plate) => [weightsIn([plate?.weight], unit)[0], Number(plate?.num)])
    .filter(([weight, num]) => weight && Number.isInteger(num) && num > 0)
    .sort((a, b) => b[0] - a[0]);
  return { unit, bar: round5(bar.value), sides, plates };
}

/**
 * Adds `gymEquipment` (deduplicated compact equipment) to the workout and the
 * index into it to each loaded entry. Entries it cannot vouch for are left
 * alone, so the watch falls back to the plates the server proposed.
 */
export function attachGymEquipment(workout, { currentGymId = null, equipment = [], exerciseData = [] } = {}) {
  if (!Array.isArray(workout?.entries)) return workout;
  const byId = new Map(equipment.filter((item) => item?.id).map((item) => [item.id, item]));
  const table = [];
  const indexByKey = new Map();
  const entries = workout.entries.map((entry) => {
    const loading = entryLoading(entry);
    if (!loading) return entry;
    const data = exerciseData.find((item) => item?.key === entry.exerciseId) || null;
    const id = (data ? resolveEquipmentId({ exerciseData: data, currentGymId }) : null)
      || entry.equipment
      || resolveEquipmentId({ exerciseKey: entry.exerciseId });
    const compact = compactEquipment(byId.get(id), loading);
    if (!compact) return entry;
    const key = JSON.stringify(compact);
    if (!indexByKey.has(key)) {
      indexByKey.set(key, table.length);
      table.push(compact);
    }
    return { ...entry, gymEquipment: indexByKey.get(key) };
  });
  return table.length ? { ...workout, gymEquipment: table, entries } : workout;
}

/**
 * Reads the account's equipment once per running workout: a new start time
 * reads it again, every other reply reuses it. Failed or incomplete lookups
 * are never cached so the next full reply retries, and pre-start lookups
 * expire quickly so equipment read long before start is refetched.
 */
function createGymEquipmentLoader({ client, loadExercises = null, now = Date.now, timeoutMs = 3000, setTimer, clearTimer }) {
  let cached = null;
  let inFlight = null;
  let gen = 0;

  async function fetchSource(startTime) {
    if (typeof client?.listGyms !== 'function' || typeof client.listEquipment !== 'function') return null;
    const { currentGymId } = await client.listGyms();
    if (!currentGymId) return null;
    const hasExerciseDataEndpoint = typeof client.listExerciseData === 'function';
    let exerciseDataFailed = false;
    const [equipment, exerciseData] = await Promise.all([
      client.listEquipment(currentGymId),
      hasExerciseDataEndpoint
        ? (loadExercises ? loadExercises(startTime) : client.listExerciseData()).catch(() => {
            exerciseDataFailed = true;
            return [];
          })
        : [],
    ]);
    const list = Array.isArray(equipment) ? equipment : [];
    const source = {
      currentGymId,
      equipment: list,
      exerciseData: Array.isArray(exerciseData) ? exerciseData : [],
    };
    return { source, cacheable: list.length > 0 && !exerciseDataFailed };
  }

  const attach = async (result) => {
    const workout = result?.workout;
    if (!Array.isArray(workout?.entries) || !workout.entries.some(entryLoading)) return result;
    const startTime = Number.isFinite(workout.startTime) ? workout.startTime : null;

    if (cached) {
      if (startTime !== null) {
        if (cached.loadedFor === startTime) {
          return { ...result, workout: attachGymEquipment(workout, cached.source) };
        }
        if (cached.loadedFor === null && now() < cached.expiresAt) {
          cached.loadedFor = startTime;
          cached.expiresAt = Infinity;
          return { ...result, workout: attachGymEquipment(workout, cached.source) };
        }
      } else if (cached.loadedFor === null && now() < cached.expiresAt) {
        return { ...result, workout: attachGymEquipment(workout, cached.source) };
      }
    }

    let entry = inFlight && inFlight.startTime === startTime ? inFlight : null;
    if (!entry) {
      const reqGen = ++gen;
      const promise = withRequestTimeout(Promise.resolve().then(() => fetchSource(startTime)), { timeoutMs, setTimer, clearTimer })
        .catch(() => null);
      entry = { startTime, gen: reqGen, promise };
      inFlight = entry;
    }

    const outcome = await entry.promise;
    if (inFlight === entry) inFlight = null;
    if (outcome && outcome.cacheable && entry.gen === gen) {
      cached = {
        source: outcome.source,
        loadedFor: startTime,
        expiresAt: startTime === null ? now() + PRE_START_EQUIPMENT_TTL_MS : Infinity,
      };
    }
    return outcome?.source ? { ...result, workout: attachGymEquipment(workout, outcome.source) } : result;
  };
  attach.invalidate = () => {
    gen += 1;
    cached = null;
    inFlight = null;
  };
  return attach;
}

function pick(src, keys, test, out = {}) {
  for (const k of keys.split(' ')) {
    const v = src[k];
    if (test ? test(v) : v !== undefined) out[k] = v;
  }
  return out;
}

const notNull = (v) => v != null;
const isPosArr = (v) => Array.isArray(v) && v.length > 0;

function projectSet(s, isWarmup, mode, keepLoading) {
  if (!s) return {};
  if (mode === 2) {
    const o = { setId: s.setId != null ? s.setId : null };
    if (s.index !== undefined) o.index = s.index;
    return o;
  }
  const o = pick(s, 'setId index');
  if (s.isWarmup !== undefined && Boolean(s.isWarmup) !== isWarmup) o.isWarmup = Boolean(s.isWarmup);
  pick(s, 'reps minReps', Number.isFinite, o);
  pick(s, 'weight setTimer rpe', notNull, o);
  if (Number.isFinite(s.timer)) o.timer = s.timer;
  else if (Number.isFinite(s.restSeconds)) o.restSeconds = s.restSeconds;
  for (const k of 'isAmrap logRpe askWeight isUnilateral'.split(' ')) if (s[k]) o[k] = true;
  if (isPosArr(s.plates)) o.plates = s.plates;
  // The watch only reads set.loading to infer plate equipment when gymEquipment is absent.
  const l = s.loading;
  if (keepLoading && l && l.exact === true && l.instruction && l.instruction.type === 'plates') o.loading = l;
  if (s.completed != null) o.completed = pick(s.completed, 'reps repsLeft weight rpe setTimer setTimerLeft userVars');
  return o;
}

/**
 * Strips raw API fields the watch never reads and omits default falsy/null set flags.
 * mode: 0 = full initial load, 1 = same-workout refresh (omits preserved metadata), 2 = START_WORKOUT IDs only.
 */
export function projectWorkout(w, mode = 0) {
  if (!w || !Array.isArray(w.entries)) return w;
  const o = mode === 2
    ? pick(w, 'startTime programId')
    : pick(w, 'programId programName dayName startTime');
  if (w.dayData) o.dayData = { week: w.dayData.week, dayInWeek: w.dayData.dayInWeek };
  if (!mode && w.gymEquipment !== undefined) o.gymEquipment = w.gymEquipment;
  o.entries = w.entries.map((e) => {
    if (!e) return mode === 2 ? { entryId: null, warmupSets: [], sets: [] } : {};
    const p = mode === 2
      ? pick(e, 'exerciseId imageUrl', null, { entryId: e.entryId != null ? e.entryId : null })
      : pick(e, 'entryId exerciseId name equipment');
    if (e.superset != null) p.superset = e.superset;
    if (mode !== 2) {
      if (e.hasUpdateScript) p.hasUpdateScript = true;
      if (isPosArr(e.promptedVars)) p.promptedVars = e.promptedVars;
      if (mode === 1) {
        if (typeof e.notes === 'string') p.notes = e.notes;
        else if (e.notes === null) p.notes = '';
      } else {
        pick(e, 'gymEquipment imageUrl', null, p);
        pick(e, 'description exerciseNotes historyNotes', notNull, p);
        if (e.notes != null && (typeof e.notes !== 'string' || typeof e.exerciseNotes !== 'string' || e.notes.trim() !== e.exerciseNotes.trim())) p.notes = e.notes;
      }
    }
    const keep = !mode && e.gymEquipment === undefined;
    p.warmupSets = (e.warmupSets || []).map((s) => projectSet(s, true, mode, keep));
    p.sets = (e.sets || []).map((s) => projectSet(s, false, mode, keep));
    return p;
  });
  return o;
}

const REMOTE_SETTINGS_TTL_MS = 600000;
const MAX_SENT_REVISIONS = 8;

export function createWorkoutService({ client, catalogService, getLocalSettings = null, now = Date.now } = {}) {
  const enrichDetails = createWorkoutDetailsLoader({ client, now });
  const attachEquipment = createGymEquipmentLoader({ client, loadExercises: enrichDetails.loadExercises, now });
  let remoteSettings = null, remoteSettingsExp = -Infinity, remoteSettingsReq = null, settingsGen = 0;
  let lastFullNextSeq = null;
  let lastFull = null;
  let lastCompactNext = null;
  // What each compact plan sent held: the watch names the revision it applied, and only a revision
  // that matches the entries and details of the plan now being sent proves it can do without them.
  const sentRevisions = new Map();

  function clearRemoteSettings() {
    settingsGen += 1;
    remoteSettings = null;
    remoteSettingsExp = -Infinity;
    remoteSettingsReq = null;
  }

  function clearCaches() {
    enrichDetails.invalidate();
    attachEquipment.invalidate();
    clearRemoteSettings();
    lastFullNextSeq = null;
    lastFull = null;
    lastCompactNext = null;
    sentRevisions.clear();
  }

  function rememberRevision(rev, startTime, seq, detailsHash) {
    if (!Number.isFinite(startTime) || seq === null) return;
    sentRevisions.delete(rev);
    sentRevisions.set(rev, { startTime, seq, detailsHash });
    if (sentRevisions.size > MAX_SENT_REVISIONS) sentRevisions.delete(sentRevisions.keys().next().value);
  }

  // The account unit wins over the unit of the first weighted set, as when the watch mapped raw workouts.
  async function accountUnits() {
    try {
      const settings = await withRequestTimeout(loadRemoteSettings(), { timeoutMs: ACCOUNT_UNITS_TIMEOUT_MS });
      return settings && settings.units ? settings.units : null;
    } catch {
      // The plan then takes the unit of its own sets; the watch gets its settings with its own request.
      return null;
    }
  }

  async function buildCompact(workout, isCurrent) {
    const plan = encodeCompactPlan(workoutToDayPlan(workout, { isCurrent, units: await accountUnits() }));
    const rev = workoutSignature(plan);
    const detailsHash = workoutSignature(plan.d || null);
    plan.rev = rev;
    return { plan, rev, detailsHash };
  }

  function loadRemoteSettings() {
    if (remoteSettings && now() < remoteSettingsExp) return Promise.resolve(remoteSettings);
    if (remoteSettingsReq) return remoteSettingsReq;
    const reqGen = settingsGen;
    const req = withRequestTimeout(Promise.resolve().then(() => client.getSettings()), {
      timeoutMs: REMOTE_SETTINGS_TIMEOUT_MS,
    }).then((res) => {
      if (reqGen === settingsGen) {
        remoteSettings = res;
        remoteSettingsExp = now() + REMOTE_SETTINGS_TTL_MS;
      }
      return res;
    }).finally(() => {
      if (remoteSettingsReq === req) remoteSettingsReq = null;
    });
    remoteSettingsReq = req;
    return req;
  }

  const withProjection = (res, mode) => (res && res.workout ? { ...res, workout: projectWorkout(res.workout, mode) } : res);

  return {
    get mode() { return (catalogService && catalogService.mode) || 'CLOUD'; },
    listPrograms: () => catalogService.listPrograms(),
    getProgramOutline: (programId) => catalogService.getProgramOutline(programId),
    async getNextWorkout(selection, options) {
      const full = await attachEquipment(await enrichDetails(await client.getNextWorkout(selection)));
      const w = full?.workout;
      const seq = w ? entrySequenceKey(w) : null;
      if (options?.compact) {
        if (!w) {
          lastCompactNext = null;
          return { plan: null };
        }
        const { plan, detailsHash } = await buildCompact(w, false);
        lastCompactNext = seq !== null ? { seq, detailsHash } : null;
        return { plan };
      }
      lastFullNextSeq = seq;
      return withProjection(full, 0);
    },
    async getCurrentWorkout(options) {
      const raw = await client.getCurrentWorkout();
      const w = raw && raw.workout;
      const seq = entrySequenceKey(w);
      if (options?.compact) {
        if (!w) return { plan: null };
        const full = await attachEquipment(await enrichDetails(raw));
        const fw = full.workout;
        const fullSeq = entrySequenceKey(fw);
        const { plan, rev, detailsHash } = await buildCompact(fw, true);
        if (options.includeSignature && typeof options.signature === 'string' && options.signature === rev) {
          return { unchanged: true };
        }
        const applied = sentRevisions.get(options.signature);
        const canOmitDetails = Boolean(
          Number.isFinite(options.knownStartTime)
          && fw.startTime === options.knownStartTime
          && fullSeq !== null
          && applied
          && applied.startTime === fw.startTime
          && applied.seq === fullSeq
          && applied.detailsHash === detailsHash
        );
        rememberRevision(rev, fw.startTime, fullSeq, detailsHash);
        if (canOmitDetails) delete plan.d;
        return { plan };
      }
      const canSlim = Boolean(
        options
        && Number.isFinite(options.knownStartTime)
        && w
        && w.startTime === options.knownStartTime
        && seq !== null
        && lastFull
        && lastFull.startTime === w.startTime
        && lastFull.seq === seq
      );
      const includeSignature = Boolean(options?.includeSignature && w && seq !== null && Number.isFinite(w.startTime));
      if (canSlim) {
        const slim = projectWorkout(w, 1);
        if (includeSignature) {
          const signature = workoutSignature(slim);
          if (typeof options.signature === 'string' && options.signature === signature) {
            return { unchanged: true };
          }
          return { ...raw, workout: slim, signature };
        }
        return { ...raw, workout: slim };
      }
      const signature = includeSignature ? workoutSignature(projectWorkout(w, 1)) : null;
      const full = await attachEquipment(await enrichDetails(raw));
      if (full?.workout && Number.isFinite(full.workout.startTime)) {
        const fullSeq = entrySequenceKey(full.workout);
        if (fullSeq !== null) lastFull = { startTime: full.workout.startTime, seq: fullSeq };
      }
      const projected = withProjection(full, 0);
      return signature !== null ? { ...projected, signature } : projected;
    },
    async startWorkout(payload, options) {
      clearRemoteSettings();
      const raw = await client.startRunningWorkout(payload);
      if (options?.compact) {
        const w = raw && raw.workout;
        if (!w) {
          lastCompactNext = null;
          return { plan: null };
        }
        enrichDetails.pinWorkout(w.startTime);
        const full = await attachEquipment(await enrichDetails(raw));
        const fw = full.workout;
        const seq = entrySequenceKey(fw);
        const { plan, rev, detailsHash } = await buildCompact(fw, true);
        const sameAsNext = Boolean(
          Number.isFinite(fw.startTime)
          && seq !== null
          && lastCompactNext
          && lastCompactNext.seq === seq
          && lastCompactNext.detailsHash === detailsHash
        );
        lastCompactNext = null;
        rememberRevision(rev, fw.startTime, seq, detailsHash);
        if (sameAsNext) delete plan.d;
        return { plan };
      }
      const res = await attachEquipment(raw);
      const w = res && res.workout;
      if (w) {
        enrichDetails.pinWorkout(w.startTime);
        const seq = entrySequenceKey(w);
        if (Number.isFinite(w.startTime) && seq !== null && seq === lastFullNextSeq) {
          lastFull = { startTime: w.startTime, seq };
        } else {
          lastFull = null;
        }
        lastFullNextSeq = null;
      }
      return res;
    },
    syncWorkoutSets: (sets) => client.logWorkoutSets(sets),
    async finishWorkout(payload) {
      const res = await client.finishRunningWorkout(payload);
      clearCaches();
      return res;
    },
    async discardWorkout(startTime) {
      const res = await client.discardCurrentWorkout(startTime);
      clearCaches();
      return res;
    },
    async getSettings() {
      const remote = await loadRemoteSettings();
      const local = typeof getLocalSettings === 'function' ? getLocalSettings() : null;
      return {
        ...remote,
        screenOnDuration: normalizeScreenOnDuration(local?.screenOnDuration),
        getReadySeconds: normalizeGetReadySeconds(local?.getReadySeconds),
        exerciseImages: normalizeExerciseImages(local?.exerciseImages),
        ...normalizeWorkoutDisplaySettings(local),
        ...watchOptionsReply(local),
      };
    },
  };
}
