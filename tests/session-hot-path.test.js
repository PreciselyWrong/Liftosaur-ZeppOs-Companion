import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createWorkoutSession, SESSION_STATES } from '../shared/workout-session.js';
import { createWorkoutController } from '../shared/workout-controller.js';
import { createMemoryStorageAdapter, createSessionStore } from '../shared/session-storage.js';
import { workoutToDayPlan } from '../shared/workout-api-plan.js';
import { MESSAGE_TYPES } from '../shared/protocol.js';

function createScriptedPlan() {
  return {
    programId: 'prog-1',
    programName: 'Test Program',
    dayName: 'Day A',
    week: 2,
    dayInWeek: 3,
    programVersion: 5,
    unit: 'kg',
    exercises: [
      {
        index: 1,
        id: 'entry-1',
        entryId: 'entry-1',
        exerciseId: 'squat',
        name: 'Squat',
        equipment: 'barbell',
        loadingEquipment: 'barbell',
        supersetGroup: 'A',
        notes: 'Session squat note',
        exerciseNotes: 'Exercise squat note',
        historyNotes: 'Last time felt strong',
        description: 'Program squat desc',
        imageUrl: 'https://example.com/squat.png',
        hasUpdateScript: true,
        promptedVars: ['feeling'],
        warmupSets: [
          { index: 0, setId: 'w1', targetReps: 5, targetWeight: 60, targetWeightPercent: 50, restSeconds: 30, unit: 'kg' },
          { index: 1, setId: 'w2', targetReps: 3, targetWeight: 80, targetWeightPercent: 70, restSeconds: 30, unit: 'kg' },
        ],
        sets: [
          { index: 1, setId: 's1', targetReps: 5, targetRepsMax: 8, targetWeight: 100, originalWeight: 100, targetRpe: 8, logRpe: true, restSeconds: 90, isAmrap: false, unit: 'kg' },
          { index: 2, setId: 's2', targetReps: 5, targetWeight: 100, targetRpe: 8.5, logRpe: true, restSeconds: 90, isAmrap: true, unit: 'kg' },
        ],
      },
      {
        index: 2,
        id: 'entry-2',
        entryId: 'entry-2',
        exerciseId: 'plank',
        name: 'Side Plank',
        supersetGroup: 'A',
        description: 'Hold steady',
        sets: [
          { index: 1, setId: 't1', targetReps: 1, targetWeight: null, setTimer: 30, isUnilateral: true, restSeconds: 45, unit: 'kg' },
        ],
      },
    ],
  };
}

function createServerWorkout() {
  return {
    programId: 'prog-1',
    programName: 'Direct Program',
    dayName: 'Day A',
    dayData: { week: 1, dayInWeek: 1 },
    startTime: 1000,
    entries: [
      {
        entryId: 'entry-1',
        exerciseId: 'squat',
        name: 'Squat',
        sets: [
          { index: 0, setId: 's1', weight: '100kg', reps: 5, timer: 90 },
          { index: 1, setId: 's2', weight: '100kg', reps: 5, timer: 90 },
        ],
      },
      {
        entryId: 'entry-2',
        exerciseId: 'bench',
        name: 'Bench Press',
        sets: [
          { index: 0, setId: 'b1', weight: '80kg', reps: 5, timer: 90 },
        ],
      },
    ],
  };
}

test('view() returns identical content to unmemoized golden output across scripted workout without mutating plan', () => {
  const golden = JSON.parse(
    fs.readFileSync(new URL('./helpers/session-view-golden.json', import.meta.url), 'utf8')
  );
  const plan = createScriptedPlan();
  const planSnapshotBefore = JSON.stringify(plan);

  const emptySession = createWorkoutSession({ plan: null });
  const results = [];
  results.push(['no-plan', 1000, JSON.parse(JSON.stringify(emptySession.view(1000)))]);

  const s = createWorkoutSession({ plan });
  const snap = (label, t) => results.push([label, t, JSON.parse(JSON.stringify(s.view(t)))]);

  snap('ready', 1000);
  s.startWorkout({ timestamp: 1000 });
  snap('started-warmup', 1000);
  s.skipWarmup({ timestamp: 1500 });
  snap('skipped-w1', 1500);
  s.adjustWeight(1, { timestamp: 2000 });
  s.adjustReps(1, { timestamp: 2100 });
  s.adjustRpe(0.5, { timestamp: 2200 });
  snap('adjusted-w2', 2500);
  s.completeSet({ timestamp: 3000 });
  snap('rest-after-w2', 3500);
  s.pauseRest({ timestamp: 10000 });
  snap('rest-paused', 15000);
  s.resumeRest({ timestamp: 20000 });
  snap('rest-resumed', 25000);
  s.adjustRest(-20, { timestamp: 26000 });
  snap('rest-overtime', 60000);
  s.nextSet({ timestamp: 61000 });
  snap('work-set-1', 61500);
  s.completeSet({ timestamp: 65000 });
  snap('rest-before-superset-timed', 66000);
  s.correctSet({ setId: 's1', weight: 105, reps: 6, timestamp: 67000 });
  snap('after-correction', 67500);
  s.rollbackLastCorrection();
  snap('after-rollback', 68000);
  s.pauseWorkout({ timestamp: 70000, source: 'manual' });
  snap('workout-paused', 75000);
  s.resumeWorkout({ timestamp: 80000, source: 'manual' });
  snap('workout-resumed', 81000);
  s.nextSet({ timestamp: 82000 });
  snap('timed-ready', 82500);
  s.startTimedSet({ timestamp: 83000, getReadySeconds: 5 });
  snap('timed-get-ready', 85000);
  s.advanceTimedSet({ timestamp: 88000 });
  snap('timed-work-left', 95000);
  s.stopTimedSide({ timestamp: 100000, getReadySeconds: 0 });
  snap('timed-work-right', 105000);
  s.stopTimedSide({ timestamp: 112000, getReadySeconds: 0 });
  snap('rest-after-timed', 113000);
  s.addSet({ exerciseIndex: 0, setId: 'added1', timestamp: 114000 });
  snap('after-add-set', 114500);
  s.finishWorkout({ timestamp: 120000 });
  snap('finished', 125000);
  s.cancelWorkout({ timestamp: 130000 });
  snap('cancelled', 130500);

  assert.equal(results.length, golden.length);
  for (let i = 0; i < golden.length; i++) {
    assert.deepEqual(results[i], golden[i], `step ${golden[i][0]} mismatch`);
  }
  // Session must treat the input plan as read-only.
  assert.equal(JSON.stringify(plan), planSnapshotBefore);
});

test('view() memoizes identical revision and time bucket, and cheap accessors match view fields', () => {
  const plan = createScriptedPlan();
  let clock = 1000;
  const controller = createWorkoutController({ mapWorkout: workoutToDayPlan, now: () => clock });
  controller.loadPlan(plan);

  assert.equal(controller.state(), SESSION_STATES.READY);
  assert.equal(controller.getStartedAt(), null);
  assert.equal(controller.hasActiveTimer(), false);
  assert.equal(controller.isTimedSet(), false);
  assert.equal(controller.hasPendingSet(), true);
  assert.equal(controller.getJournalLength(), 0);
  assert.equal(controller.getCompletedSetCount(), 0);
  assert.equal(controller.getElapsedSeconds(), 0);
  assert.equal(controller.getRestTiming(), null);

  const v1 = controller.view(1000);
  const v2 = controller.view(1250);
  assert.strictEqual(v1, v2, 'same revision and same time bucket must return exact same object');

  controller.startWorkout();
  assert.equal(controller.getStartedAt(), 1000);
  assert.equal(controller.getJournalLength(), 1);
  assert.equal(controller.getElapsedSeconds(4500), 3);

  controller.completeSet({ timestamp: 5000 });
  assert.equal(controller.state(), SESSION_STATES.REST);
  assert.equal(controller.getCompletedSetCount(), 1);
  assert.equal(controller.getWorkoutSetWritesCount(), 1);

  const restMid = controller.getRestTiming(10250);
  assert.deepEqual(restMid, { remaining: 25, total: 30, paused: false, overtime: false });
  assert.equal(controller.getRestRemaining(10250), 25);
  assert.equal(controller.getRestTotal(), 30);
  assert.equal(controller.isRestPaused(), false);
  assert.equal(controller.isRestOvertime(10250), false);

  const restOver = controller.getRestTiming(40000);
  assert.deepEqual(restOver, { remaining: -5, total: 30, paused: false, overtime: true });
  assert.equal(controller.isRestOvertime(40000), true);

  // Within the same 1-second rest bucket (250ms ticks), view() returns the exact same object.
  const r1 = controller.view(10100);
  const r2 = controller.view(10350);
  const r3 = controller.view(10600);
  assert.strictEqual(r1, r2);
  assert.strictEqual(r2, r3);
});

test('counting spy proves view build budgets: 0 on rate-gated poll, <=1 per rest tick, <=2 per tap', async () => {
  let clock = 1000;
  const fullBuilds = { count: 0 };
  const allBuilds = { count: 0 };
  const resetCounts = () => {
    fullBuilds.count = 0;
    allBuilds.count = 0;
  };
  const onViewBuild = ({ full }) => {
    allBuilds.count += 1;
    if (full) fullBuilds.count += 1;
  };

  let pollAllowed = false;
  const rateGatedPolicy = {
    beginPoll: () => pollAllowed,
    markSuccess() {},
    markFailure() {},
    markAuthoritativeResponse() {},
    request() {},
  };

  const serverWorkout = createServerWorkout();
  const store = createSessionStore(createMemoryStorageAdapter());
  const controller = createWorkoutController({
    mapWorkout: workoutToDayPlan,
    store,
    now: () => clock,
    refreshPolicy: rateGatedPolicy,
    onChange: () => {},
    onViewBuild,
    request: async (type) => {
      if (type === MESSAGE_TYPES.START_WORKOUT) return { payload: { workout: serverWorkout } };
      if (type === MESSAGE_TYPES.SYNC_WORKOUT_SETS) return { payload: { workout: { startTime: 1000 } } };
      if (type === MESSAGE_TYPES.GET_WORKOUT_CURRENT) return { payload: { unchanged: true } };
      return { payload: {} };
    },
  });

  controller.loadPlan(workoutToDayPlan(serverWorkout), { sync: { mode: 'DIRECT', startConfirmed: true } });
  controller.startWorkout();
  assert.ok(fullBuilds.count >= 1, 'spy must observe full view builds');

  // 1. Tap: edit weight (mutate + persist + notifyChange + UI view read)
  resetCounts();
  controller.adjustWeight(1);
  controller.view(clock);
  assert.ok(fullBuilds.count <= 2, `edit weight triggered ${fullBuilds.count} full builds (max 2)`);
  assert.equal(fullBuilds.count, 1, 'edit weight should only need 1 full build');

  // 2. Tap: complete set -> enters REST (mutate + persist + notifyChange + UI view read)
  resetCounts();
  clock += 1000;
  controller.completeSet();
  controller.view(clock);
  assert.ok(fullBuilds.count <= 2, `completeSet triggered ${fullBuilds.count} full builds (max 2)`);
  assert.equal(fullBuilds.count, 1, 'completeSet should only need 1 full build');
  await controller.syncSets();

  // 3. Rate-gated pollCurrent(): ZERO view builds
  resetCounts();
  pollAllowed = false;
  const polled = await controller.pollCurrent();
  assert.equal(polled, false);
  assert.equal(fullBuilds.count, 0, `rate-gated pollCurrent triggered ${fullBuilds.count} full builds`);
  assert.equal(allBuilds.count, 0, `rate-gated pollCurrent triggered ${allBuilds.count} total builds`);

  // 4. Rest ticks (250ms cadence: pollCurrent + UI view read): <= 1 full build per tick (in fact 0)
  for (let i = 0; i < 8; i++) {
    clock += 250;
    resetCounts();
    await controller.pollCurrent();
    controller.view(clock);
    assert.equal(fullBuilds.count, 0, `rest tick ${i} triggered ${fullBuilds.count} full builds`);
    assert.ok(allBuilds.count <= 1, `rest tick ${i} triggered ${allBuilds.count} total builds`);
  }

  // 5. Tap: nextSet (end rest -> ACTIVE_SET)
  resetCounts();
  clock += 250;
  controller.nextSet();
  controller.view(clock);
  assert.ok(fullBuilds.count <= 2, `nextSet triggered ${fullBuilds.count} full builds (max 2)`);
});

test('deferred server change during rest waits for a reachable poll after nextSet when phone is unreachable', async () => {
  let clock = 1000;
  const initial = createServerWorkout();
  const modified = structuredClone(initial);
  modified.entries[0].sets[0].completed = { weight: '100kg', reps: 5 };
  modified.entries[0].sets[1].reps = 9;

  let currentServer = initial;
  let offline = false;
  let pollCalls = 0;

  const openPolicy = {
    beginPoll: () => true,
    markSuccess() {},
    markFailure() {},
    markAuthoritativeResponse() {},
    request() {},
  };

  const store = createSessionStore(createMemoryStorageAdapter());
  const controller = createWorkoutController({
    mapWorkout: workoutToDayPlan,
    store,
    now: () => clock,
    refreshPolicy: openPolicy,
    request: async (type, payload) => {
      if (type === MESSAGE_TYPES.START_WORKOUT) return { payload: { workout: initial } };
      if (type === MESSAGE_TYPES.SYNC_WORKOUT_SETS) return { payload: { workout: { startTime: 1000 } } };
      if (type === MESSAGE_TYPES.GET_WORKOUT_CURRENT) {
        pollCalls += 1;
        if (offline) throw Object.assign(new Error('offline'), { code: 'NETWORK' });
        const sig = currentServer === modified ? 'sig-modified' : 'sig-initial';
        if (payload?.signature && payload.signature === sig) {
          return { payload: { unchanged: true, signature: sig } };
        }
        return { payload: { workout: structuredClone(currentServer), signature: sig } };
      }
      return { payload: {} };
    },
  });

  controller.loadPlan(workoutToDayPlan(initial), { sync: { mode: 'DIRECT', startConfirmed: true } });
  controller.startWorkout();
  controller.completeSet();
  await controller.syncSets();
  assert.equal(controller.state(), SESSION_STATES.REST);

  currentServer = modified;
  assert.equal(await controller.pollCurrent(), false);
  assert.equal(controller.hasDeferredServerWorkout(), true);

  // Second poll in the same rest gets unchanged without re-downloading.
  const pollsBeforeSecond = pollCalls;
  assert.equal(await controller.pollCurrent(), false);
  assert.equal(pollCalls, pollsBeforeSecond + 1);

  controller.adjustWeight(1);
  assert.equal(controller.view().pending.set.weight, 102.5);

  // Phone drops before rest ends: nextSet only advances the watch, and the held-back plan waits for the phone.
  offline = true;
  controller.nextSet();
  assert.equal(controller.state(), SESSION_STATES.ACTIVE_SET);
  assert.equal(controller.hasDeferredServerWorkout(), true);
  offline = false;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await controller.pollCurrent(), true);
  assert.equal(controller.hasDeferredServerWorkout(), false);
  assert.equal(controller.view().currentSet.targetReps, 9);
  assert.equal(controller.view().currentSet.weight, 102.5, 'local weight adjustment survives adoption');
});

test('deferred server change applies on the poll after nextSet even while another poll is in flight', async () => {
  const initial = createServerWorkout();
  const modified = structuredClone(initial);
  modified.entries[0].sets[0].completed = { weight: '100kg', reps: 5 };
  modified.entries[0].sets[1].reps = 8;

  let pollNumber = 0;
  let releaseInFlightPoll = null;
  const openPolicy = {
    beginPoll: () => true,
    markSuccess() {},
    markFailure() {},
    markAuthoritativeResponse() {},
    request() {},
  };

  const controller = createWorkoutController({
    mapWorkout: workoutToDayPlan,
    store: createSessionStore(createMemoryStorageAdapter()),
    now: () => 1000,
    refreshPolicy: openPolicy,
    request: async (type) => {
      if (type === MESSAGE_TYPES.START_WORKOUT) return { payload: { workout: initial } };
      if (type === MESSAGE_TYPES.SYNC_WORKOUT_SETS) return { payload: { workout: { startTime: 1000 } } };
      if (type === MESSAGE_TYPES.GET_WORKOUT_CURRENT) {
        pollNumber += 1;
        if (pollNumber === 1) {
          return { payload: { workout: structuredClone(modified), signature: 'sig-mod' } };
        }
        return new Promise((resolve) => {
          releaseInFlightPoll = () => resolve({ payload: { unchanged: true, signature: 'sig-mod' } });
        });
      }
      return { payload: {} };
    },
  });

  controller.loadPlan(workoutToDayPlan(initial), { sync: { mode: 'DIRECT', startConfirmed: true } });
  controller.startWorkout();
  controller.completeSet();
  await controller.syncSets();
  assert.equal(await controller.pollCurrent(), false);
  assert.equal(controller.hasDeferredServerWorkout(), true);

  // Start a second poll that stays in flight across nextSet().
  const inFlight = controller.pollCurrent();
  await Promise.resolve();
  assert.ok(releaseInFlightPoll, 'second poll must be in flight');

  controller.nextSet();
  assert.equal(controller.state(), SESSION_STATES.ACTIVE_SET);
  assert.equal(controller.hasDeferredServerWorkout(), true);

  releaseInFlightPoll();
  await inFlight;
  assert.equal(controller.hasDeferredServerWorkout(), false);
  assert.equal(controller.view().currentSet.targetReps, 8);
});

test('phone completing a set during watch rest is not shown again or overwritten when phone drops', async () => {
  const initial = createServerWorkout();
  const phoneCompleted = structuredClone(initial);
  phoneCompleted.entries[0].sets[0].completed = { weight: '100kg', reps: 5 };
  phoneCompleted.entries[0].sets[1].completed = { weight: '105kg', reps: 6 };

  let offline = false;
  const openPolicy = {
    beginPoll: () => true,
    markSuccess() {},
    markFailure() {},
    markAuthoritativeResponse() {},
    request() {},
  };

  const controller = createWorkoutController({
    mapWorkout: workoutToDayPlan,
    store: createSessionStore(createMemoryStorageAdapter()),
    now: () => 1000,
    refreshPolicy: openPolicy,
    request: async (type) => {
      if (type === MESSAGE_TYPES.START_WORKOUT) return { payload: { workout: initial } };
      if (type === MESSAGE_TYPES.SYNC_WORKOUT_SETS) return { payload: { workout: { startTime: 1000 } } };
      if (type === MESSAGE_TYPES.GET_WORKOUT_CURRENT) {
        if (offline) throw Object.assign(new Error('offline'), { code: 'NETWORK' });
        return { payload: { workout: structuredClone(phoneCompleted), signature: 'sig-phone-set' } };
      }
      return { payload: {} };
    },
  });

  controller.loadPlan(workoutToDayPlan(initial), { sync: { mode: 'DIRECT', startConfirmed: true } });
  controller.startWorkout();
  controller.completeSet();
  await controller.syncSets();
  assert.equal(await controller.pollCurrent(), false);
  assert.equal(controller.hasDeferredServerWorkout(), true);

  offline = true;
  controller.nextSet();
  assert.equal(controller.state(), SESSION_STATES.ACTIVE_SET);
  assert.equal(controller.hasDeferredServerWorkout(), true);
  offline = false;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await controller.pollCurrent(), true);
  // Watch must advance past s2 (already completed on phone) to Bench Press (b1).
  assert.equal(controller.view().entryId, 'entry-2');
  assert.equal(controller.view().currentSet.setId, 'b1');
});

test('applyDeferredServerWorkout is synchronous and does not drop a set completed while a reply is in flight', async () => {
  const initial = createServerWorkout();
  const deferredSnapshot = structuredClone(initial);
  deferredSnapshot.entries[0].sets[0].completed = { weight: '100kg', reps: 5 };
  deferredSnapshot.entries[0].sets[1].reps = 8;

  let pollCount = 0;
  let releaseSecondPoll = null;
  const openPolicy = {
    beginPoll: () => true,
    markSuccess() {},
    markFailure() {},
    markAuthoritativeResponse() {},
    request() {},
  };

  const controller = createWorkoutController({
    mapWorkout: workoutToDayPlan,
    store: createSessionStore(createMemoryStorageAdapter()),
    now: () => 1000,
    refreshPolicy: openPolicy,
    request: async (type) => {
      if (type === MESSAGE_TYPES.START_WORKOUT) return { payload: { workout: initial } };
      if (type === MESSAGE_TYPES.SYNC_WORKOUT_SETS) return { payload: { workout: { startTime: 1000 } } };
      if (type === MESSAGE_TYPES.GET_WORKOUT_CURRENT) {
        pollCount += 1;
        if (pollCount === 1) {
          return { payload: { workout: structuredClone(deferredSnapshot), signature: 'sig-def' } };
        }
        return new Promise((resolve) => {
          releaseSecondPoll = () => resolve({ payload: { workout: structuredClone(deferredSnapshot), signature: 'sig-def' } });
        });
      }
      return { payload: {} };
    },
  });

  controller.loadPlan(workoutToDayPlan(initial), { sync: { mode: 'DIRECT', startConfirmed: true } });
  controller.startWorkout();
  controller.completeSet();
  await controller.syncSets();
  assert.equal(await controller.pollCurrent(), false);
  assert.equal(controller.hasDeferredServerWorkout(), true);

  const res = controller.applyDeferredServerWorkout();
  assert.equal(controller.hasDeferredServerWorkout(), false);
  assert.equal(controller.view().currentSet.targetReps, 8);

  // Completing a set immediately after applyDeferredServerWorkout must keep 2 writes / 1 pending
  // even if a transport reply resolves afterwards.
  controller.completeSet();
  if (releaseSecondPoll) {
    releaseSecondPoll();
    await res;
  }
  assert.equal(controller.getWorkoutSetWritesCount(), 2);
  assert.equal(controller.getPendingSetCount(), 1);
});

test('server change reverted within the same rest clears deferral state', async () => {
  const initial = createServerWorkout();
  const baseline = structuredClone(initial);
  baseline.entries[0].sets[0].completed = { weight: '100kg', reps: 5 };
  const modified = structuredClone(baseline);
  modified.entries[0].sets[1].reps = 9;

  let currentServer = baseline;
  let currentSig = 'sig-baseline';
  const openPolicy = {
    beginPoll: () => true,
    markSuccess() {},
    markFailure() {},
    markAuthoritativeResponse() {},
    request() {},
  };

  const controller = createWorkoutController({
    mapWorkout: workoutToDayPlan,
    store: createSessionStore(createMemoryStorageAdapter()),
    now: () => 1000,
    refreshPolicy: openPolicy,
    request: async (type, payload) => {
      if (type === MESSAGE_TYPES.START_WORKOUT) return { payload: { workout: initial } };
      if (type === MESSAGE_TYPES.SYNC_WORKOUT_SETS) return { payload: { workout: { startTime: 1000 } } };
      if (type === MESSAGE_TYPES.GET_WORKOUT_CURRENT) {
        if (payload?.signature && payload.signature === currentSig) {
          return { payload: { unchanged: true, signature: currentSig } };
        }
        return { payload: { workout: structuredClone(currentServer), signature: currentSig } };
      }
      return { payload: {} };
    },
  });

  controller.loadPlan(workoutToDayPlan(initial), { sync: { mode: 'DIRECT', startConfirmed: true } });
  controller.startWorkout();
  // Establish baseline signature before rest.
  currentServer = initial;
  currentSig = 'sig-initial';
  assert.equal(await controller.pollCurrent(), true);
  assert.equal(controller.hasDeferredServerWorkout(), false);

  controller.completeSet();
  await controller.syncSets();
  assert.equal(controller.state(), SESSION_STATES.REST);

  // Adopt baseline during active set or establish known signature: set currentServer to modified during rest.
  currentServer = modified;
  currentSig = 'sig-modified';
  assert.equal(await controller.pollCurrent(), false);
  assert.equal(controller.hasDeferredServerWorkout(), true);

  // Server reverts back to the previously applied signature within the same rest.
  currentServer = initial;
  currentSig = 'sig-initial';
  assert.equal(await controller.pollCurrent(), false);
  assert.equal(controller.hasDeferredServerWorkout(), false);
  assert.equal(controller.getDeferredServerWorkout(), null);
});

test('timedSet.remaining is 0 (not null) when timer phase is REST with no restInfo', () => {
  const plan = {
    programId: 'p',
    unit: 'kg',
    exercises: [
      {
        index: 1,
        entryId: 'e1',
        name: 'Warmup to Timed',
        sets: [
          { index: 1, setId: 's1', targetReps: 5, targetWeight: 20, restSeconds: 30 },
          { index: 2, setId: 's2', targetReps: 1, targetWeight: null, setTimer: 30, restSeconds: 30 },
        ],
      },
    ],
  };
  const s = createWorkoutSession({ plan });
  s.startWorkout({ timestamp: 1000 });
  s.completeSet({ timestamp: 2000 });
  // During rest before timed set s2, startTimedSet puts activeTimer into phase 'REST'.
  s.startTimedSet({ timestamp: 3000, getReadySeconds: 5 });
  assert.equal(s.view(3000).timedSet.phase, 'REST');
  // Calling nextSet clears restInfo while activeTimer stays in phase 'REST'.
  s.nextSet({ timestamp: 4000 });
  const v = s.view(4000);
  assert.equal(v.timedSet.phase, 'REST');
  assert.strictEqual(v.timedSet.remaining, 0);
});

test('held views remain immutable across later mutations and preserve exact enumerable key order', () => {
  const plan = createScriptedPlan();
  const s = createWorkoutSession({ plan });
  s.startWorkout({ timestamp: 1000 });

  const heldBeforeComplete = s.view(1000);
  s.completeSet({ timestamp: 2000 });
  const heldAfterComplete = s.view(2000);

  // Held view must reflect revision-time state even when lazy fields are read after later mutations.
  assert.equal(heldBeforeComplete.overviewExercises[0].completedSetsCount, 0);
  assert.equal(heldBeforeComplete.allCompletedSets.length, 0);
  assert.equal(heldAfterComplete.overviewExercises[0].completedSetsCount, 1);
  assert.equal(heldAfterComplete.allCompletedSets.length, 1);
  assert.equal(heldAfterComplete.allCompletedSets[0].weight, 60);

  // Correcting the completed set must not mutate already-held views.
  s.correctSet({ setId: 'w1', weight: 65, reps: 6, timestamp: 2500 });
  assert.equal(heldAfterComplete.allCompletedSets[0].weight, 60);
  assert.equal(heldAfterComplete.completedSets[0].weight, 60);
  assert.equal(s.view(2500).allCompletedSets[0].weight, 65);

  // Enumerable key order must match the pre-optimization view shape.
  const keys = Object.keys(heldAfterComplete);
  assert.equal(keys.indexOf('overviewExercises'), keys.indexOf('totalExercises') + 1);
  assert.equal(keys.indexOf('allCompletedSets'), keys.indexOf('overviewExercises') + 1);
  assert.equal(keys.indexOf('exerciseDetails'), keys.indexOf('exerciseName') + 1);
  assert.deepEqual(keys.slice(-4), ['currentSet', 'completedSets', 'pending', 'rest']);

  const pendingKeys = Object.keys(heldAfterComplete.pending);
  assert.equal(pendingKeys.indexOf('exerciseDetails'), pendingKeys.indexOf('exerciseName') + 1);

  const restKeys = Object.keys(heldAfterComplete.rest);
  assert.equal(restKeys.indexOf('nextExerciseDetails'), restKeys.indexOf('nextExerciseName') + 1);
});
