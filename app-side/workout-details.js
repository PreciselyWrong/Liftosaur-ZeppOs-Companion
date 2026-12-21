import { parseLiftohistoryRecord } from '../shared/liftohistory.js';
import { normalizeName } from '../shared/name.js';
import { withRequestTimeout } from '../shared/request-timeout.js';
import { resolveEquipmentId } from '../shared/weight-rounding.js';

function cachedSource(load, now, timeout) {
  let pending = null, pendingKey = undefined, value, expiresAt = -Infinity, pinned = null, gen = 0;
  const get = (startTime = null) => {
    const run = Number.isFinite(startTime);
    const key = run ? startTime : null;
    if (run && pinned !== null && pinned !== startTime) { expiresAt = -Infinity; pinned = null; }
    if (value !== undefined && (run ? (pinned === startTime || now() < expiresAt) : now() < expiresAt)) {
      if (run) pinned = startTime;
      return Promise.resolve(value);
    }
    if (pending && pendingKey === key) return pending;
    const reqGen = ++gen;
    const req = withRequestTimeout(Promise.resolve().then(load), timeout).then((res) => {
      if (reqGen === gen) {
        value = res;
        expiresAt = now() + 120000;
        if (run) pinned = startTime;
      }
      return res;
    }).finally(() => {
      if (pending === req) {
        pending = null;
        pendingKey = undefined;
      }
    });
    pending = req;
    pendingKey = key;
    return req;
  };
  get.pin = (t) => { if (value !== undefined && Number.isFinite(t) && pinned === null && now() < expiresAt) pinned = t; };
  get.invalidate = () => { gen += 1; value = undefined; expiresAt = -Infinity; pinned = null; pending = null; pendingKey = undefined; };
  return get;
}

function exerciseNotes(data, entry) {
  if (!entry.exerciseId) return '';
  const matches = data.filter((item) => item?.key === entry.exerciseId);
  return matches.length === 1 && typeof matches[0].notes === 'string' ? matches[0].notes.trim() : '';
}

// The API names equipment by id ("leverageMachine"), the history by label ("Leverage Machine").
const equipmentKey = (equipmentName) => normalizeName(resolveEquipmentId({ equipmentName }));

function historyNotes(records, entry) {
  const name = normalizeName(entry.name);
  const equipment = equipmentKey(entry.equipment);
  // A comma in a custom exercise name reads as equipment in the history, so its full name is compared too.
  const isSameExercise = (exercise) =>
    (normalizeName(exercise.name) === name && equipmentKey(exercise.equipment) === equipment)
    || (!equipment && name.includes(',') && normalizeName(exercise.fullName) === name);
  if (!name) return '';
  const seen = new Set();
  const lines = [];
  for (const record of records) {
    for (const exercise of record.exercises) {
      const note = exercise.note?.trim();
      if (!note || seen.has(note) || !isSameExercise(exercise)) continue;
      seen.add(note);
      lines.push(`- ${record.date.slice(0, 10)}: ${note}`);
      if (lines.length === 3) return `Past sessions\n${lines.join('\n')}`;
    }
  }
  return lines.length ? `Past sessions\n${lines.join('\n')}` : '';
}

export function createWorkoutDetailsLoader({ client, now = Date.now, setTimer, clearTimer }) {
  const timeout = { timeoutMs: 3000, setTimer, clearTimer };
  const loadExercises = cachedSource(async () => {
    const data = await client.listExerciseData();
    if (!Array.isArray(data)) throw new Error('Invalid exercise details');
    return data;
  }, now, timeout);
  const loadHistory = cachedSource(async () => {
    const data = await client.listHistory({ limit: 20 });
    if (!Array.isArray(data?.records)) throw new Error('Invalid workout history');
    return data.records.slice(0, 20)
      .map((record) => parseLiftohistoryRecord(record?.text))
      .filter((record) => record && typeof record.date === 'string' && Number.isFinite(Date.parse(record.date)))
      .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  }, now, timeout);

  const enrich = async (result) => {
    const entries = result?.workout?.entries;
    if (!Array.isArray(entries) || !entries.length) return result;
    const startTime = result?.workout?.startTime ?? null;
    const [exercises, history] = await Promise.all([
      loadExercises(startTime).catch(() => null),
      loadHistory(startTime).catch(() => null),
    ]);
    return {
      ...result,
      workout: {
        ...result.workout,
        entries: entries.map((entry) => ({
          ...entry,
          exerciseNotes: exercises !== null ? exerciseNotes(exercises, entry) : null,
          historyNotes: history !== null ? historyNotes(history, entry) : null,
        })),
      },
    };
  };
  enrich.loadExercises = loadExercises;
  enrich.pinWorkout = (startTime) => {
    loadExercises.pin(startTime);
    loadHistory.pin(startTime);
  };
  enrich.invalidate = () => {
    loadExercises.invalidate();
    loadHistory.invalidate();
  };
  return enrich;
}
