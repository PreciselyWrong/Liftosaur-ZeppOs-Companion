import assert from 'node:assert/strict';
import test from 'node:test';
import { MESSAGE_TYPES, createMessage } from '../shared/protocol.js';
import { createSideRouter } from '../app-side/router.js';
import {
  WORKOUT_DIAGNOSTICS_KEY,
  WORKOUT_DIAGNOSTICS_ENABLED_KEY,
  WORKOUT_DIAGNOSTIC_CODES as CODES,
  summarizeWorkoutHealth,
  withoutDiagnosticSteps,
} from '../shared/workout-diagnostics.js';
import { createWatchDiagnostics } from '../shared/watch-diagnostics.js';
import { createSessionStore, createMemoryStorageAdapter } from '../shared/session-storage.js';

function kv(initial = []) {
  const map = new Map(initial);
  return { map, getItem: (key) => map.get(key), setItem: (key, value) => map.set(key, value), removeItem: (key) => map.delete(key) };
}

const watchRecorder = (providers = {}) => createWatchDiagnostics(kv(), () => 1_000_000, () => null, providers);
const BUILD = { build: () => ({ appVersion: '0.5.16', appCode: 52, product: 'workout', firmware: '9' }) };

test('the watch sends its health summary even with diagnostics off, and no steps', () => {
  const diagnostics = watchRecorder(BUILD);
  diagnostics.record(CODES.BOOT);
  diagnostics.record(CODES.ACTION_TAP, { action: 'COMPLETE_SET' });
  diagnostics.noteSaveFailure('write');
  const upload = diagnostics.prepareUpload();
  const { diagnostics: sent } = upload.payload;
  assert.equal(sent.lines, undefined);
  assert.equal(sent.events, undefined);
  assert.equal(sent.health.run.saveFailures, 1);
  assert.equal(sent.health.run.saveFailure, 'write');
  assert.deepEqual(sent.health.runtime, { appVersion: '0.5.16', appCode: 52 }, 'the build only, nothing else of the device');
  upload.commit();
  assert.deepEqual(diagnostics.prepareUpload().payload, {}, 'nothing changed since the upload');
  diagnostics.noteSaveFailure('unreadable');
  const patch = diagnostics.prepareUpload().payload.diagnostics.health.run;
  assert.equal(patch.saveFailures, 2);
  assert.equal(patch.saveFailure, 'unreadable');
});

test('the watch asks no diagnostics provider while the opt-in is off', () => {
  const forbidden = () => assert.fail('provider must not be called when disabled');
  const diagnostics = watchRecorder({ runtime: forbidden, context: forbidden });
  diagnostics.record(CODES.BOOT);
  diagnostics.prepareUpload();
});

test('a failed session save is counted once, with its kind, by the session store hook', () => {
  const failures = [];
  const store = createSessionStore(createMemoryStorageAdapter(), { onFail: (kind) => failures.push(kind) });
  const plan = { programId: 'p', unit: 'kg', exercises: [] };
  assert.equal(store.save({ plan, journal: [] }), true);
  assert.deepEqual(failures, []);
  const files = {
    ...createMemoryStorageAdapter(),
    read: () => null,
    write: () => { throw new Error('ENOSPC'); },
    append: () => { throw new Error('ENOSPC'); },
    remove() {},
  };
  const failing = createSessionStore(files, { onFail: (kind) => failures.push(kind) });
  assert.equal(failing.save({ plan, journal: [] }), false);
  assert.deepEqual(failures, ['write']);
  const unreadable = createSessionStore({ ...files, read: () => { throw new Error('EIO'); } }, { onFail: (kind) => failures.push(kind) });
  assert.equal(unreadable.save({ plan, journal: [] }), false);
  assert.deepEqual(failures, ['write', 'unreadable']);
});

test('a failure callback that throws never changes the save result nor counts the failure twice', () => {
  const plan = { programId: 'p', unit: 'kg', exercises: [] };
  const base = { ...createMemoryStorageAdapter(), read: () => null, remove() {} };
  const cases = {
    write: { ...base, write: () => { throw new Error('ENOSPC'); }, append: () => { throw new Error('ENOSPC'); } },
    unreadable: { ...base, read: () => { throw new Error('EIO'); } },
  };
  for (const [kind, files] of Object.entries(cases)) {
    const calls = [];
    const store = createSessionStore(files, { onFail: (reported) => { calls.push(reported); throw new Error('diagnostics broke'); } });
    assert.equal(store.save({ plan, journal: [] }), false, kind);
    assert.deepEqual(calls, [kind], `${kind} is reported once`);
  }
});

const HEALTH = {
  version: 1, seq: 3, unclean: 0,
  run: { at: 65_432, minFree: 200_000, imageRequests: 4, saveWorstMs: 90, saveFailures: 2, saveFailure: 'write', secret: 9, exerciseName: 'Bench' },
  runtime: { appVersion: '0.5.16', appCode: 52, firmware: '9.9' },
};

async function settingsReply(initial, payload) {
  const store = kv(initial);
  const router = createSideRouter({ workoutService: { getSettings: async () => ({}) }, diagnosticsStorage: store });
  await router.handle(createMessage({ type: MESSAGE_TYPES.GET_SETTINGS, payload }));
  return store;
}

test('the phone keeps the health summary without consent, and never the steps', async () => {
  const store = await settingsReply([], { diagnostics: { version: 1, events: [{ at: 1, code: CODES.SET_TAP }], health: HEALTH } });
  const stored = JSON.parse(store.map.get(WORKOUT_DIAGNOSTICS_KEY));
  assert.deepEqual(stored.events, []);
  assert.equal(stored.health.run.saveFailures, 2);
  assert.equal(stored.health.run.saveFailure, 'write');
  assert.doesNotMatch(JSON.stringify(stored), /Bench|secret|firmware/);
  assert.deepEqual(summarizeWorkoutHealth(store.map.get(WORKOUT_DIAGNOSTICS_KEY)), {
    at: 60_000, minFree: 200_000, imageRequests: 4, imageRefusals: undefined, imageFailures: undefined,
    saveWorstMs: 90, renderWorstMs: undefined, saveFailures: 2, saveFailure: 'write', appVersion: '0.5.16', appCode: 52,
  });
});

test('without the opt-in the phone stores the minute of the runs, not the millisecond', async () => {
  const health = { ...HEALTH, previous: { at: 123_456_789, minFree: 100, clean: true } };
  const off = JSON.parse((await settingsReply([], { diagnostics: { version: 1, health } })).map.get(WORKOUT_DIAGNOSTICS_KEY)).health;
  assert.equal(off.run.at, 60_000);
  assert.equal(off.previous.at, 123_420_000);
  assert.equal(off.previous.minFree, 100, 'nothing else changes');
  const on = JSON.parse((await settingsReply([[WORKOUT_DIAGNOSTICS_ENABLED_KEY, 'true']], { diagnostics: { version: 1, health } })).map.get(WORKOUT_DIAGNOSTICS_KEY)).health;
  assert.equal(on.run.at, 65_432, 'with diagnostics on the precision stays');
  assert.equal(on.previous.at, 123_456_789);
});

test('a payload without a usable health summary stores nothing without consent', async () => {
  const store = await settingsReply([], { diagnostics: { version: 1, events: [{ at: 1, code: CODES.SET_TAP }] } });
  assert.equal(store.map.has(WORKOUT_DIAGNOSTICS_KEY), false);
  const garbage = await settingsReply([], { diagnostics: { version: 1, health: { version: 7 } } });
  assert.equal(garbage.map.has(WORKOUT_DIAGNOSTICS_KEY), false);
});

test('with consent the steps are still folded in and the health summary updated', async () => {
  const store = await settingsReply([[WORKOUT_DIAGNOSTICS_ENABLED_KEY, 'true']], {
    diagnostics: { version: 1, events: [{ at: 1_000, code: CODES.SET_TAP }], health: HEALTH },
  });
  const stored = JSON.parse(store.map.get(WORKOUT_DIAGNOSTICS_KEY));
  assert.equal(stored.events.length, 1);
  assert.equal(stored.health.run.saveFailures, 2);
});

test('turning the log off drops the steps and keeps the health summary', () => {
  const report = JSON.stringify({
    version: 1,
    events: [{ at: 1_000, code: CODES.SET_TAP }],
    previousRuns: [{ events: [{ at: 900, code: CODES.RENDER_START }] }],
    details: { runtime: { appVersion: '0.5.16', appCode: 52 }, lastAction: { at: 1, context: { action: 'COMPLETE_SET' } } },
    health: HEALTH,
  });
  const kept = JSON.parse(withoutDiagnosticSteps(report));
  assert.deepEqual(kept.events, []);
  assert.equal(kept.previousRuns, undefined);
  assert.equal(kept.details.lastAction, undefined);
  assert.equal(kept.health.run.saveFailures, 2);
  assert.equal(summarizeWorkoutHealth(JSON.stringify(kept)).appVersion, '0.5.16');
  assert.equal(withoutDiagnosticSteps('saved'), null);
  assert.equal(withoutDiagnosticSteps(JSON.stringify({ version: 1, events: [] })), null);
});

test('a save that fails on the watch reaches the phone summary with the build, diagnostics off', async () => {
  const { loadWatchPage } = await import('./helpers/watch-page.js');
  const { createFakeZosFs } = await import('./helpers/fake-zos-fs.js');
  const { buildApiWorkout, createFakeCloud, createPhoneLink, flush } = await import('./helpers/phone-harness.js');
  const { createWorkoutService } = await import('../app-side/workout-service.js');
  const { createDummyProgramService } = await import('../app-side/dummy-program-service.js');
  const cloud = createFakeCloud(buildApiWorkout([[0, 2]]));
  await cloud.client.startRunningWorkout({ startTime: 1_700_000_000_000 - 60_000 });
  const store = kv();
  const catalogService = { ...createDummyProgramService(), mode: 'CLOUD' };
  const link = createPhoneLink(cloud, {
    workoutService: createWorkoutService({ client: cloud.client, catalogService }),
    diagnosticsStorage: store,
  });
  link.setAuto(true);
  const fs = createFakeZosFs();
  const app = { getPackageInfo: () => ({ version: { name: '0.5.16', code: 52 } }), getPerformance: () => ({}) };
  const watch = await loadWatchPage('workout', { link, start: 1_700_000_000_000, fs, app });
  await flush();
  watch.clock.advance(2000);
  await flush();
  fs.fault = ({ kind, path }) => (kind !== 'remove' && String(path).includes('lifto-ext-session') ? 'throw' : null);
  const done = watch.screen.widgets.find((w) => w.visible && w.props.text === 'Done');
  done.props.click_func(done);
  await flush();
  fs.fault = () => null;
  watch.page.onPause();
  watch.page.onResume();
  await flush();
  // The report leaves a few quiet seconds after the launch.
  watch.clock.advance(6000);
  await flush();
  const summary = summarizeWorkoutHealth(store.map.get(WORKOUT_DIAGNOSTICS_KEY));
  assert.ok(summary, 'the phone holds a health summary although diagnostics are off');
  assert.ok(summary.saveFailures >= 1, JSON.stringify(summary));
  assert.equal(summary.saveFailure, 'write');
  assert.equal(summary.appVersion, '0.5.16');
  assert.equal(JSON.parse(store.map.get(WORKOUT_DIAGNOSTICS_KEY)).events.length, 0);
});
