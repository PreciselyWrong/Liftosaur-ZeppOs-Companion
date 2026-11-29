import assert from 'node:assert/strict';
import test from 'node:test';
import { createMessage, MESSAGE_TYPES } from '../shared/protocol.js';
import { createSideRouter } from '../app-side/router.js';
import { createWorkoutService } from '../app-side/workout-service.js';
import { createWorkoutController, defaultDirectSync, SYNC_STATUS_CODES } from '../shared/workout-controller.js';
import { createSessionStore, createMemoryStorageAdapter } from '../shared/session-storage.js';
import { workoutToDayPlan } from '../shared/workout-api-plan.js';
import * as compactPlan from '../shared/compact-plan.js';
import { createFakeCloud } from './helpers/phone-harness.js';

const BARBELL = {
  id: 'barbell', bar: { kg: '20kg' }, multiplier: 2, isFixed: false, fixed: [],
  plates: [{ weight: '20kg', num: 4 }, { weight: '10kg', num: 4 }, { weight: '5kg', num: 4 }, { weight: '2.5kg', num: 4 }],
};

const set = (setId, reps, weight, extra = {}) => ({
  setId, index: 0, isWarmup: false, reps, minReps: null, weight, plates: null, rpe: null, logRpe: false, askWeight: false,
  isUnilateral: false, timer: 90, setTimer: null, completed: null, ...extra,
});

const entry = (id, name, sets) => ({
  entryId: id, exerciseId: id, name, equipment: 'barbell', superset: null,
  notes: `${name} note`, exerciseNotes: `${name} exnote`, historyNotes: `${name} hist`,
  description: `${name} desc`, imageUrl: `https://img/${id}.png`, warmupSets: [], sets,
});

const template = () => ({
  programId: 'p1', programName: 'P', dayName: 'D', dayData: { week: 1, dayInWeek: 1 },
  entries: [
    entry('bench', 'Bench', [set('b1', 5, '80kg'), set('b2', 5, '80kg')]),
    entry('row', 'Row', [set('r1', 10, '60kg'), set('r2', 10, '60kg')]),
  ],
});

const START = 1_700_000_000_000;
const policy = {
  beginPoll: () => true, markSuccess() {}, markFailure() {}, markAuthoritativeResponse() {}, request() {},
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 2));

// The bluetooth link: every message crosses as JSON, and a reply can be lost after the phone handled it.
function phone({ tpl = template(), running = true, units = 'kg' } = {}) {
  let clock = START;
  const cloud = createFakeCloud(structuredClone(tpl), { account: { currentGymId: 'g', equipment: [BARBELL], exerciseData: [] } });
  cloud.client.getSettings = async () => ({ units });
  if (running) cloud.setCurrent({ ...structuredClone(tpl), startTime: START });
  const router = createSideRouter({ workoutService: createWorkoutService({ client: cloud.client, catalogService: null, now: () => clock }) });
  const sent = [];
  const lose = [];
  const request = async (type, payload) => {
    sent.push({ type, payload: structuredClone(payload) });
    const reply = JSON.parse(JSON.stringify(await router.handle(JSON.parse(JSON.stringify(createMessage({ type, payload }))))));
    if (lose.length && lose.shift()) {
      const error = new Error('timeout');
      error.code = 'NETWORK';
      throw error;
    }
    if (reply.type === MESSAGE_TYPES.ERROR) {
      const error = new Error(reply.payload.message);
      error.code = reply.payload.code;
      throw error;
    }
    return reply;
  };
  const compact = (type, payload) => request(type, compactPlan.withCompactAccept(type, payload || {}));
  return { cloud, sent, request, compact, loseNext: () => lose.push(true), now: () => clock, advance: (ms) => { clock += ms; } };
}

async function runningWatch(link, { store = createSessionStore(createMemoryStorageAdapter()), units = 'kg' } = {}) {
  const adapter = compactPlan.createCompactPlanAdapter({ getUnits: () => units });
  const res = await link.compact(MESSAGE_TYPES.GET_WORKOUT_CURRENT);
  const controller = createWorkoutController({ store, request: link.compact, now: link.now, planAdapter: adapter, refreshPolicy: policy });
  controller.loadPlan(adapter.dayPlan(res.payload.plan), {
    sync: { ...defaultDirectSync('DIRECT'), startConfirmed: true },
    persist: true,
    serverSignature: adapter.signature(res.payload, res.payload.plan),
  });
  controller.startWorkout();
  return { controller, store, adapter };
}

const detailsOf = (controller) => controller.plan().exercises.map((exercise) => [
  exercise.entryId, exercise.description, exercise.notes, exercise.exerciseNotes, exercise.historyNotes, exercise.imageUrl,
]);

// The phone enriches the entries itself, so the baseline is what the watch held before any change.
function assertEveryDetail(controller, baseline) {
  const details = detailsOf(controller);
  assert.equal(details.length, baseline.length + 1);
  assert.deepEqual(details.slice(0, baseline.length), baseline);
  for (const row of details) {
    assert.ok([row[1], row[2], row[5]].every((value) => typeof value === 'string' && value.length > 0), `details lost: ${JSON.stringify(row)}`);
  }
}

const addOhp = (link) => link.cloud.current().entries.push(entry('ohp', 'OHP', [set('o1', 5, '50kg')]));

async function poll(link, controller) {
  link.advance(30_000);
  await tick();
  return controller.pollCurrent();
}

test('compact adapter completeness is the details part, so a plan without it asks for a full refresh', () => {
  const adapter = compactPlan.createCompactPlanAdapter();
  const base = { v: 1, x: [['a', 1, 'A']] };
  assert.equal(adapter.complete(base), false);
  assert.equal(adapter.complete({ ...base, d: [['desc', null, null, null]] }), true);
  assert.equal(adapter.complete({ ...base, d: [] }), true, 'a plan whose exercises have no details still carries the part');
  const noDetails = compactPlan.encodeCompactPlan({ unit: 'kg', exercises: [{ entryId: 'a', exerciseId: 'a', name: 'A', sets: [] }] });
  assert.equal(adapter.complete(noDetails), true);
});

test('a lost reply after an exercise was added on the phone leaves every exercise with its details', async () => {
  const link = phone();
  const { controller, store } = await runningWatch(link);
  const baseline = detailsOf(controller);
  await poll(link, controller);
  addOhp(link);
  link.loseNext();
  await poll(link, controller);
  await poll(link, controller);
  assert.equal(controller.plan().exercises.length, 3);
  assertEveryDetail(controller, baseline);
  const restored = createWorkoutController({
    store, request: link.compact, now: link.now, planAdapter: compactPlan.createCompactPlanAdapter({ getUnits: () => 'kg' }), refreshPolicy: policy,
  });
  assert.equal(restored.restore().success, true);
  assertEveryDetail(restored, baseline);
});

test('two phone changes during one rest keep the details of every exercise', async () => {
  const link = phone();
  const { controller, store } = await runningWatch(link);
  const baseline = detailsOf(controller);
  await poll(link, controller);
  controller.completeSet();
  await controller.syncSets();
  assert.equal(controller.state(), 'REST');
  addOhp(link);
  await poll(link, controller);
  assert.equal(controller.hasDeferredServerWorkout(), true);
  link.cloud.current().entries[0].sets[0].weight = '82.5kg';
  await poll(link, controller);
  controller.nextSet();
  await tick();
  await poll(link, controller);
  assert.equal(controller.plan().exercises.length, 3);
  assertEveryDetail(controller, baseline);
  const restored = createWorkoutController({
    store, request: link.compact, now: link.now, planAdapter: compactPlan.createCompactPlanAdapter({ getUnits: () => 'kg' }), refreshPolicy: policy,
  });
  assert.equal(restored.restore().success, true);
  assertEveryDetail(restored, baseline);
});

test('a watch restart while a changed plan is held back keeps the details of every exercise', async () => {
  const link = phone();
  const { controller, store } = await runningWatch(link);
  const baseline = detailsOf(controller);
  await poll(link, controller);
  controller.completeSet();
  await controller.syncSets();
  addOhp(link);
  await poll(link, controller);
  assert.equal(controller.hasDeferredServerWorkout(), true);
  controller.dispose();
  const restarted = createWorkoutController({
    store, request: link.compact, now: link.now, planAdapter: compactPlan.createCompactPlanAdapter({ getUnits: () => 'kg' }), refreshPolicy: policy,
  });
  assert.equal(restarted.restore().success, true);
  restarted.nextSet();
  await tick();
  await poll(link, restarted);
  await poll(link, restarted);
  assert.equal(restarted.plan().exercises.length, 3);
  assertEveryDetail(restarted, baseline);
});

test('the phone sends the details unless the watch names a revision whose entries and details it still holds', async () => {
  const link = phone();
  const first = await link.compact(MESSAGE_TYPES.GET_WORKOUT_CURRENT);
  addOhp(link);
  const changed = await link.compact(MESSAGE_TYPES.GET_WORKOUT_CURRENT);
  assert.ok(Array.isArray(changed.payload.plan.d), 'the first reply of a new entry list carries the details');
  // The watch never received that reply: it still names the revision it applied.
  const retry = await link.compact(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { startTime: START, signature: first.payload.plan.rev });
  assert.ok(Array.isArray(retry.payload.plan.d), 'the phone must not assume the watch applied what it sent');
  const confirmed = await link.compact(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { startTime: START, signature: changed.payload.plan.rev });
  assert.deepEqual(confirmed.payload, { unchanged: true });
  link.cloud.current().entries[0].sets[0].weight = '82.5kg';
  const weightOnly = await link.compact(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { startTime: START, signature: changed.payload.plan.rev });
  assert.equal(weightOnly.payload.plan.d, undefined, 'a watch that applied the entries and details needs no details again');
  const unknown = await link.compact(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { startTime: START, signature: 'never-sent' });
  assert.ok(Array.isArray(unknown.payload.plan.d));
});

test('a plan without any exercise details is complete and polls keep asking for the unchanged answer', async () => {
  const bare = template();
  for (const item of bare.entries) {
    delete item.description;
    item.notes = null;
    item.exerciseNotes = null;
    item.historyNotes = null;
    item.imageUrl = null;
  }
  const link = phone({ tpl: bare });
  const { controller } = await runningWatch(link);
  addOhp(link);
  const added = link.cloud.current().entries[2];
  added.description = null;
  added.notes = null;
  added.exerciseNotes = null;
  added.historyNotes = null;
  added.imageUrl = null;
  await poll(link, controller);
  await poll(link, controller);
  const last = link.sent.at(-1).payload;
  assert.equal(last.startTime, START, 'no full refresh is requested for a workout that simply has no details');
  assert.equal(typeof last.signature, 'string');
});

// Plan unit: the account unit wins, as on the raw path.
test('an account in lb with a first weighted set in kg gives the same plan unit, step and sync on the raw and compact paths', async () => {
  async function run(kind) {
    const tpl = template();
    tpl.entries.push(entry('curl', 'Curl', [set('c1', 12, '10kg', { askWeight: true }), set('c2', 12, null)]));
    const link = phone({ tpl, units: 'lb' });
    let controller;
    if (kind === 'compact') {
      ({ controller } = await runningWatch(link, { units: null }));
    } else {
      const map = (workout, options) => workoutToDayPlan(workout, { ...options, units: 'lb' });
      const res = await link.request(MESSAGE_TYPES.GET_WORKOUT_CURRENT);
      controller = createWorkoutController({ request: link.request, now: link.now, mapWorkout: map, refreshPolicy: policy });
      controller.loadPlan(map(res.payload.workout, { isCurrent: true }), { sync: { ...defaultDirectSync('DIRECT'), startConfirmed: true } });
      controller.startWorkout();
    }
    const out = { planUnit: controller.plan().unit, viewUnit: controller.view().unit };
    for (let i = 0; i < 5; i += 1) { controller.completeSet(); controller.nextSet(); }
    controller.adjustWeight(1);
    out.view = [controller.view().currentSet.weight, controller.view().unit];
    controller.completeSet();
    await controller.syncSets();
    out.sync = link.sent.filter((item) => item.type === MESSAGE_TYPES.SYNC_WORKOUT_SETS)
      .flatMap((item) => item.payload.sets).map((item) => JSON.stringify(item.completed));
    return out;
  }
  const raw = await run('raw');
  assert.equal(raw.planUnit, 'lb');
  assert.equal(raw.sync.at(-1), '{"reps":12,"weight":"5lb"}');
  assert.deepEqual(await run('compact'), raw);
});

test('the phone builds compact plans in the account unit for the current, next and started workout', async () => {
  const link = phone({ units: 'lb', running: false });
  const next = await link.compact(MESSAGE_TYPES.GET_WORKOUT_NEXT);
  assert.equal(next.payload.plan.u, 'lb');
  const started = await link.compact(MESSAGE_TYPES.START_WORKOUT, { startTime: START });
  assert.equal(started.payload.plan.u, 'lb');
  const current = await link.compact(MESSAGE_TYPES.GET_WORKOUT_CURRENT);
  assert.equal(current.payload.plan.u, 'lb');
  assert.equal(compactPlan.decodeCompactPlan(current.payload.plan, { units: 'kg' }).unit, 'lb');
});

test('a phone service that answers raw workouts is encoded in the account unit by the router', async () => {
  const cloud = createFakeCloud(template(), { account: { currentGymId: 'g', equipment: [BARBELL], exerciseData: [] } });
  cloud.setCurrent({ ...template(), startTime: START });
  const rawService = {
    getCurrentWorkout: async () => ({ workout: cloud.current() }),
    getSettings: async () => ({ units: 'lb' }),
  };
  const router = createSideRouter({ workoutService: rawService });
  const reply = await router.handle(createMessage({ type: MESSAGE_TYPES.GET_WORKOUT_CURRENT, payload: { accept: 1 } }));
  assert.equal(reply.payload.plan.u, 'lb');
});

// An old phone does not know `accept` and answers raw workouts.
function oldPhone(link) {
  return (type, payload) => {
    const { accept: _accept, ...rest } = payload || {};
    return link.request(type, Object.keys(rest).length ? rest : undefined);
  };
}

test('while the phone answers in the old raw form the update message stays until a compact reply arrives', async () => {
  const link = phone({ running: false });
  const adapter = compactPlan.createCompactPlanAdapter({ getUnits: () => 'kg' });
  const statuses = [];
  const nextRes = await link.compact(MESSAGE_TYPES.GET_WORKOUT_NEXT);
  let oldMode = true;
  const request = (type, payload) => (oldMode
    ? oldPhone(link)(type, compactPlan.withCompactAccept(type, payload || {}))
    : link.compact(type, payload));
  const controller = createWorkoutController({
    store: createSessionStore(createMemoryStorageAdapter()),
    request, now: link.now, planAdapter: adapter, refreshPolicy: policy,
    onStatus: (status) => statuses.push({ code: status.code, detail: status.detail }),
  });
  controller.loadPlan(adapter.dayPlan(nextRes.payload.plan), { sync: defaultDirectSync('DIRECT') });
  controller.startWorkout();
  controller.completeSet();
  const phoneUpdate = { code: SYNC_STATUS_CODES.ERROR, detail: 'PHONE_UPDATE_REQUIRED' };
  const current = () => ({ code: controller.status().code, detail: controller.status().detail });
  await assert.rejects(controller.syncSets());
  assert.deepEqual(current(), phoneUpdate);
  // The phone started the workout from the first request: the retry meets it already running and must not flip the message.
  await assert.rejects(controller.syncSets());
  assert.deepEqual(current(), phoneUpdate);
  await poll(link, controller);
  assert.deepEqual(current(), phoneUpdate);
  assert.equal(statuses.some((status) => status.code === SYNC_STATUS_CODES.PENDING), false, 'no START_PENDING over the update message');
  assert.equal(controller.getWorkoutSetWritesCount(), 1, 'the local session keeps its sets');
  oldMode = false;
  await controller.syncSets();
  assert.deepEqual(current(), { code: SYNC_STATUS_CODES.IDLE, detail: null }, 'a compact reply clears the message');
});
