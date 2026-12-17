import assert from 'node:assert/strict';
import test from 'node:test';
import { createMessage, MESSAGE_TYPES } from '../shared/protocol.js';
import { createSideRouter } from '../app-side/router.js';
import { createWorkoutService } from '../app-side/workout-service.js';
import { createWorkoutController, defaultDirectSync, SYNC_STATUS_CODES } from '../shared/workout-controller.js';
import { createSessionStore, createMemoryStorageAdapter } from '../shared/session-storage.js';
import { workoutToDayPlan } from '../shared/workout-api-plan.js';
import { formatLoadoutLabel } from '../shared/weight-rounding.js';
import * as compactPlan from '../shared/compact-plan.js';
import { createFakeCloud } from './helpers/phone-harness.js';
import { EXTENSION_CLOCK_LAYOUT } from '../shared/watch-layout.js';
import { loadWatchPage } from './helpers/watch-page.js';

const EQUIPMENT = [
  {
    id: 'barbell',
    bar: { kg: '20kg' },
    multiplier: 2,
    isFixed: false,
    fixed: [],
    plates: [
      { weight: '20kg', num: 4 },
      { weight: '10kg', num: 4 },
      { weight: '5kg', num: 4 },
      { weight: '2.5kg', num: 4 },
      { weight: '1.25kg', num: 4 },
    ],
  },
  {
    id: 'dumbbell',
    bar: {},
    multiplier: 1,
    isFixed: true,
    plates: [],
    fixed: ['10kg', '12.5kg', '15kg', '17.5kg', '20kg'],
  },
];

function memoryFs() {
  const files = new Map();
  return {
    openSync: ({ path: p }) => p,
    writeSync: ({ fd, buffer }) => {
      const text = Buffer.from(buffer).toString('utf8');
      files.set(fd, (files.get(fd) || '') + text);
      return text.length;
    },
    closeSync: () => {},
    readFileSync: ({ path: p }) => (files.has(p) ? files.get(p) : undefined),
    writeFileSync: ({ path: p, data }) => { files.set(p, typeof data === 'string' ? data : Buffer.from(data).toString('utf8')); },
    rmSync: ({ path: p }) => { files.delete(p); },
    statSync: ({ path: p }) => (files.has(p) ? { size: files.get(p).length } : undefined),
    O_WRONLY: 1, O_CREAT: 2, O_APPEND: 4, O_TRUNC: 8, O_RDONLY: 0,
  };
}

// The Workout widget opts in at its transport; the same wrapper stands in for it here.
const compactTransport = (request) => (type, payload) => request(type, compactPlan.withCompactAccept(type, payload));

const alwaysDuePolicy = {
  beginPoll: () => true,
  markSuccess: () => {},
  markFailure: () => {},
  markAuthoritativeResponse: () => {},
  request: () => {},
};

function makeTemplate(startTime = null) {
  return {
    programId: 'prog-s2',
    programName: 'Upper Lower',
    dayName: 'Upper A',
    dayData: { week: 2, dayInWeek: 1 },
    ...(startTime !== null ? { startTime } : {}),
    entries: [
      {
        entryId: 'bench_barbell',
        exerciseId: 'bench_press',
        name: 'Bench Press',
        equipment: 'barbell',
        superset: null,
        notes: 'Control the descent',
        exerciseNotes: 'Arch slightly, feet flat',
        historyNotes: 'Last: 80kg x 5',
        description: 'Flat barbell bench press.',
        imageUrl: 'https://img.example/bench.png',
        warmupSets: [
          {
            setId: 'b-w0', loading: { total: '40kg', unit: 'kg', exact: true, instruction: { type: 'plates', sides: 2, horns: [{ plates: [{ weight: 10, num: 1 }] }] } }, index: 0, isWarmup: true, reps: 8, minReps: null,
            weight: '40kg', plates: [{ weight: '10kg', num: 1 }],
            rpe: null, logRpe: false, askWeight: false, isUnilateral: false, timer: 60, setTimer: null, completed: null,
          },
        ],
        sets: [
          {
            setId: 'b-s0', index: 0, isWarmup: false, reps: 5, minReps: null,
            weight: '80kg', plates: [{ weight: '20kg', num: 1 }, { weight: '10kg', num: 1 }],
            rpe: 8, logRpe: true, askWeight: false, isUnilateral: false, timer: 120, setTimer: null, completed: null,
          },
          {
            setId: 'b-s1', index: 1, isWarmup: false, reps: 5, minReps: null,
            weight: '80kg', plates: [{ weight: '20kg', num: 1 }, { weight: '10kg', num: 1 }],
            rpe: 8, logRpe: true, askWeight: false, isUnilateral: false, timer: 120, setTimer: null, completed: null,
          },
        ],
      },
      {
        entryId: 'row_dumbbell',
        exerciseId: 'dumbbell_row',
        name: 'Dumbbell Row',
        equipment: 'dumbbell',
        superset: null,
        notes: 'Pause at top',
        exerciseNotes: 'Pull toward hip',
        historyNotes: '',
        description: 'Single-arm dumbbell row.',
        imageUrl: 'https://img.example/row.png',
        warmupSets: [],
        sets: [
          {
            setId: 'r-s0', loading: { total: '15kg', unit: 'kg', exact: true, instruction: { type: 'fixed', value: 15, addOn: [] } }, index: 0, isWarmup: false, reps: 10, minReps: 8,
            weight: '15kg', plates: null,
            rpe: null, logRpe: false, askWeight: false, isUnilateral: false, timer: 90, setTimer: null, completed: null,
          },
        ],
      },
    ],
  };
}

function makeHarness({ template = makeTemplate(null), startRunning = false, now = () => 1_700_000_000_000 } = {}) {
  let clock = now();
  const getNow = () => clock;
  const advance = (ms) => { clock += ms; };

  const cloud = createFakeCloud(structuredClone(template), {
    account: {
      currentGymId: 'gym-1',
      equipment: EQUIPMENT,
      exerciseData: [
        { key: 'bench_press', notes: 'Arch slightly, feet flat', description: 'Flat barbell bench press.' },
        { key: 'dumbbell_row', notes: 'Pull toward hip', description: 'Single-arm dumbbell row.' },
        { key: 'ohp_barbell', notes: 'Brace core', description: 'Standing overhead press.' },
        { key: 'curl_dumbbell', notes: 'No swing', description: 'Standing bicep curl.' },
      ],
    },
  });
  if (startRunning) {
    cloud.setCurrent(structuredClone(template));
  }

  const service = createWorkoutService({ client: cloud.client, catalogService: null, now: getNow });
  const router = createSideRouter({ workoutService: service });
  const sent = [];
  const replies = [];
  let offline = false;

  const request = async (type, payload) => {
    sent.push({ type, payload });
    if (offline) {
      const err = new Error('Phone unreachable');
      err.code = 'NETWORK';
      throw err;
    }
    const reply = await router.handle(createMessage({ type, payload }));
    replies.push({ type, reply });
    if (reply.type === MESSAGE_TYPES.ERROR) {
      const err = new Error(reply.payload?.message || 'API error');
      err.code = reply.payload?.code || 'API_FAILED';
      throw err;
    }
    return reply;
  };

  return {
    cloud,
    service,
    router,
    sent,
    replies,
    request,
    now: getNow,
    advance,
    setOffline: (v) => { offline = v; },
  };
}

test('compact e2e: launch current workout, unchanged poll, phone set completion, add/swap exercise, rest deferral offline', async () => {
  assert.equal(typeof compactPlan.createCompactPlanAdapter, 'function', 'createCompactPlanAdapter must be exported');

  const startTime = 1_700_000_000_000;
  const h = makeHarness({ template: makeTemplate(startTime), startRunning: true, now: () => startTime });
  const store = createSessionStore(createMemoryStorageAdapter());
  const adapter = compactPlan.createCompactPlanAdapter({ getUnits: () => 'kg' });

  // 1. Launch with a current workout using accept: 1
  const currentRes = await h.request(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { accept: 1 });
  assert.ok(currentRes.payload.plan && currentRes.payload.plan.v === 1, 'phone returns compact plan');
  assert.equal(currentRes.payload.workout, undefined, 'no raw workout in compact reply');
  const launchRev = currentRes.payload.plan.rev;
  assert.equal(typeof launchRev, 'string');

  const plan = adapter.dayPlan(currentRes.payload.plan, { isCurrent: true });
  const controller = createWorkoutController({
    store,
    request: compactTransport(h.request),
    now: h.now,
    planAdapter: adapter,
    refreshPolicy: alwaysDuePolicy,
  });
  controller.loadPlan(plan, {
    sync: { ...defaultDirectSync('DIRECT'), startConfirmed: true },
    persist: true,
    serverSignature: launchRev,
  });

  // 2. Unchanged poll returns { unchanged: true }
  h.advance(30_000);
  const changedUnchanged = await controller.pollCurrent();
  assert.equal(changedUnchanged, false);
  const lastPollSent = h.sent[h.sent.length - 1];
  assert.equal(lastPollSent.type, MESSAGE_TYPES.GET_WORKOUT_CURRENT);
  assert.equal(lastPollSent.payload.accept, 1);
  assert.equal(lastPollSent.payload.signature, launchRev);
  const lastPollReply = h.replies[h.replies.length - 1].reply;
  assert.deepEqual(lastPollReply.payload, { unchanged: true });

  // 3. A set completed on the phone: poll receives compact plan without details, preserves local details
  const running = h.cloud.current();
  running.entries[0].warmupSets[0].completed = { reps: 8, weight: '40kg' };
  h.advance(30_000);
  const changedPhoneSet = await controller.pollCurrent();
  assert.equal(changedPhoneSet, true);
  const phoneSetReply = h.replies[h.replies.length - 1].reply;
  assert.equal(phoneSetReply.payload.plan.d, undefined, 'details omitted when entry list and details unchanged');
  assert.equal(controller.plan().exercises[0].description, 'Flat barbell bench press.');
  assert.equal(controller.plan().exercises[0].notes, 'Control the descent');
  assert.equal(controller.plan().exercises[0].imageUrl, 'https://img.example/bench.png');
  assert.ok(controller.plan().exercises[0].loadingEquipment);
  assert.equal(controller.view().currentSet.setId, 'b-s0');

  // 4. Exercise added and exercise swapped on the phone mid-workout: details and equipment complete afterwards
  const updated = h.cloud.current();
  updated.entries[1] = {
    entryId: 'ohp_barbell',
    exerciseId: 'ohp_barbell',
    name: 'Overhead Press',
    equipment: 'barbell',
    superset: null,
    notes: 'Squeeze glutes',
    exerciseNotes: 'Brace core',
    historyNotes: '',
    description: 'Standing overhead press.',
    imageUrl: 'https://img.example/ohp.png',
    warmupSets: [],
    sets: [
      {
        setId: 'o-s0', loading: { total: '50kg', unit: 'kg', exact: true, instruction: { type: 'plates', sides: 2, horns: [{ plates: [{ weight: 15, num: 1 }] }] } }, index: 0, isWarmup: false, reps: 5, minReps: null,
        weight: '50kg', plates: [{ weight: '15kg', num: 1 }],
        rpe: null, logRpe: false, askWeight: false, isUnilateral: false, timer: 90, setTimer: null, completed: null,
      },
    ],
  };
  updated.entries.push({
    entryId: 'curl_dumbbell',
    exerciseId: 'curl_dumbbell',
    name: 'Bicep Curl',
    equipment: 'dumbbell',
    superset: null,
    notes: 'Strict form',
    exerciseNotes: 'No swing',
    historyNotes: '',
    description: 'Standing bicep curl.',
    imageUrl: 'https://img.example/curl.png',
    warmupSets: [],
    sets: [
      {
        setId: 'c-s0', loading: { total: '12.5kg', unit: 'kg', exact: true, instruction: { type: 'fixed', value: 12.5, addOn: [] } }, index: 0, isWarmup: false, reps: 12, minReps: null,
        weight: '12.5kg', plates: null,
        rpe: null, logRpe: false, askWeight: false, isUnilateral: false, timer: 60, setTimer: null, completed: null,
      },
    ],
  });
  h.advance(30_000);
  const changedSwapAdd = await controller.pollCurrent();
  assert.equal(changedSwapAdd, true);
  const swapReply = h.replies[h.replies.length - 1].reply;
  assert.ok(Array.isArray(swapReply.payload.plan.d), 'phone includes details when exercise list changes');
  assert.equal(controller.plan().exercises.length, 3);
  assert.equal(controller.plan().exercises[1].name, 'Overhead Press');
  assert.equal(controller.plan().exercises[1].description, 'Standing overhead press.');
  assert.equal(controller.plan().exercises[1].imageUrl, 'https://img.example/ohp.png');
  assert.equal(controller.plan().exercises[1].loadingEquipment.isFixed, false);
  assert.equal(controller.plan().exercises[2].name, 'Bicep Curl');
  assert.equal(controller.plan().exercises[2].description, 'Standing bicep curl.');
  assert.equal(controller.plan().exercises[2].loadingEquipment.isFixed, true);

  // 5. Change received during rest with phone unreachable at rest end: held back, then applied once the phone answers
  controller.completeSet();
  await controller.syncSets();
  assert.equal(controller.state(), 'REST');

  const duringRest = h.cloud.current();
  duringRest.entries[0].sets[1].weight = '85kg';
  h.advance(30_000);
  const deferredChange = await controller.pollCurrent();
  assert.equal(deferredChange, false);
  assert.equal(controller.hasDeferredServerWorkout(), true);

  // Phone goes unreachable before rest ends: the tap only advances the watch
  h.setOffline(true);
  controller.nextSet();
  await flushMicrotasks();
  assert.equal(controller.state(), 'ACTIVE_SET');
  assert.equal(controller.hasDeferredServerWorkout(), true);

  h.setOffline(false);
  h.advance(30_000);
  assert.equal(await controller.pollCurrent(), true);
  assert.equal(controller.hasDeferredServerWorkout(), false);
  assert.equal(controller.view().currentSet.targetWeight, 85);
});

test('compact e2e: start a workout via GET_WORKOUT_NEXT + START_WORKOUT with accept: 1', async () => {
  assert.equal(typeof compactPlan.createCompactPlanAdapter, 'function');
  const h = makeHarness({ template: makeTemplate(null), startRunning: false });
  const adapter = compactPlan.createCompactPlanAdapter({ getUnits: () => 'kg' });

  const nextRes = await h.request(MESSAGE_TYPES.GET_WORKOUT_NEXT, { accept: 1 });
  assert.ok(nextRes.payload.plan && nextRes.payload.plan.v === 1);
  const plan = adapter.dayPlan(nextRes.payload.plan, { isCurrent: false });

  const controller = createWorkoutController({
    store: createSessionStore(createMemoryStorageAdapter()),
    request: compactTransport(h.request),
    now: h.now,
    planAdapter: adapter,
  });
  controller.loadPlan(plan, { sync: defaultDirectSync('DIRECT') });
  controller.startWorkout();
  await controller.ensureStarted();

  const startCall = h.sent.find((s) => s.type === MESSAGE_TYPES.START_WORKOUT);
  assert.equal(startCall.payload.accept, 1);
  assert.equal(controller.sync().startConfirmed, true);
  assert.equal(controller.plan().exercises[0].description, 'Flat barbell bench press.');
  assert.equal(controller.plan().exercises[0].imageUrl, 'https://img.example/bench.png');
});

test('compact e2e: raw reply to accept: 1 keeps local session usable, loses nothing, and sets update status', async () => {
  assert.equal(typeof compactPlan.createCompactPlanAdapter, 'function');
  const startTime = 1_700_000_000_000;
  const rawWorkout = makeTemplate(startTime);
  const plan = workoutToDayPlan(rawWorkout, { isCurrent: true });
  const store = createSessionStore(createMemoryStorageAdapter());
  const adapter = compactPlan.createCompactPlanAdapter({ getUnits: () => 'kg' });

  // Old phone ignores accept: 1 and replies with raw { workout }
  const oldPhoneRequest = async (type) => {
    if (type === MESSAGE_TYPES.GET_WORKOUT_CURRENT) {
      return createMessage({ type: MESSAGE_TYPES.WORKOUT_CURRENT_DATA, payload: { workout: rawWorkout } });
    }
    if (type === MESSAGE_TYPES.START_WORKOUT) {
      return createMessage({ type: MESSAGE_TYPES.START_WORKOUT_DATA, payload: { workout: rawWorkout } });
    }
    throw new Error(`unexpected ${type}`);
  };

  let clock = startTime;
  const controller = createWorkoutController({
    store,
    request: oldPhoneRequest,
    now: () => clock,
    planAdapter: adapter,
  });
  controller.loadPlan(plan, {
    sync: { ...defaultDirectSync('DIRECT'), startConfirmed: true },
    persist: true,
  });

  // Poll gets raw reply -> must not crash, must not set conflict, sets PHONE_UPDATE_REQUIRED error status
  clock += 30_000;
  const changed = await controller.pollCurrent();
  assert.equal(changed, false);
  assert.equal(controller.sync().conflict, false, 'must not lock session behind conflict screen');
  assert.equal(controller.sync().remoteMissing, false, 'must not mark remote missing');
  assert.equal(controller.status().code, SYNC_STATUS_CODES.ERROR);
  assert.equal(controller.status().detail, 'PHONE_UPDATE_REQUIRED');

  // Local session stays fully usable and persisted
  controller.adjustWeight(1);
  controller.completeSet();
  assert.equal(controller.getCompletedSetCount(), 1);
  assert.equal(store.load().journal.length > 0, true);
});

test('equivalence: scripted workout produces deep-equal controller views and sync payloads for compact vs raw', async () => {
  assert.equal(typeof compactPlan.createCompactPlanAdapter, 'function');

  async function runScript(mode) {
    const startTime = 1_700_000_000_000;
    const h = makeHarness({ template: makeTemplate(null), startRunning: false, now: () => startTime });
    const adapter = mode === 'compact'
      ? compactPlan.createCompactPlanAdapter({ getUnits: () => 'kg' })
      : null;

    const nextRes = await h.request(
      MESSAGE_TYPES.GET_WORKOUT_NEXT,
      mode === 'compact' ? { accept: 1 } : undefined
    );
    const plan = mode === 'compact'
      ? adapter.dayPlan(nextRes.payload.plan, { isCurrent: false })
      : workoutToDayPlan(nextRes.payload.workout, { units: 'kg', isCurrent: false });

    const controller = createWorkoutController({
      store: createSessionStore(createMemoryStorageAdapter()),
      request: mode === 'compact' ? compactTransport(h.request) : h.request,
      now: h.now,
      ...(mode === 'compact' ? { planAdapter: adapter } : { mapWorkout: workoutToDayPlan }),
    });

    const views = [];
    const snap = (label) => views.push({ label, view: controller.view() });

    controller.loadPlan(plan, { sync: defaultDirectSync('DIRECT') });
    snap('loaded');

    controller.startWorkout();
    await controller.ensureStarted();
    snap('started');

    controller.adjustWeight(1);
    controller.adjustReps(1);
    controller.completeSet();
    await controller.syncSets();
    snap('after-warmup');

    // Phone completes work set 1 during rest
    h.cloud.current().entries[0].sets[0].completed = { reps: 5, weight: '80kg', rpe: 8 };
    h.advance(30_000);
    await controller.pollCurrent();
    snap('during-rest-after-poll');

    controller.nextSet();
    snap('after-rest-adopt');

    // Complete remaining sets
    controller.completeSet();
    await controller.syncSets();
    controller.nextSet();
    snap('on-row');

    controller.completeSet();
    await controller.syncSets();
    snap('finished');

    await controller.finishWorkoutRemote();

    const syncPayloads = h.sent
      .filter((s) => s.type === MESSAGE_TYPES.SYNC_WORKOUT_SETS || s.type === MESSAGE_TYPES.FINISH_WORKOUT)
      .map((s) => ({ type: s.type, payload: s.payload }));

    return { views, syncPayloads };
  }

  const [compactResult, rawResult] = await Promise.all([runScript('compact'), runScript('raw')]);
  assert.deepEqual(compactResult.views, rawResult.views);
  assert.deepEqual(compactResult.syncPayloads, rawResult.syncPayloads);
});

test('persisted session written by previous version (no plateLabel) restores cleanly in compact Workout controller', () => {
  assert.equal(typeof compactPlan.createCompactPlanAdapter, 'function');
  const startTime = 1_700_000_000_000;
  const legacyPlan = workoutToDayPlan(makeTemplate(startTime), { units: 'kg', isCurrent: true });
  assert.equal('plateLabel' in legacyPlan.exercises[0].sets[0], false, 'old persisted plan has no plateLabel');

  const storage = createMemoryStorageAdapter();
  const store = createSessionStore(storage);

  // Previous version writes a session with 1 completed set
  const oldController = createWorkoutController({
    store,
    now: () => startTime + 5000,
    mapWorkout: workoutToDayPlan,
  });
  oldController.loadPlan(legacyPlan, {
    sync: { ...defaultDirectSync('DIRECT'), startConfirmed: true },
    persist: true,
  });
  oldController.completeSet();
  const viewBefore = oldController.view();

  // New version restores with compact adapter
  const newController = createWorkoutController({
    store,
    now: () => startTime + 5000,
    planAdapter: compactPlan.createCompactPlanAdapter({ getUnits: () => 'kg' }),
  });
  const restored = newController.restore();
  assert.equal(restored.success, true);
  assert.deepEqual(newController.view(), viewBefore);
  newController.nextSet();
  newController.completeSet();
  assert.equal(newController.getCompletedSetCount(), 2);
});

const flushMicrotasks = async (n = 6) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

test('Workout widget VM shows update warning on raw reply while keeping running session usable', async () => {
  const startTime = 1_700_000_000_000;
  const rawWorkout = makeTemplate(startTime);
  // Through the real phone service so the plan carries the gym equipment the edited weight needs.
  const phone = makeHarness({ template: rawWorkout, startRunning: true, now: () => startTime });
  const compact = (await phone.request(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { accept: 1 })).payload.plan;
  let sendRaw = false;

  const link = {
    async request(type) {
      if (type === MESSAGE_TYPES.GET_SETTINGS) {
        return createMessage({ type: MESSAGE_TYPES.SETTINGS_DATA, payload: { units: 'kg', showPlateBreakdown: true } });
      }
      if (type === MESSAGE_TYPES.GET_WORKOUT_CURRENT) {
        if (sendRaw) {
          return createMessage({ type: MESSAGE_TYPES.WORKOUT_CURRENT_DATA, payload: { workout: rawWorkout } });
        }
        return createMessage({ type: MESSAGE_TYPES.WORKOUT_CURRENT_DATA, payload: { plan: compact } });
      }
      return createMessage({ type: MESSAGE_TYPES.ERROR, payload: { code: 'API_FAILED', message: 'unused' } });
    },
  };

  const watch = await loadWatchPage('workout', { link, start: startTime + 1000, fs: memoryFs() });
  await flushMicrotasks();
  watch.clock.advance(1000);
  await flushMicrotasks();
  assert.ok(watch.screen.texts().includes('Done'), `launched into active set, got: ${watch.screen.texts().join(' | ')}`);
  // Precomputed plate label for 40kg warmup (1x10 KG) is displayed
  assert.ok(watch.screen.texts().includes('1×10 KG'), `expected precomputed plate label, got: ${watch.screen.texts().join(' | ')}`);

  // Editing weight (+2.5kg -> 42.5kg) computes breakdown on watch (1x10 + 1x1.25 KG)
  const plusButtons = watch.screen.widgets.filter((w) => w.visible && w.props.text === '+' && typeof w.props.click_func === 'function');
  plusButtons[0].props.click_func(plusButtons[0]);
  await flushMicrotasks();
  assert.ok(watch.screen.texts().includes('1×10 + 1×1.25 KG'), `expected edited plate label, got: ${watch.screen.texts().join(' | ')}`);

  // Return to prescribed weight (40kg)
  const minusButtons = watch.screen.widgets.filter((w) => w.visible && w.props.text === '-' && typeof w.props.click_func === 'function');
  minusButtons[0].props.click_func(minusButtons[0]);
  await flushMicrotasks();
  assert.ok(watch.screen.texts().includes('1×10 KG'));

  // Now simulate old phone returning raw reply on poll
  sendRaw = true;
  watch.clock.advance(130_000);
  await flushMicrotasks();
  watch.clock.advance(1000);
  await flushMicrotasks();
  const texts = watch.screen.texts();
  assert.ok(texts.includes('Sync!'), `expected Sync! indicator on screen, got: ${texts.join(' | ')}`);
  assert.ok(texts.includes('Done'), 'session must remain usable with Done button visible');

  // Open Sync status modal to confirm the update message is shown
  watch.tap((w) => w.props.x === EXTENSION_CLOCK_LAYOUT.x && w.props.y === EXTENSION_CLOCK_LAYOUT.y);
  watch.clock.advance(1000);
  await flushMicrotasks();
  const modalTexts = watch.screen.texts();
  assert.ok(
    modalTexts.some((t) => /Update Lifto on phone/i.test(t)),
    `expected update message in sync modal, got: ${modalTexts.join(' | ')}`
  );
  watch.page.onPause();
  watch.page.onDestroy();
});

// The widget reads the phone's plate label grid off the plan the controller holds, so a path that
// rebuilt or stored the plan without it would silently fall back to the solver.
test('plate grids stay on the plan through launch, a phone update, a rest deferral and a restore', async () => {
  const { plateLabelFromGrid } = await import('../shared/plate-grid.js');
  const startTime = 1_700_000_000_000;
  const h = makeHarness({ template: makeTemplate(startTime), startRunning: true, now: () => startTime });
  const storage = createMemoryStorageAdapter();
  const store = createSessionStore(storage);
  const adapter = compactPlan.createCompactPlanAdapter({ getUnits: () => 'kg' });
  const hasGrid = (planned, label) => {
    const bench = planned.exercises[0];
    assert.ok(Array.isArray(planned.plateGrids) && Array.isArray(planned.plateLabels), `${label}: plan grids`);
    assert.ok(Array.isArray(bench.plateGrids), `${label}: exercise grid refs`);
    const edited = plateLabelFromGrid(planned, bench, 85, 'kg');
    assert.equal(typeof edited, 'string', `${label}: an edited 85 kg is on the grid`);
    assert.equal(edited, formatLoadoutLabel(85, bench.loadingEquipment, 'kg', null, 80), `${label}: and equals the solver`);
  };

  const currentRes = await h.request(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { accept: 1 });
  const controller = createWorkoutController({
    store, request: compactTransport(h.request), now: h.now, planAdapter: adapter, refreshPolicy: alwaysDuePolicy,
  });
  controller.loadPlan(adapter.dayPlan(currentRes.payload.plan, { isCurrent: true }), {
    sync: { ...defaultDirectSync('DIRECT'), startConfirmed: true }, persist: true, serverSignature: currentRes.payload.plan.rev,
  });
  hasGrid(controller.plan(), 'launch');

  h.cloud.current().entries[0].warmupSets[0].completed = { reps: 8, weight: '40kg' };
  h.advance(30_000);
  assert.equal(await controller.pollCurrent(), true);
  hasGrid(controller.plan(), 'phone update without details');

  controller.completeSet();
  await controller.syncSets();
  assert.equal(controller.state(), 'REST');
  h.cloud.current().entries[0].sets[1].weight = '85kg';
  h.advance(30_000);
  assert.equal(await controller.pollCurrent(), false);
  assert.equal(controller.hasDeferredServerWorkout(), true);
  h.setOffline(true);
  controller.nextSet();
  await flushMicrotasks();
  assert.equal(controller.hasDeferredServerWorkout(), true);
  h.setOffline(false);
  h.advance(30_000);
  assert.equal(await controller.pollCurrent(), true);
  assert.equal(controller.hasDeferredServerWorkout(), false);
  hasGrid(controller.plan(), 'deferred change applied on the poll after next set');

  const restored = createWorkoutController({ store, now: h.now, planAdapter: adapter });
  assert.equal(restored.restore().success, true);
  hasGrid(restored.plan(), 'restored session');
});
