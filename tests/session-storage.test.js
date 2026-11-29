import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createSessionStore,
  createMemoryStorageAdapter,
  createWatchFileAdapter,
  SESSION_UNREADABLE,
} from '../shared/session-storage.js';
import { createFakeZosFs } from './helpers/fake-zos-fs.js';

const PLAN = {
  programId: 'p1',
  dayName: 'Semaine 1 - Mardi',
  week: 1,
  dayInWeek: 1,
  unit: 'kg',
  exercises: [{ index: 1, id: 'ex-1', name: 'Squat', sets: [{ index: 1, targetReps: 5 }] }],
};

const JOURNAL = [{ type: 'START_WORKOUT', timestamp: 1000 }];

/** The single LocalStorage value builds up to 0.5.15 stored the whole session in. */
function legacySlot(value = null) {
  const slot = { value };
  slot.read = () => slot.value;
  slot.remove = () => { slot.value = null; };
  return slot;
}

test('stores the plan alongside the journal so a session can be replayed', () => {
  const store = createSessionStore(createMemoryStorageAdapter());
  store.save({ plan: PLAN, journal: JOURNAL, startedAt: 1000 });

  const restored = store.load();
  assert.deepEqual(restored.plan, PLAN);
  assert.deepEqual(restored.journal, JOURNAL);
  assert.equal(restored.startedAt, 1000);
});

test('reports whether there is a session to resume', () => {
  const store = createSessionStore(createMemoryStorageAdapter());
  assert.equal(store.hasSession(), false);

  store.save({ plan: PLAN, journal: JOURNAL });
  assert.equal(store.hasSession(), true);

  store.clear();
  assert.equal(store.hasSession(), false);
  assert.equal(store.load(), null);
});

test('refuses to save a journal with no plan to replay it against', () => {
  const store = createSessionStore(createMemoryStorageAdapter());

  assert.equal(store.save({ plan: null, journal: JOURNAL }), false);
  assert.equal(store.save({ plan: PLAN, journal: null }), false);
  assert.equal(store.load(), null);
});

test('treats a corrupted or foreign snapshot as no session', () => {
  const legacy = legacySlot();
  const store = createSessionStore(createMemoryStorageAdapter(), { legacy });

  legacy.value = '{not json';
  assert.equal(store.load(), null);

  legacy.value = JSON.stringify({ version: 99, plan: PLAN, journal: JOURNAL });
  assert.equal(store.load(), null);

  legacy.value = JSON.stringify({ version: 1, journal: JOURNAL });
  assert.equal(store.load(), null);
});

test('survives an adapter that throws', () => {
  const fail = () => {
    throw new Error('storage unavailable');
  };
  const store = createSessionStore(
    { read: fail, write: fail, append: fail, remove: fail },
    { legacy: { read: fail, remove: fail } }
  );

  // Files that may exist but do not read are not "no session": a new workout must not clear them.
  assert.throws(() => store.load(), (err) => err.code === SESSION_UNREADABLE);
  assert.equal(store.save({ plan: PLAN, journal: JOURNAL }), false);
  store.clear();
});

test('persists direct synchronization progress with the session snapshot', () => {
  const adapter = createMemoryStorageAdapter();
  const store = createSessionStore(adapter);
  const sync = {
    mode: 'DIRECT',
    startConfirmed: true,
    acknowledgedSetCount: 2,
    finishRequestedAt: null,
    discardRequestedAt: null,
  };

  store.save({ plan: PLAN, journal: JOURNAL, startedAt: 1000, sync });

  assert.deepEqual(store.load().sync, sync);
  assert.deepEqual(createSessionStore(adapter).load().sync, sync, 'after a restart');
});

test('loads a version 1 snapshot only as an explicit legacy finalization session', () => {
  const legacy = legacySlot(JSON.stringify({ version: 1, plan: PLAN, journal: JOURNAL, startedAt: 1000 }));

  const restored = createSessionStore(createMemoryStorageAdapter(), { legacy }).load();

  assert.equal(restored.sync.mode, 'LEGACY');
  assert.equal(restored.startedAt, 1000);
});

test('keeps the current session in memory when device storage fails mid-workout', () => {
  let writes = 0;
  const full = () => {
    writes += 1;
    throw new Error('device storage full');
  };
  const store = createSessionStore({ read: () => null, write: full, append: full, remove: () => {} });

  assert.equal(store.save({ plan: PLAN, journal: JOURNAL, startedAt: 1000 }), false, 'a memory-only save is reported');
  assert.equal(store.load().startedAt, 1000);
  assert.equal(writes, 1);

  assert.equal(store.save({ plan: PLAN, journal: [...JOURNAL, { type: 'COMPLETE_SET', timestamp: 2000 }] }), false);
  assert.equal(writes, 2, 'every save tries the watch storage again');
  assert.equal(store.load().journal.length, 2);
});


function largePlanWithNonAscii() {
  const exercises = [];
  for (let i = 0; i < 12; i++) {
    exercises.push({
      index: i + 1,
      entryId: `entry-${i}`,
      id: `ex-${i}`,
      name: `Développé incliné haltères #${i} (séance café)`,
      description: `Contrôle excentrique 3s, pause en bas, montée explosive. Note ${i}: ${'résistance '.repeat(180)}`,
      sets: Array.from({ length: 5 }, (_, s) => ({
        index: s + 1,
        setId: `set-${i}-${s}`,
        targetReps: 8 + (s % 3),
        targetWeight: 60 + i * 2.5,
        timer: 90,
      })),
    });
  }
  return {
    programId: 'prog-large',
    source: 'WORKOUT_API',
    dayName: 'Semaine 3 - Séance complète',
    week: 3,
    dayInWeek: 2,
    unit: 'kg',
    startTime: 1000,
    exercises,
  };
}

test('chunked whole-state write keeps every piece under one third of the plan JSON and skips full read-back', () => {
  const plan = largePlanWithNonAscii();
  const planJsonSize = JSON.stringify(plan).length;
  assert.ok(planJsonSize > 25_000, `expected >25 KB plan, got ${planJsonSize}`);

  const fs = createFakeZosFs();
  let maxSingleWriteBytes = 0;
  let readCallsDuringSave = 0;
  let trackingSave = false;

  const origWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = (opt) => {
    if (trackingSave && typeof opt.data === 'string') {
      maxSingleWriteBytes = Math.max(maxSingleWriteBytes, opt.data.length);
    }
    return origWriteFileSync(opt);
  };
  const origWriteSync = fs.writeSync;
  fs.writeSync = (opt) => {
    if (trackingSave && opt.buffer) {
      maxSingleWriteBytes = Math.max(maxSingleWriteBytes, opt.buffer.byteLength);
    }
    return origWriteSync(opt);
  };
  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = (opt) => {
    if (trackingSave) readCallsDuringSave += 1;
    return origReadFileSync(opt);
  };

  const adapter = createWatchFileAdapter(fs);
  const store = createSessionStore(adapter);
  // Warm up disk state so trackingSave measures only the save's own I/O, not initial readDisk().
  assert.equal(store.load(), null);
  const journal = [{ type: 'START_WORKOUT', timestamp: 1000 }];
  const sync = { mode: 'DIRECT', startConfirmed: true, acknowledgedSetCount: 0 };

  trackingSave = true;
  assert.equal(store.save({ plan, journal, startedAt: 1000, sync }), true);
  trackingSave = false;

  assert.ok(
    maxSingleWriteBytes > 0 && maxSingleWriteBytes < planJsonSize / 3,
    `largest single write ${maxSingleWriteBytes} must be < ${Math.floor(planJsonSize / 3)} (1/3 of ${planJsonSize})`
  );
  assert.equal(readCallsDuringSave, 0, 'chunked write must not read the whole file back');

  // Also overwrite the same plan slot (slot 1 then slot 0) with identical size to ensure no read-back is needed.
  const plan2 = largePlanWithNonAscii();
  assert.equal(store.save({ plan: plan2, journal, startedAt: 1000, sync }), true);
  trackingSave = true;
  assert.equal(store.save({ plan, journal, startedAt: 1000, sync }), true);
  trackingSave = false;
  assert.equal(readCallsDuringSave, 0, 'overwriting same-size slot must not read the whole file back');

  const restored = createSessionStore(createWatchFileAdapter(fs)).load();
  assert.deepEqual(restored.plan, plan);
  assert.deepEqual(restored.journal, journal);
  assert.equal(restored.startedAt, 1000);
  assert.deepEqual(restored.sync, sync);
});

test('loads a fixture written by the previous writer and writes files accepted by the previous reader logic', () => {
  // Fixture generated from the pre-change writer.
  const fixture = {
    'lifto-session-plan-a.dat':
      'P408:92686ec1:{"v":3,"seq":1,"plan":{"programId":"p1","source":"WORKOUT_API","dayName":"S\\u00e9ance Haut",'
      + '"unit":"kg","startTime":1000,"exercises":[{"entryId":"e1","name":"D\\u00e9velopp\\u00e9 couch\\u00e9",'
      + '"description":"Barre \\u00e0 la poitrine, contr\\u00f4le","sets":[{"setId":"s0","targetReps":5,"targetWeight":60}]}]},'
      + '"j":[{"type":"START_WORKOUT","timestamp":1000}],"s":{"mode":"DIRECT","startConfirmed":true},"t":1000}',
    'lifto-session-log.dat':
      '\nR141:71f9c584:{"b":1,"h":"92686ec1","i":0,"k":1,'
      + '"a":[{"type":"COMPLETE_SET","timestamp":2000,"payload":{"setId":"s0","weight":62.5,"reps":5,"unit":"kg"}}]}',
  };
  const oldAdapter = createMemoryStorageAdapter();
  for (const [k, v] of Object.entries(fixture)) oldAdapter.files.set(k, v);
  const loadedOld = createSessionStore(oldAdapter).load();
  assert.equal(loadedOld.plan.dayName, 'Séance Haut');
  assert.equal(loadedOld.plan.exercises[0].name, 'Développé couché');
  assert.equal(loadedOld.journal.length, 2);

  // Previous reader verification logic: ASCII-only, <TAG><LEN>:<FNV1A_HEX>:<body>, valid JSON.
  function previousVerified(text, tag) {
    assert.equal(/[^\x00-\x7f]/.test(text), false, 'stored text must be pure ASCII');
    const header = /^([A-Z])(\d{1,9}):([0-9a-f]{8}):/.exec(text);
    assert.ok(header && header[1] === tag, `invalid header for tag ${tag}`);
    const body = text.slice(header[0].length);
    assert.equal(body.length, Number(header[2]), 'body length must match header');
    let hash = 0x811c9dc5;
    for (let i = 0; i < body.length; i++) hash = Math.imul(hash ^ body.charCodeAt(i), 0x01000193);
    const sum = (hash >>> 0).toString(16).padStart(8, '0');
    assert.equal(sum, header[3], 'FNV-1a checksum must match header');
    return JSON.parse(body);
  }

  const fs = createFakeZosFs();
  const store = createSessionStore(createWatchFileAdapter(fs));
  const plan = largePlanWithNonAscii();
  const journal = [{ type: 'START_WORKOUT', timestamp: 1000 }];
  assert.equal(store.save({ plan, journal, startedAt: 1000, sync: { mode: 'DIRECT' } }), true);
  // Force a fold into S by appending > 6000 bytes.
  for (let i = 0; i < 80; i++) {
    journal.push({ type: 'ADJUST_WEIGHT', timestamp: 2000 + i, payload: { delta: 1 } });
    assert.equal(store.save({ plan, journal, startedAt: 1000, sync: { mode: 'DIRECT' } }), true);
  }

  const planFile = [...fs.files.keys()].find((k) => k.includes('-plan-'));
  const stateFile = [...fs.files.keys()].find((k) => /-[ab]\.dat$/.test(k) && !k.includes('-plan-'));
  assert.ok(planFile, 'expected plan file');
  assert.ok(stateFile, 'expected folded state file');
  const parsedPlan = previousVerified(fs.files.get(planFile), 'P');
  assert.deepEqual(parsedPlan.plan, plan);
  const parsedState = previousVerified(fs.files.get(stateFile), 'S');
  assert.ok(parsedState.j.length > 1 && parsedState.j.length <= journal.length);
  assert.equal(createSessionStore(createWatchFileAdapter(fs)).load().journal.length, journal.length);
});

test('when isMemoryLow is true, prefers journal appends over folding while never postponing the only durable copy', () => {
  const fs = createFakeZosFs();
  let low = true;
  const writes = [];
  const origOpenSync = fs.openSync;
  fs.openSync = (opt) => {
    writes.push(opt.path);
    return origOpenSync(opt);
  };
  const store = createSessionStore(createWatchFileAdapter(fs), { isMemoryLow: () => low });
  const plan = PLAN;
  const journal = [{ type: 'START_WORKOUT', timestamp: 1000 }];

  // Initial save has no durable copy on disk yet: must write P even when memory is low.
  assert.equal(store.save({ plan, journal, startedAt: 1000 }), true);
  assert.ok(writes.some((p) => p.includes('-plan-')), 'initial plan write must not be postponed');
  writes.length = 0;

  // Exceed LOG_MIN (6000 bytes) while memory is low: must keep appending to log, no S fold.
  for (let i = 0; i < 100; i++) {
    journal.push({ type: 'ADJUST_WEIGHT', timestamp: 2000 + i, payload: { delta: i } });
    assert.equal(store.save({ plan, journal, startedAt: 1000 }), true);
  }
  assert.equal(
    writes.some((p) => /-[ab]\.dat$/.test(p) && !p.includes('-plan-')),
    false,
    'must not fold into S while memory is low'
  );
  assert.deepEqual(createSessionStore(createWatchFileAdapter(fs)).load().journal, journal);

  // Once memory pressure clears, the next save folds the log into S.
  low = false;
  journal.push({ type: 'ADJUST_WEIGHT', timestamp: 9999, payload: { delta: 1 } });
  assert.equal(store.save({ plan, journal, startedAt: 1000 }), true);
  assert.ok(
    [...fs.files.keys()].some((p) => /-[ab]\.dat$/.test(p) && !p.includes('-plan-')),
    'should fold into S once memory is no longer low'
  );
});

test('caps the log and folds even when isMemoryLow stays true', () => {
  const fs = createFakeZosFs();
  const store = createSessionStore(createWatchFileAdapter(fs), { isMemoryLow: () => true });
  const plan = { id: 1, source: 'WORKOUT_API', pad: 'p'.repeat(19_000) };
  const journal = [];
  let maxLog = 0;
  for (let i = 0; i < 400; i++) {
    journal.push({ type: 'COMPLETE_SET', timestamp: 1000 + i, payload: { setId: `s${i}`, reps: 5 } });
    assert.equal(store.save({ plan, journal: journal.slice(), startedAt: 1000 }), true);
    maxLog = Math.max(maxLog, (fs.files.get('lifto-session-log.dat') ?? '').length);
  }
  assert.ok(maxLog < 25_000, `log must stay bounded under persistent low memory, reached ${maxLog} bytes`);
  assert.ok(
    [...fs.files.keys()].some((p) => /-[ab]\.dat$/.test(p) && !p.includes('-plan-')),
    'expected a folded state copy even under persistent low memory'
  );
  assert.equal(createSessionStore(createWatchFileAdapter(fs)).load().journal.length, 400);
});

test('chunked serialization matches JSON.stringify when toJSON returns undefined', () => {
  const fs = createFakeZosFs();
  const store = createSessionStore(createWatchFileAdapter(fs));
  const plan = {
    programId: 'p-tojson',
    source: 'WORKOUT_API',
    omitted: { toJSON: () => undefined },
    kept: 42,
    arr: [{ toJSON: () => undefined }, 'ok'],
    when: new Date(1000),
  };
  assert.equal(store.save({ plan, journal: [], startedAt: 1000 }), true);
  const loaded = createSessionStore(createWatchFileAdapter(fs)).load();
  assert.deepEqual(loaded.plan, JSON.parse(JSON.stringify(plan)));
  assert.equal('omitted' in loaded.plan, false, 'property whose toJSON returns undefined must be omitted');
});

test('baseSize matches between write and reload for non-ASCII journals', () => {
  // Each event has ~120 non-ASCII chars: unescaped ~160 chars, ASCII-escaped ~760 chars.
  // 10 events -> unescaped ~1600 (< LOG_MIN=6000), ASCII-escaped ~7600 (> LOG_MIN=6000).
  const nonAsciiEvent = (i) => ({
    type: 'NOTE',
    timestamp: 1000 + i,
    payload: { text: 'é'.repeat(120) },
  });
  const journal = Array.from({ length: 10 }, (_, i) => nonAsciiEvent(i));
  const plan = { programId: 'p-ascii', source: 'WORKOUT_API', dayName: 'Test', exercises: [] };

  const runAfterBase = (reloadFirst) => {
    const fs = createFakeZosFs();
    let store = createSessionStore(createWatchFileAdapter(fs));
    assert.equal(store.save({ plan, journal: journal.slice(), startedAt: 1000 }), true);
    let activePlan = plan;
    if (reloadFirst) {
      store = createSessionStore(createWatchFileAdapter(fs));
      activePlan = store.load().plan;
    }
    const next = journal.slice();
    let foldedAt = -1;
    for (let i = 0; i < 80; i++) {
      next.push({ type: 'COMPLETE_SET', timestamp: 2000 + i, payload: { setId: `s${i}`, reps: 5 } });
      assert.equal(store.save({ plan: activePlan, journal: next.slice(), startedAt: 1000 }), true);
      if (foldedAt < 0 && [...fs.files.keys()].some((k) => /-[ab]\.dat$/.test(k) && !k.includes('-plan-'))) {
        foldedAt = i;
      }
    }
    return foldedAt;
  };

  const foldedDirect = runAfterBase(false);
  const foldedAfterReload = runAfterBase(true);
  assert.ok(foldedDirect > 0, 'expected fold to occur');
  assert.equal(foldedAfterReload, foldedDirect, 'fold threshold must match after reload');
});
