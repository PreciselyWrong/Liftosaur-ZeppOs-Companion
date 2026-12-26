import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createWorkoutController } from '../shared/workout-controller.js';
import { createWorkoutSession } from '../shared/workout-session.js';
import { createNativePauseReconciler } from '../shared/workout-extension-metrics.js';
import { createCompactPlanAdapter, withCompactAccept } from '../shared/compact-plan.js';
import { createMemoryStorageAdapter, createSessionStore } from '../shared/session-storage.js';
import { buildApiWorkout, createFakeCloud, createPhoneLink, flush } from './helpers/phone-harness.js';

// The real router, service, compact codec and session store, against the fake cloud.
function rig(template, { units = 'kg' } = {}) {
  const cloud = createFakeCloud(template);
  cloud.client.getSettings = async () => ({ units });
  const link = createPhoneLink(cloud);
  link.setAuto(true);
  const files = createMemoryStorageAdapter();
  const phone = { down: false };
  let clock = 1_700_000_000_000;
  const launch = () => createWorkoutController({
    store: createSessionStore(files), now: () => clock, planAdapter: createCompactPlanAdapter(),
    request: (type, payload) => phone.down
      ? Promise.reject(Object.assign(new Error('Phone request timeout'), { code: 'NETWORK' }))
      : link.request(type, withCompactAccept(type, payload || {})),
  });
  return {
    cloud, phone, launch,
    async start() {
      const controller = launch();
      const reply = await link.request('GET_WORKOUT_NEXT', { accept: 1 });
      controller.loadPlan(createCompactPlanAdapter().dayPlan(reply.payload.plan));
      controller.startWorkout();
      await flush();
      return controller;
    },
    async poll(controller) { clock += 121_000; await controller.pollCurrent(); await flush(); },
    async complete(controller) { clock += 5000; controller.completeSet(); await flush(); },
  };
}

test('a failed discard is dropped once another set is logged, and kept until then', async () => {
  const { cloud, phone, launch, start, complete } = rig(buildApiWorkout([[0, 3]]));
  const controller = await start();
  phone.down = true;
  await assert.rejects(controller.discardWorkoutRemote());
  phone.down = false;
  const early = launch();
  early.restore();
  assert.notEqual(early.sync().discardRequestedAt, null, 'an untouched workout still retries the discard');

  await complete(controller);
  const relaunched = launch();
  relaunched.restore();
  assert.equal(relaunched.sync().discardRequestedAt, null);
  assert.equal(relaunched.canCorrectLastSet().allowed, true);
  assert.equal(cloud.completedSets().length, 1);
});

for (const [units, unit, weight, dialled] of [['kg', 'lb', 45, 47.5], ['lb', 'kg', 60, 65]]) {
  test(`a ${unit} weight dialled on a ${units} account survives a plan adoption`, async () => {
    const template = buildApiWorkout([[0, 3], [0, 1]], { unit });
    template.entries[0].sets.forEach((set) => { set.weight = `${weight}${unit}`; });
    const { cloud, start, poll, complete } = rig(template, { units });
    const controller = await start();
    await complete(controller);
    controller.adjustWeight(1);
    controller.nextSet();
    await flush();
    await poll(controller);
    assert.equal(controller.view().currentSet.weight, dialled);
    await complete(controller);
    assert.equal(cloud.log.at(-1).completed.weight, `${dialled}${unit}`);
  });
}

test('a warmup skipped on the watch then ticked on the phone leaves every work set to do', async () => {
  const { cloud, start, poll, complete } = rig(buildApiWorkout([[1, 3]]));
  const controller = await start();
  controller.skipWarmup();
  cloud.current().entries[0].warmupSets[0].completed = { reps: 5, weight: '20kg' };
  await poll(controller);
  for (let i = 0; i < 3; i += 1) {
    assert.notEqual(controller.state(), 'FINISHED');
    await complete(controller);
    controller.nextSet();
    await flush();
  }
  assert.equal(controller.state(), 'FINISHED');
  assert.deepEqual(cloud.current().entries[0].sets.filter((set) => !set.completed), []);
});

test('a set unticked on the phone comes back on the watch', async () => {
  const { cloud, start, poll, complete } = rig(buildApiWorkout([[0, 3]]));
  const controller = await start();
  await poll(controller);
  const first = controller.view().currentSet.setId;
  await complete(controller);
  cloud.current().entries[0].sets[0].completed = null;
  controller.nextSet();
  await flush();
  await poll(controller);
  await poll(controller);
  assert.equal(controller.view().totalCompletedSetsCount, 0);
  assert.equal(controller.view().currentSet.setId, first);
});

test('a native pause detected after the rest started never lengthens the rest', () => {
  const sets = ['a', 'b'].map((setId) => ({ setId, targetReps: 5, targetWeight: 50, restSeconds: 90 }));
  const session = createWorkoutSession({ plan: { programId: 'p', unit: 'kg', exercises: [{ entryId: 'e', name: 'E', sets }] } });
  session.startWorkout({ timestamp: 0 });
  const reconciler = createNativePauseReconciler();
  reconciler.sample({ durationSeconds: 60, timestamp: 60_000 });
  reconciler.loseFocus({ timestamp: 60_000 });
  session.completeSet({ timestamp: 310_000 });
  for (const { type, timestamp } of reconciler.sample({ durationSeconds: 70, timestamp: 311_000 })) {
    session[type === 'pause' ? 'pauseWorkout' : 'resumeWorkout']({ timestamp, source: 'native' });
  }
  assert.ok(session.getRestRemaining(311_000) <= 90, `${session.getRestRemaining(311_000)} s left`);
});

test('both watch apps label a weight with the unit of its own set', () => {
  for (const file of ['../page/common/index.js', '../data-widget/common/index.js']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /weightStepperDisplay\(set\??\.weight, view\.unit/, file);
  }
});
