import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { mock } from 'node:test';
import { createWorkoutDetailsLoader } from '../app-side/workout-details.js';
import { createWorkoutService } from '../app-side/workout-service.js';
import { createMessage, MESSAGE_TYPES } from '../shared/protocol.js';
import { parseLiftohistoryRecord } from '../shared/liftohistory.js';
import { buildApiWorkout, createFakeCloud, flush } from './helpers/phone-harness.js';

registerHooks({
  resolve: (specifier, context, next) => specifier === '@zeppos/zml/base-side'
    ? { url: 'data:text/javascript,export const BaseSideService = (side) => side;', shortCircuit: true }
    : next(specifier, context),
});

// The real side service without an API key. A new copy of the module is a restarted service.
let restarts = 0;
async function bootWithoutKey(store) {
  globalThis.settings = { settingsStorage: {
    getItem: (key) => store.get(key), setItem: (key, value) => store.set(key, value), removeItem: (key) => store.delete(key),
  } };
  let side;
  globalThis.AppSideService = (service) => { side = service; };
  await import(`../app-side/index.js?restart=${restarts += 1}`);
  Object.assign(side, { download() {}, convert() {}, sendFile() {} });
  side.onInit();
  const ask = (type, payload = {}) => new Promise((resolve, reject) => {
    side.onRequest(createMessage({ type, payload }), (error, reply) => (error ? reject(error) : resolve(reply)));
  });
  return { side, ask };
}

test('without an API key the phone never confirms a set or a finish of a real workout', async () => {
  const { ask } = await bootWithoutKey(new Map());
  const set = { entryId: 'live1-entry-1', setId: 'live1-entry-1-work-1', completed: { reps: 5, weight: '60kg' } };
  for (const reply of [
    await ask(MESSAGE_TYPES.SYNC_WORKOUT_SETS, { sets: [set] }),
    await ask(MESSAGE_TYPES.FINISH_WORKOUT, { startTime: 1000, endTime: 2000 }),
  ]) {
    assert.equal(reply.type, MESSAGE_TYPES.ERROR);
    assert.equal(reply.payload.code, 'API_FAILED', 'the watch keeps retrying this code and its journal');
  }
});

test('a demo workout survives a setting change and finishes after a service restart', async () => {
  const store = new Map();
  const { side, ask } = await bootWithoutKey(store);
  await ask(MESSAGE_TYPES.START_WORKOUT, { startTime: 1000 });
  side.onSettingsChange({ key: 'showPlateBreakdown' });
  const current = await ask(MESSAGE_TYPES.GET_WORKOUT_CURRENT);
  assert.equal(current.payload.workout?.startTime, 1000);

  const restarted = await bootWithoutKey(store);
  const setId = current.payload.workout.entries[0].sets[0].setId;
  const synced = await restarted.ask(MESSAGE_TYPES.SYNC_WORKOUT_SETS, { sets: [{ setId, completed: { reps: 5 } }] });
  assert.equal(synced.type, MESSAGE_TYPES.SYNC_WORKOUT_SETS_RESULT);
  const finished = await restarted.ask(MESSAGE_TYPES.FINISH_WORKOUT, { startTime: 1000, endTime: 2000 });
  assert.equal(finished.type, MESSAGE_TYPES.FINISH_WORKOUT_RESULT);
});

test('one settings call that never answers delays the plan 3 s and does not block the next requests', async (t) => {
  const cloud = createFakeCloud(buildApiWorkout([[0, 3]]));
  await cloud.client.startRunningWorkout({ startTime: 1 });
  let calls = 0;
  const service = createWorkoutService({
    catalogService: null,
    client: { ...cloud.client, getSettings: () => { calls += 1; return calls === 1 ? new Promise(() => {}) : Promise.resolve({ units: 'kg' }); } },
  });
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  let settled = false;
  const plan = service.getCurrentWorkout({ compact: true }).then((reply) => { settled = true; return reply; });
  const settings = assert.rejects(service.getSettings(), { code: 'NETWORK' });
  await flush();
  mock.timers.tick(3000);
  await flush();
  assert.equal(settled, true, 'the plan falls back to the unit of its sets');
  await plan;
  mock.timers.tick(12_000);
  await settings;
  assert.equal((await service.getSettings()).units, 'kg');
  assert.equal(calls, 2);
});

test('a history header keeps " / " inside a quoted program or day name', () => {
  const header = '2026-12-20T10:00:00Z / program: "Push / Pull" / dayName: "Upper / Push" / week: 1 / dayInWeek: 2 / exercises: {\n}';
  const record = parseLiftohistoryRecord(header);
  assert.equal(record.programName, 'Push / Pull');
  assert.equal(record.dayName, 'Upper / Push');
  assert.equal(record.week, 1);
  assert.equal(record.dayInWeek, 2);
});

test('past notes match an equipment id and a custom name with a comma', async () => {
  for (const [name, equipment, logged] of [
    ['Squat', 'barbell', 'Squat, Barbell'],
    ['Leg Press', 'leverageMachine', 'Leg Press, Leverage Machine'],
    ['Romanian Deadlift, Barebell', null, 'Romanian Deadlift, Barebell'],
  ]) {
    const enrich = createWorkoutDetailsLoader({ client: {
      listExerciseData: async () => [],
      listHistory: async () => ({ records: [{ text: `2026-12-20T10:00:00Z / program: "P" / exercises: {\n// belt too loose\n${logged} / 1x5 20kg\n}` }] }),
    } });
    const { workout } = await enrich({ workout: { entries: [{ entryId: 'e', exerciseId: 'x', name, equipment }] } });
    assert.match(workout.entries[0].historyNotes, /belt too loose/, logged);
  }
});
