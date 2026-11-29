import test from 'node:test';
import assert from 'node:assert/strict';

import { createSideRouter } from '../app-side/router.js';
import { createWorkoutService } from '../app-side/workout-service.js';
import { MESSAGE_TYPES, createMessage } from '../shared/protocol.js';
import { workoutToDayPlan } from '../shared/workout-api-plan.js';
import { createWorkoutController } from '../shared/workout-controller.js';
import { createMemoryStorageAdapter, createSessionStore } from '../shared/session-storage.js';
import { createFakeCloud, createPhoneLink, flush } from './helpers/phone-harness.js';

const GYMS = { currentGymId: 'gym-1', gyms: [{ id: 'gym-1', name: 'Home', isCurrent: true }] };
const EQUIPMENT = [
  {
    id: 'barbell',
    isDeleted: false,
    bar: { kg: '20kg', lb: '45lb' },
    multiplier: 2,
    isFixed: false,
    plates: [
      { weight: '20kg', num: 4 },
      { weight: '10kg', num: 2 },
      { weight: '5kg', num: 2 },
      { weight: '2.5kg', num: 2 },
      { weight: '1.25kg', num: 2 },
    ],
    fixed: [],
  },
  {
    id: 'dumbbell',
    isDeleted: false,
    bar: { kg: '0kg', lb: '0lb' },
    multiplier: 1,
    isFixed: true,
    plates: [],
    fixed: ['8kg', '10kg', '12.5kg', '15kg', '17.5kg', '20kg'],
  },
];

function makeRealisticWorkout(startTime = 1_000_000) {
  const longDesc = 'Keep your chest up, brace hard before descending, control the eccentric for two seconds, and drive explosively out of the bottom.';
  const makeBarbellSet = (id, index, isWarmup, weight, perSide) => ({
    setId: id,
    index,
    isWarmup,
    reps: isWarmup ? 5 : 8,
    minReps: null,
    isAmrap: false,
    weight: `${weight}kg`,
    originalWeight: `${weight}kg`,
    originalReps: isWarmup ? 5 : 8,
    percentage: isWarmup ? 0.5 : 0.8,
    plates: perSide.map(([w, num]) => ({ weight: `${w}kg`, num })),
    loading: {
      total: `${weight}kg`,
      unit: 'kg',
      exact: true,
      instruction: {
        type: 'plates',
        sides: 2,
        horns: [{ plates: perSide.map(([w, num]) => ({ weight: w, num })) }],
      },
    },
    rpe: null,
    logRpe: false,
    askWeight: false,
    isUnilateral: false,
    timer: isWarmup ? 60 : 120,
    setTimer: null,
    completed: null,
    isCompleted: false,
  });

  const makeDumbbellSet = (id, index, weight) => ({
    setId: id,
    index,
    isWarmup: false,
    reps: 12,
    minReps: 10,
    isAmrap: false,
    weight: `${weight}kg`,
    originalWeight: `${weight}kg`,
    plates: [],
    loading: {
      total: `${weight}kg`,
      unit: 'kg',
      exact: true,
      instruction: { type: 'fixed', value: weight, addOn: [] },
    },
    rpe: null,
    logRpe: false,
    askWeight: false,
    isUnilateral: false,
    timer: 90,
    setTimer: null,
    completed: null,
    isCompleted: false,
  });

  const exercises = [
    ['squat_barbell', 'Squat', 'barbell', 3, 4],
    ['bench_barbell', 'Bench Press', 'barbell', 2, 4],
    ['row_barbell', 'Bent Over Row', 'barbell', 1, 4],
    ['curl_dumbbell', 'Bicep Curl', 'dumbbell', 0, 4],
    ['raise_dumbbell', 'Lateral Raise', 'dumbbell', 0, 4],
    ['lunge_dumbbell', 'Split Squat', 'dumbbell', 0, 4],
  ];

  return {
    id: 'raw-workout-id',
    programId: 'prog-1',
    programName: 'Upper Lower',
    programVersion: 42,
    dayName: 'Day 1',
    dayData: { week: 2, dayInWeek: 1, day: 1 },
    startTime,
    createdAt: startTime,
    updatedAt: startTime,
    state: 'running',
    entries: exercises.map(([key, name, equipment, warmups, works]) => ({
      entryId: key,
      exerciseId: key,
      name,
      equipment,
      superset: null,
      notes: 'Keep elbows tucked and stay tight.',
      description: longDesc,
      imageUrl: `/externalimages/exercises/single/small/${key}_single_small.png`,
      hasUpdateScript: false,
      promptedVars: [],
      customName: null,
      bodyPart: 'legs',
      targetMuscles: ['quads', 'glutes'],
      warmupSets: Array.from({ length: warmups }, (_, i) =>
        makeBarbellSet(`${key}-w${i}`, i, true, 40 + i * 10, [[10 + i * 5, 1]])
      ),
      sets: Array.from({ length: works }, (_, i) =>
        equipment === 'barbell'
          ? makeBarbellSet(`${key}-s${i}`, i, false, 80, [[20, 1], [10, 1]])
          : makeDumbbellSet(`${key}-s${i}`, i, 12.5)
      ),
    })),
  };
}

function makeExerciseData() {
  return [
    'squat_barbell', 'bench_barbell', 'row_barbell',
    'curl_dumbbell', 'raise_dumbbell', 'lunge_dumbbell',
  ].map((key) => ({
    key,
    notes: 'Stand tall, brace core, control each rep through full range of motion without bouncing at the bottom.',
  }));
}

function makeHistoryRecords() {
  return [
    {
      text: '2026-10-01T10:00:00Z / program: "Upper Lower" / exercises: {\n// Felt strong, belt notch 3\nSquat, Barbell / 4x8 80kg\n// Left shoulder slightly tight\nBench Press, Barbell / 4x8 80kg\n}',
    },
  ];
}

test('unchanged poll returns a tiny unchanged reply and watch keeps state, while changed poll still adopts', async () => {
  const template = makeRealisticWorkout(null);
  const cloud = createFakeCloud(template, {
    account: { currentGymId: 'gym-1', equipment: EQUIPMENT, exerciseData: makeExerciseData() },
  });
  const link = createPhoneLink(cloud);
  link.setAuto(true);

  let clock = 1_000_000;
  const controller = createWorkoutController({
    mapWorkout: workoutToDayPlan,
    store: createSessionStore(createMemoryStorageAdapter()),
    request: link.request,
    now: () => clock,
  });

  const next = await link.phoneHandle(MESSAGE_TYPES.GET_WORKOUT_NEXT, {});
  controller.loadPlan(workoutToDayPlan(next.payload.workout), { clearStore: true });
  controller.startWorkout();
  await controller.ensureStarted();
  await flush();

  // First poll adopts the running workout and receives its signature.
  clock += 10 * 60_000;
  assert.equal(await controller.pollCurrent(), true);
  await flush();
  const firstPollExchange = link.exchanges.filter((e) => e.type === MESSAGE_TYPES.GET_WORKOUT_CURRENT).at(-1);
  assert.equal(typeof firstPollExchange.reply.payload.signature, 'string');

  // Second poll with nothing changed returns tiny { unchanged: true } reply.
  clock += 10 * 60_000;
  const planBefore = JSON.stringify(controller.plan());
  assert.equal(await controller.pollCurrent(), false);
  await flush();
  const unchangedExchange = link.exchanges.filter((e) => e.type === MESSAGE_TYPES.GET_WORKOUT_CURRENT).at(-1);
  assert.equal(unchangedExchange.reply.payload.unchanged, true);
  assert.equal(unchangedExchange.reply.payload.workout, undefined);
  assert.ok(JSON.stringify(unchangedExchange.reply.payload).length < 100);
  assert.equal(JSON.stringify(controller.plan()), planBefore);

  // Edit on the phone -> next poll adopts the change.
  const edited = cloud.current();
  edited.entries[0].sets[0].weight = '85kg';
  cloud.setCurrent(edited);
  clock += 10 * 60_000;
  assert.equal(await controller.pollCurrent(), true);
  await flush();
  assert.equal(controller.plan().exercises[0].sets[0].targetWeight, 85);

  // Subsequent poll after adopting edit is unchanged again.
  clock += 10 * 60_000;
  assert.equal(await controller.pollCurrent(), false);
  const unchangedAfterEdit = link.exchanges.filter((e) => e.type === MESSAGE_TYPES.GET_WORKOUT_CURRENT).at(-1);
  assert.equal(unchangedAfterEdit.reply.payload.unchanged, true);
});

test('backwards compatibility: old watch gets full reply and old phone works with new watch', async () => {
  const template = makeRealisticWorkout(null);
  const cloud = createFakeCloud(template, {
    account: { currentGymId: 'gym-1', equipment: EQUIPMENT, exerciseData: makeExerciseData() },
  });
  const link = createPhoneLink(cloud);
  link.setAuto(true);

  await link.phoneHandle(MESSAGE_TYPES.START_WORKOUT, { startTime: 1_000_000 });

  // Old watch: sends GET_WORKOUT_CURRENT with no signature and no startTime.
  const oldWatchReply = await link.phoneHandle(MESSAGE_TYPES.GET_WORKOUT_CURRENT, {});
  assert.equal(oldWatchReply.payload.unchanged, undefined);
  assert.equal(oldWatchReply.payload.signature, undefined);
  assert.ok(Array.isArray(oldWatchReply.payload.workout.entries));
  assert.ok(oldWatchReply.payload.workout.entries[0].description);
  assert.ok(oldWatchReply.payload.workout.entries[0].exerciseNotes);

  // Old phone: ignores signature/startTime and always returns full { workout } without signature/unchanged.
  let clock = 1_000_000;
  const fullWorkout = makeRealisticWorkout(1_000_000);
  const controller = createWorkoutController({
    mapWorkout: workoutToDayPlan,
    store: createSessionStore(createMemoryStorageAdapter()),
    now: () => clock,
    request: async (type) => {
      if (type === MESSAGE_TYPES.START_WORKOUT) return { payload: { workout: structuredClone(fullWorkout) } };
      if (type === MESSAGE_TYPES.GET_WORKOUT_CURRENT) return { payload: { workout: structuredClone(fullWorkout) } };
      return { payload: {} };
    },
  });
  controller.loadPlan(workoutToDayPlan(makeRealisticWorkout(null)), { clearStore: true });
  controller.startWorkout();
  await controller.ensureStarted();

  clock += 10 * 60_000;
  assert.equal(await controller.pollCurrent(), true);
  clock += 10 * 60_000;
  assert.equal(await controller.pollCurrent(), false);
});

test('START_WORKOUT reply carries only identifiers needed for binding and reduces size sharply', async () => {
  const template = makeRealisticWorkout(null);
  const cloud = createFakeCloud(template, {
    account: { currentGymId: 'gym-1', equipment: EQUIPMENT, exerciseData: makeExerciseData() },
  });
  const link = createPhoneLink(cloud);
  link.setAuto(true);

  const rawBytes = JSON.stringify({ workout: makeRealisticWorkout(1_000_000) }).length;
  const startReply = await link.phoneHandle(MESSAGE_TYPES.START_WORKOUT, { startTime: 1_000_000 });
  const startBytes = JSON.stringify(startReply.payload).length;

  const started = startReply.payload.workout;
  assert.equal(started.startTime, 1_000_000);
  assert.equal(started.programId, 'prog-1');
  assert.deepEqual(started.dayData, { week: 2, dayInWeek: 1 });
  assert.equal(started.gymEquipment, undefined);
  assert.equal(started.programName, undefined);
  assert.equal(started.entries[0].notes, undefined);
  assert.equal(started.entries[0].description, undefined);
  assert.equal(started.entries[0].sets[0].weight, undefined);
  assert.equal(started.entries[0].sets[0].loading, undefined);
  assert.equal(started.entries[0].sets[0].plates, undefined);
  assert.ok(started.entries[0].sets[0].setId.startsWith('live1-'));
  assert.ok(startBytes < rawBytes * 0.25, `expected START_WORKOUT (${startBytes} B) < 25% of raw (${rawBytes} B)`);
});

test('strips unread fields on initial load and omits preserved metadata on refresh while keeping watch view intact', async () => {
  const template = makeRealisticWorkout(null);
  const rawBytes = JSON.stringify({ workout: makeRealisticWorkout(1_000_000) }).length;

  const cloud = createFakeCloud(template, {
    account: { currentGymId: 'gym-1', equipment: EQUIPMENT, exerciseData: makeExerciseData() },
  });
  cloud.client.listHistory = async () => ({ records: makeHistoryRecords() });

  const link = createPhoneLink(cloud);
  link.setAuto(true);

  let clock = 1_000_000;
  const controller = createWorkoutController({
    mapWorkout: workoutToDayPlan,
    store: createSessionStore(createMemoryStorageAdapter()),
    request: link.request,
    now: () => clock,
  });

  const next = await link.phoneHandle(MESSAGE_TYPES.GET_WORKOUT_NEXT, {});
  const nextBytes = JSON.stringify(next.payload).length;
  const nextWorkout = next.payload.workout;

  // Raw API fields and redundant set.loading are absent when gymEquipment is attached.
  assert.equal(nextWorkout.programVersion, undefined);
  assert.equal(nextWorkout.state, undefined);
  assert.equal(nextWorkout.entries[0].bodyPart, undefined);
  assert.equal(nextWorkout.entries[0].targetMuscles, undefined);
  assert.equal(nextWorkout.entries[0].sets[0].originalWeight, undefined);
  assert.equal(nextWorkout.entries[0].sets[0].loading, undefined);
  assert.equal(nextWorkout.entries[0].sets[0].isCompleted, undefined);
  assert.equal(nextWorkout.entries[3].sets[0].plates, undefined, 'empty plates array stripped');
  assert.ok(nextBytes < rawBytes * 0.6, `expected GET_WORKOUT_NEXT (${nextBytes} B) < 60% of raw (${rawBytes} B)`);

  controller.loadPlan(workoutToDayPlan(nextWorkout), { clearStore: true });
  controller.startWorkout();
  await controller.ensureStarted();
  await flush();

  // Trigger a refresh poll (first poll has no signature yet, so phone sends refresh payload).
  clock += 10 * 60_000;
  assert.equal(await controller.pollCurrent(), true);
  await flush();

  const refreshReply = link.exchanges.filter((e) => e.type === MESSAGE_TYPES.GET_WORKOUT_CURRENT).at(-1).reply.payload;
  const refreshBytes = JSON.stringify(refreshReply).length;
  assert.equal(refreshReply.workout.gymEquipment, undefined);
  assert.equal(refreshReply.workout.entries[0].description, undefined);
  assert.equal(refreshReply.workout.entries[0].exerciseNotes, undefined);
  assert.equal(refreshReply.workout.entries[0].historyNotes, undefined);
  assert.equal(refreshReply.workout.entries[0].imageUrl, undefined);
  assert.equal(refreshReply.workout.entries[0].sets[0].loading, undefined);
  assert.ok(refreshBytes < rawBytes * 0.35, `expected refresh (${refreshBytes} B) < 35% of raw (${rawBytes} B)`);

  // Watch preserved all exercise details, imageUrl, and loadingEquipment locally!
  const view = controller.view();
  assert.ok(view.exerciseDetails.includes('brace core'));
  assert.ok(view.exerciseDetails.includes('control the eccentric'));
  assert.ok(view.exerciseDetails.includes('belt notch 3'));
  assert.ok(view.loadingEquipment);
  assert.equal(view.exerciseImageUrl, '/externalimages/exercises/single/small/squat_barbell_single_small.png');
});

test('does not repeat exercise-data, history, gyms, equipment or settings HTTP fetches during a workout, and invalidates after finish', async () => {
  let now = 1_000_000;
  let localScreenDuration = 120;
  const counts = {
    gyms: 0,
    equipment: 0,
    exerciseData: 0,
    history: 0,
    settings: 0,
    current: 0,
  };
  let running = makeRealisticWorkout(1_000_000);

  const client = {
    async getNextWorkout() { return { workout: makeRealisticWorkout(null) }; },
    async startRunningWorkout({ startTime }) {
      running = makeRealisticWorkout(startTime);
      return { workout: structuredClone(running) };
    },
    async getCurrentWorkout() {
      counts.current += 1;
      return { workout: structuredClone(running) };
    },
    async finishRunningWorkout() {
      running = null;
      return { status: 'SAVED' };
    },
    async discardCurrentWorkout() {
      running = null;
      return { deleted: true };
    },
    async listGyms() {
      counts.gyms += 1;
      return GYMS;
    },
    async listEquipment() {
      counts.equipment += 1;
      return EQUIPMENT;
    },
    async listExerciseData() {
      counts.exerciseData += 1;
      return makeExerciseData();
    },
    async listHistory() {
      counts.history += 1;
      return { records: makeHistoryRecords() };
    },
    async getSettings() {
      counts.settings += 1;
      return { units: 'kg', timers: { warmup: 60, workout: 120, superset: 90 } };
    },
  };

  const service = createWorkoutService({
    client,
    catalogService: null,
    getLocalSettings: () => ({ screenOnDuration: localScreenDuration }),
    now: () => now,
  });
  const router = createSideRouter({ workoutService: service });

  // Simulate a 10-minute workout: next -> start -> 3 settings reads -> 5 current polls (both old-watch and refresh).
  await router.handle(createMessage({ type: MESSAGE_TYPES.GET_WORKOUT_NEXT, payload: {} }));
  await router.handle(createMessage({ type: MESSAGE_TYPES.START_WORKOUT, payload: { startTime: 1_000_000 } }));

  const s1 = await router.handle(createMessage({ type: MESSAGE_TYPES.GET_SETTINGS, payload: {} }));
  assert.equal(s1.payload.screenOnDuration, 120);

  localScreenDuration = 240;
  now += 3 * 60_000;
  const s2 = await router.handle(createMessage({ type: MESSAGE_TYPES.GET_SETTINGS, payload: {} }));
  assert.equal(s2.payload.screenOnDuration, 240, 'local phone settings are always read fresh');

  now += 3 * 60_000;
  await router.handle(createMessage({ type: MESSAGE_TYPES.GET_SETTINGS, payload: {} }));

  // Even an old watch polling GET_WORKOUT_CURRENT without startTime across 10 minutes must not re-fetch reference data.
  for (let i = 0; i < 5; i++) {
    now += 3 * 60_000;
    await router.handle(createMessage({ type: MESSAGE_TYPES.GET_WORKOUT_CURRENT, payload: {} }));
  }

  assert.equal(counts.gyms, 1, 'gyms fetched once');
  assert.equal(counts.equipment, 1, 'equipment fetched once');
  assert.equal(counts.exerciseData, 1, 'exercise-data fetched once (shared across details and equipment)');
  assert.equal(counts.history, 1, 'history fetched once for the running workout');
  assert.equal(counts.settings, 1, 'remote settings cached during workout');

  // Finishing the workout invalidates caches so the next workout reads fresh account data.
  await router.handle(createMessage({ type: MESSAGE_TYPES.FINISH_WORKOUT, payload: { startTime: 1_000_000, endTime: now } }));
  await router.handle(createMessage({ type: MESSAGE_TYPES.GET_WORKOUT_NEXT, payload: {} }));
  await router.handle(createMessage({ type: MESSAGE_TYPES.GET_SETTINGS, payload: {} }));

  assert.equal(counts.gyms, 2, 'gyms re-fetched after finish');
  assert.equal(counts.equipment, 2, 'equipment re-fetched after finish');
  assert.equal(counts.exerciseData, 2, 'exercise-data re-fetched after finish');
  assert.equal(counts.history, 2, 'history re-fetched after finish');
  assert.equal(counts.settings, 2, 'settings re-fetched after finish');
});

test('mid-workout exercise add, remove, and reorder deliver full metadata for every exercise and stay unchanged after', async () => {
  for (const mutation of ['add', 'remove', 'reorder']) {
    const template = makeRealisticWorkout(null);
    const cloud = createFakeCloud(template, {
      account: { currentGymId: 'gym-1', equipment: EQUIPMENT, exerciseData: makeExerciseData() },
    });
    cloud.client.listHistory = async () => ({ records: makeHistoryRecords() });
    const link = createPhoneLink(cloud);
    link.setAuto(true);

    let clock = 1_000_000;
    const controller = createWorkoutController({
      mapWorkout: workoutToDayPlan,
      store: createSessionStore(createMemoryStorageAdapter()),
      request: link.request,
      now: () => clock,
    });

    const next = await link.phoneHandle(MESSAGE_TYPES.GET_WORKOUT_NEXT, {});
    controller.loadPlan(workoutToDayPlan(next.payload.workout), { clearStore: true });
    controller.startWorkout();
    await controller.ensureStarted();
    await flush();

    // Baseline poll establishes slim refresh signature.
    clock += 10 * 60_000;
    assert.equal(await controller.pollCurrent(), true);
    await flush();

    // Mutate entries mid-workout on the phone (same startTime).
    const cur = cloud.current();
    if (mutation === 'add') {
      const extra = structuredClone(cur.entries[0]);
      extra.entryId = 'deadlift_barbell';
      extra.exerciseId = 'deadlift_barbell';
      extra.name = 'Deadlift';
      extra.description = 'Pull with a flat back.';
      extra.imageUrl = '/externalimages/exercises/single/small/deadlift_barbell_single_small.png';
      extra.sets.forEach((s, i) => { s.setId = `dl-s${i}`; });
      extra.warmupSets.forEach((s, i) => { s.setId = `dl-w${i}`; });
      cur.entries.push(extra);
    } else if (mutation === 'remove') {
      cur.entries.pop();
    } else if (mutation === 'reorder') {
      const [first, second] = cur.entries;
      cur.entries[0] = second;
      cur.entries[1] = first;
    }
    cloud.setCurrent(cur);

    clock += 10 * 60_000;
    assert.equal(await controller.pollCurrent(), true, `${mutation}: poll adopts structural change`);
    await flush();

    const plan = controller.plan();
    assert.equal(plan.exercises.length, cur.entries.length, `${mutation}: exercise count matches`);
    for (const ex of plan.exercises) {
      assert.ok(ex.loadingEquipment, `${mutation}: ${ex.entryId} keeps loadingEquipment`);
      assert.ok(ex.imageUrl, `${mutation}: ${ex.entryId} keeps imageUrl`);
      assert.ok(ex.description, `${mutation}: ${ex.entryId} keeps description`);
      if (ex.entryId !== 'deadlift_barbell') {
        assert.ok(ex.exerciseNotes, `${mutation}: ${ex.entryId} keeps exerciseNotes`);
      }
    }

    // Subsequent poll with no further change returns unchanged: true and keeps metadata.
    clock += 10 * 60_000;
    assert.equal(await controller.pollCurrent(), false, `${mutation}: next poll is unchanged`);
    const lastExchange = link.exchanges.filter((e) => e.type === MESSAGE_TYPES.GET_WORKOUT_CURRENT).at(-1);
    assert.equal(lastExchange.reply.payload.unchanged, true, `${mutation}: tiny unchanged reply`);
  }
});

test('mid-workout exercise swap (same entryId, different exerciseId) replaces equipment, image and description', async () => {
  const template = makeRealisticWorkout(null);
  const cloud = createFakeCloud(template, {
    account: { currentGymId: 'gym-1', equipment: EQUIPMENT, exerciseData: makeExerciseData() },
  });
  const link = createPhoneLink(cloud);
  link.setAuto(true);

  let clock = 1_000_000;
  const controller = createWorkoutController({
    mapWorkout: workoutToDayPlan,
    store: createSessionStore(createMemoryStorageAdapter()),
    request: link.request,
    now: () => clock,
  });

  const next = await link.phoneHandle(MESSAGE_TYPES.GET_WORKOUT_NEXT, {});
  controller.loadPlan(workoutToDayPlan(next.payload.workout), { clearStore: true });
  controller.startWorkout();
  await controller.ensureStarted();
  await flush();

  // Swap first exercise (barbell squat) for a dumbbell exercise keeping the same entryId.
  const cur = cloud.current();
  const swapped = cur.entries[0];
  swapped.exerciseId = 'curl_dumbbell';
  swapped.name = 'Goblet Squat';
  swapped.equipment = 'dumbbell';
  swapped.description = 'Hold dumbbell vertically at chest.';
  swapped.imageUrl = '/externalimages/exercises/single/small/goblet_squat.png';
  swapped.warmupSets = [];
  swapped.sets = swapped.sets.map((s) => ({
    ...s,
    weight: '15kg',
    plates: [],
    loading: {
      total: '15kg',
      unit: 'kg',
      exact: true,
      instruction: { type: 'fixed', value: 15, addOn: [] },
    },
  }));
  cloud.setCurrent(cur);

  clock += 10 * 60_000;
  assert.equal(await controller.pollCurrent(), true);
  await flush();

  const ex0 = controller.plan().exercises[0];
  assert.equal(ex0.exerciseId, 'curl_dumbbell');
  assert.equal(ex0.loadingEquipment.isFixed, true, 'swapped dumbbell exercise must not keep barbell equipment');
  assert.equal(ex0.imageUrl, '/externalimages/exercises/single/small/goblet_squat.png');
  assert.equal(ex0.description, 'Hold dumbbell vertically at chest.');
});

test('watch requests a full reply on next poll if a slim refresh had structural mismatch without metadata', async () => {
  let clock = 1_000_000;
  const requests = [];
  const baseFull = makeRealisticWorkout(1_000_000);
  const fullWithExtra = makeRealisticWorkout(1_000_000);
  const extra = structuredClone(fullWithExtra.entries[0]);
  extra.entryId = 'deadlift_barbell';
  extra.exerciseId = 'deadlift_barbell';
  extra.name = 'Deadlift';
  extra.sets.forEach((s, i) => { s.setId = `dl-s${i}`; });
  extra.warmupSets.forEach((s, i) => { s.setId = `dl-w${i}`; });
  fullWithExtra.entries.push(extra);

  // Build a bare slim reply (no gymEquipment, description, imageUrl, exerciseNotes, loading).
  const slimWithExtra = {
    programId: fullWithExtra.programId,
    programName: fullWithExtra.programName,
    dayName: fullWithExtra.dayName,
    startTime: fullWithExtra.startTime,
    dayData: { week: 2, dayInWeek: 1 },
    entries: fullWithExtra.entries.map((e) => ({
      entryId: e.entryId,
      exerciseId: e.exerciseId,
      name: e.name,
      equipment: e.equipment,
      warmupSets: e.warmupSets.map((s) => ({ setId: s.setId, index: s.index, reps: s.reps, weight: s.weight, timer: s.timer })),
      sets: e.sets.map((s) => ({ setId: s.setId, index: s.index, reps: s.reps, weight: s.weight, timer: s.timer })),
    })),
  };

  let pollNum = 0;
  const controller = createWorkoutController({
    mapWorkout: workoutToDayPlan,
    store: createSessionStore(createMemoryStorageAdapter()),
    now: () => clock,
    request: async (type, payload) => {
      if (type === MESSAGE_TYPES.START_WORKOUT) return { payload: { workout: structuredClone(baseFull) } };
      if (type === MESSAGE_TYPES.GET_WORKOUT_CURRENT) {
        requests.push(payload);
        pollNum += 1;
        if (pollNum === 1) return { payload: { workout: structuredClone(slimWithExtra), signature: 'slim-sig' } };
        return { payload: { workout: structuredClone(fullWithExtra), signature: 'full-sig' } };
      }
      return { payload: {} };
    },
  });

  controller.loadPlan(workoutToDayPlan(baseFull), { clearStore: true });
  controller.startWorkout();
  await controller.ensureStarted();

  // First poll receives a slim reply with structural mismatch: watch cannot preserve metadata.
  clock += 10 * 60_000;
  assert.equal(await controller.pollCurrent(), true);
  assert.equal(requests[0].startTime, 1_000_000);

  // Second poll must ask for a full reply (no startTime, no signature) and recover full metadata.
  clock += 10 * 60_000;
  assert.equal(await controller.pollCurrent(), true);
  assert.equal(requests[1].startTime, undefined, 'watch omits startTime to request full reply');
  assert.equal(requests[1].signature, null, 'watch clears signature to request full reply');
  assert.ok(controller.plan().exercises[0].description, 'metadata recovered after full reply');
  assert.ok(controller.plan().exercises[0].imageUrl, 'imageUrl recovered after full reply');
});

test('failed or stale pre-start gym equipment lookup is retried and never caches an empty fallback', async () => {
  let now = 1_000_000;
  let gymsCalls = 0;
  let exerciseDataCalls = 0;
  let failGymsOnce = true;
  let failExerciseDataOnce = false;
  let running = null;

  const client = {
    async getNextWorkout() { return { workout: makeRealisticWorkout(null) }; },
    async startRunningWorkout({ startTime }) {
      running = makeRealisticWorkout(startTime);
      return { workout: structuredClone(running) };
    },
    async getCurrentWorkout() { return { workout: structuredClone(running) }; },
    async listGyms() {
      gymsCalls += 1;
      if (failGymsOnce) {
        failGymsOnce = false;
        throw new Error('offline');
      }
      return GYMS;
    },
    async listEquipment() { return EQUIPMENT; },
    async listExerciseData() {
      exerciseDataCalls += 1;
      if (failExerciseDataOnce) {
        failExerciseDataOnce = false;
        throw new Error('transient');
      }
      return makeExerciseData();
    },
    async listHistory() { return { records: [] }; },
  };

  const service = createWorkoutService({ client, now: () => now });
  const router = createSideRouter({ workoutService: service });

  // 1. Transient listGyms failure during GET_WORKOUT_NEXT must not poison the started workout.
  await router.handle(createMessage({ type: MESSAGE_TYPES.GET_WORKOUT_NEXT, payload: {} }));
  await router.handle(createMessage({ type: MESSAGE_TYPES.START_WORKOUT, payload: { startTime: 1_000_000 } }));
  const cur = await router.handle(createMessage({ type: MESSAGE_TYPES.GET_WORKOUT_CURRENT, payload: {} }));
  assert.equal(gymsCalls, 2, 'listGyms retried after transient failure');
  assert.ok(Array.isArray(cur.payload.workout.gymEquipment), 'gymEquipment attached after retry');

  // 2. Transient listExerciseData failure must not cache an empty fallback.
  await service.discardWorkout?.(1_000_000).catch(() => {});
  const service2 = createWorkoutService({ client, now: () => now });
  failExerciseDataOnce = true;
  const callsBefore = exerciseDataCalls;
  await service2.getNextWorkout();
  // Next full reply must retry exerciseData instead of reusing cached [].
  await service2.startWorkout({ startTime: 2_000_000 });
  assert.ok(exerciseDataCalls >= callsBefore + 2, 'failed exerciseData lookup was retried');

  // 3. Pre-start equipment fetched long before start is refetched when stale.
  const service3 = createWorkoutService({ client, now: () => now });
  const gymsBeforeStale = gymsCalls;
  await service3.getNextWorkout();
  assert.equal(gymsCalls, gymsBeforeStale + 1);
  now += 10 * 60_000; // 10 minutes later, pre-start cache is stale
  await service3.startWorkout({ startTime: 3_000_000 });
  assert.equal(gymsCalls, gymsBeforeStale + 2, 'stale pre-start equipment was refetched');
});

test('START_WORKOUT clears remote settings cache so a new workout reads fresh units and timers', async () => {
  let units = 'kg';
  let settingsCalls = 0;
  let running = null;
  const client = {
    async getNextWorkout() { return { workout: makeRealisticWorkout(null) }; },
    async startRunningWorkout({ startTime }) {
      running = makeRealisticWorkout(startTime);
      return { workout: structuredClone(running) };
    },
    async getCurrentWorkout() { return { workout: structuredClone(running) }; },
    async getSettings() {
      settingsCalls += 1;
      return { units, timers: { warmup: 60, workout: 120, superset: 90 } };
    },
  };
  const service = createWorkoutService({ client, now: () => 1_000_000 });
  const router = createSideRouter({ workoutService: service });

  const s1 = await router.handle(createMessage({ type: MESSAGE_TYPES.GET_SETTINGS, payload: {} }));
  assert.equal(s1.payload.units, 'kg');

  // User changes units on the phone before starting the workout.
  units = 'lb';
  await router.handle(createMessage({ type: MESSAGE_TYPES.START_WORKOUT, payload: { startTime: 1_000_000 } }));
  const s2 = await router.handle(createMessage({ type: MESSAGE_TYPES.GET_SETTINGS, payload: {} }));
  assert.equal(s2.payload.units, 'lb', 'remote settings refetched after START_WORKOUT');
  assert.equal(settingsCalls, 2);
});

test('workout-details keys in-flight requests by workout startTime so concurrent B does not pin A data', async () => {
  const { createWorkoutDetailsLoader } = await import('../app-side/workout-details.js');
  let resolveA;
  let callCount = 0;
  const client = {
    listExerciseData() {
      callCount += 1;
      if (callCount === 1) {
        return new Promise((resolve) => { resolveA = resolve; });
      }
      return Promise.resolve([{ key: 'squat_barbell', notes: 'From B' }]);
    },
    async listHistory() { return { records: [] }; },
  };

  const enrich = createWorkoutDetailsLoader({ client, now: () => 1_000_000 });
  const mk = (startTime) => ({
    workout: { startTime, entries: [{ entryId: 'e1', exerciseId: 'squat_barbell', name: 'Squat', equipment: 'barbell' }] },
  });

  const pA = enrich(mk(100));
  const pB = enrich(mk(200));
  const resB = await pB;
  resolveA([{ key: 'squat_barbell', notes: 'From A' }]);
  await pA;

  assert.equal(resB.workout.entries[0].exerciseNotes, 'From B');
  assert.equal(callCount, 2, 'B launched its own fetch instead of sharing A in-flight request');

  // Subsequent read for B must still return B's data, not overwritten by late A.
  const resB2 = await enrich(mk(200));
  assert.equal(resB2.workout.entries[0].exerciseNotes, 'From B');
});

test('adoptCurrentWorkout stores phone-provided signature so the first poll returns unchanged', async () => {
  const template = makeRealisticWorkout(null);
  const cloud = createFakeCloud(template, {
    account: { currentGymId: 'gym-1', equipment: EQUIPMENT, exerciseData: makeExerciseData() },
  });
  const link = createPhoneLink(cloud);
  link.setAuto(true);

  // Start workout on the phone side first.
  await link.phoneHandle(MESSAGE_TYPES.START_WORKOUT, { startTime: 1_000_000 });

  let clock = 1_000_000;
  const controller = createWorkoutController({
    mapWorkout: workoutToDayPlan,
    store: createSessionStore(createMemoryStorageAdapter()),
    request: link.request,
    now: () => clock,
  });

  // Watch had a WORKOUT_API plan loaded before adopting the running workout from the phone.
  controller.loadPlan(workoutToDayPlan(makeRealisticWorkout(null)), { clearStore: true });

  // Watch adopts the running workout.
  const adopted = await controller.adoptCurrent({ preserveNavigation: false });
  assert.equal(adopted.success, true);
  assert.ok(controller.plan().exercises[0].loadingEquipment, 'adopted workout has full metadata');

  // Very first poll after adoption must hit the phone and return unchanged: true (no extra full reply).
  clock += 10 * 60_000;
  assert.equal(await controller.pollCurrent(), false);
  const currentExchanges = link.exchanges.filter((e) => e.type === MESSAGE_TYPES.GET_WORKOUT_CURRENT);
  assert.equal(currentExchanges.length, 2, 'adopt + first poll');
  assert.equal(currentExchanges[1].reply.payload.unchanged, true);
});

test('clearing session notes on the phone clears them on the watch during slim refresh', async () => {
  const template = makeRealisticWorkout(null);
  const cloud = createFakeCloud(template, {
    account: { currentGymId: 'gym-1', equipment: EQUIPMENT, exerciseData: makeExerciseData() },
  });
  const link = createPhoneLink(cloud);
  link.setAuto(true);

  let clock = 1_000_000;
  const controller = createWorkoutController({
    mapWorkout: workoutToDayPlan,
    store: createSessionStore(createMemoryStorageAdapter()),
    request: link.request,
    now: () => clock,
  });

  const next = await link.phoneHandle(MESSAGE_TYPES.GET_WORKOUT_NEXT, {});
  controller.loadPlan(workoutToDayPlan(next.payload.workout), { clearStore: true });
  controller.startWorkout();
  await controller.ensureStarted();
  await flush();
  assert.ok(controller.view().exerciseDetails.includes('Keep elbows tucked'));

  // Clear session notes on the phone (empty string and null).
  const cur = cloud.current();
  cur.entries[0].notes = '';
  cur.entries[1].notes = null;
  cloud.setCurrent(cur);

  clock += 10 * 60_000;
  assert.equal(await controller.pollCurrent(), true);
  await flush();

  assert.ok(!controller.view().exerciseDetails.includes('Keep elbows tucked'), 'empty string clears session notes on watch');
  assert.equal(controller.plan().exercises[1].notes, '', 'null session notes cleared on watch');
});
