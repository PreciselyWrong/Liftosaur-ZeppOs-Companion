/**
 * Failures the watch file API allows and a lifter must never pay for with a set: a file that
 * exists but cannot be read at launch, writes that return without landing, an append flag the
 * firmware ignores, a removal that is not one, and a downgrade to 0.5.15 and back.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMemoryStorageAdapter, createSessionStore, createWatchFileAdapter, SESSION_UNREADABLE,
} from '../shared/session-storage.js';
import { createWorkoutController } from '../shared/workout-controller.js';
import { workoutToDayPlan } from '../shared/workout-api-plan.js';
import { createFakeZosFs } from './helpers/fake-zos-fs.js';

const plan = (id) => ({ id, source: 'WORKOUT_API', pad: 'p'.repeat(19_000) });
const set = (n) => ({ type: 'COMPLETE_SET', timestamp: 1000 + n, payload: { setId: `s${n}`, reps: 5 } });
const sets = (count, from = 0) => Array.from({ length: count }, (_, index) => set(from + index));
const seqOf = (text) => Number(/"seq":(\d+)/.exec(text)?.[1] ?? -1);
const quiet = (t) => t.mock.method(console, 'log', () => {});

function newestStateCopy(files) {
  return [...files.keys()]
    .filter((name) => /-[ab]\.dat$/.test(name) && !name.includes('-plan-'))
    .sort((a, b) => seqOf(files.get(b)) - seqOf(files.get(a)))[0];
}

function assertUnreadable(store) {
  assert.throws(() => store.load(), (err) => err.code === SESSION_UNREADABLE);
}

test('a session file that exists but cannot be read at launch is reported, kept, and restored once it reads', (t) => {
  quiet(t);
  const memory = createMemoryStorageAdapter();
  let unreadable = null;
  // The platform returns undefined for "file failed to be read", and may throw (out of memory).
  const files = { ...memory, read: (name) => (name === unreadable ? undefined : memory.read(name)) };
  const p = plan(1);
  let store = createSessionStore(files);
  let journal = [];
  for (let index = 0; index < 200; index++) {
    journal = [...journal, set(index)];
    assert.equal(store.save({ plan: p, journal }), true);
  }
  unreadable = newestStateCopy(memory.files);
  const before = new Map(memory.files);

  store = createSessionStore(files);
  assertUnreadable(store);
  // The app carries on with a new workout: nothing on the watch may be written over or removed.
  store.clear();
  let other = [];
  for (let index = 0; index < 80; index++) {
    other = [...other, set(1000 + index)];
    assert.equal(store.save({ plan: plan(2), journal: other }), false, 'a save that cannot reach the files says so');
  }
  store.clear();
  assert.deepEqual(memory.files, before);

  unreadable = null;
  assert.deepEqual(createSessionStore(files).load().journal, journal);
});

test('an unreadable plan copy is a failure, not "no session", and a new workout cannot clear it', (t) => {
  quiet(t);
  const memory = createMemoryStorageAdapter();
  let unreadable = null;
  const files = {
    ...memory,
    read: (name) => {
      if (name === unreadable) throw new Error('out of memory');
      return memory.read(name);
    },
  };
  const store = createSessionStore(files);
  store.save({ plan: plan(1), journal: sets(3) });
  unreadable = 'lifto-session-plan-a.dat';
  const before = new Map(memory.files);

  const controller = createWorkoutController({ mapWorkout: workoutToDayPlan, store: createSessionStore(files), now: () => 5000 });
  const restored = controller.restore();
  assert.equal(restored.success, false);
  assert.equal(restored.reason, 'UNREADABLE');
  assert.equal(controller.isSaveFailing(), true, 'the lifter is told the watch is not saving');

  controller.loadPlan(workoutToDayPlan({
    programId: 'p', dayName: 'Other', dayData: { week: 1, dayInWeek: 1 }, startTime: 5000,
    entries: [{ entryId: 'e', exerciseId: 'Squat', name: 'Squat', sets: [{ index: 0, setId: 'x', weight: '20kg', reps: 5 }] }],
  }), { clearStore: true });
  controller.startWorkout();
  controller.completeSet();
  assert.equal(controller.isSaveFailing(), true);
  assert.deepEqual(memory.files, before);

  unreadable = null;
  assert.deepEqual(createSessionStore(files).load().journal, sets(3));
});

test('through the watch adapter, a present file that reads as undefined blocks writes until it reads', (t) => {
  quiet(t);
  const fs = createFakeZosFs();
  const store = createSessionStore(createWatchFileAdapter(fs));
  const p = plan(1);
  let journal = [];
  for (let index = 0; index < 120; index++) {
    journal = [...journal, set(index)];
    assert.equal(store.save({ plan: p, journal }), true);
  }
  fs.unreadable.add(newestStateCopy(fs.files));
  const before = new Map(fs.files);
  const blocked = createSessionStore(createWatchFileAdapter(fs));
  assertUnreadable(blocked);
  assert.equal(blocked.save({ plan: plan(2), journal: sets(2, 500) }), false);
  blocked.clear();
  assert.deepEqual(fs.files, before);

  fs.unreadable.clear();
  assert.deepEqual(createSessionStore(createWatchFileAdapter(fs)).load().journal, journal);
  // A file that is missing is just missing.
  assert.equal(createSessionStore(createWatchFileAdapter(createFakeZosFs())).load(), null);
});

// --- 0.5.15 and back ---

function legacySlot(value) {
  const slot = { value, removed: 0 };
  return Object.assign(slot, {
    read: () => slot.value,
    remove: () => { slot.value = null; slot.removed += 1; },
  });
}
const legacyValue = (p, journal) => JSON.stringify({ version: 2, plan: p, journal, startedAt: 1, sync: { mode: 'DIRECT' } });

test('a session 0.5.15 logged after this build stored one in files wins, and neither is removed unverified', (t) => {
  quiet(t);
  const files = createMemoryStorageAdapter();
  createSessionStore(files).save({ plan: plan(1), journal: sets(3) });
  // Downgrade: 0.5.15 sees no LocalStorage session and logs a new one there.
  const legacy = legacySlot(legacyValue(plan(2), sets(12, 100)));
  const value = legacy.value;

  const store = createSessionStore(files, { legacy });
  const loaded = store.load();
  assert.equal(loaded.plan.id, 2);
  assert.deepEqual(loaded.journal, sets(12, 100));
  assert.equal(store.save({ ...loaded, journal: [...loaded.journal, set(200)] }), true);
  assert.deepEqual(createSessionStore(files).load().journal, [...sets(12, 100), set(200)]);
  assert.equal(legacy.value, null, 'removed once the files gave it back');

  // A value that changed after this run read it is not the one it migrated.
  const files2 = createMemoryStorageAdapter();
  const legacy2 = legacySlot(value);
  const store2 = createSessionStore(files2, { legacy: legacy2 });
  store2.load();
  legacy2.value = legacyValue(plan(3), sets(4, 300));
  store2.save({ plan: plan(2), journal: sets(13, 100) });
  store2.clear();
  assert.notEqual(legacy2.value, null, 'a value this run never read stays');
});

test('a 0.5.15 value whose journal the files extend is the older one', (t) => {
  quiet(t);
  const files = createMemoryStorageAdapter();
  const p = plan(1);
  const legacy = legacySlot(legacyValue(p, sets(2)));
  const failing = { ...legacy, remove: () => { throw new Error('busy'); } };
  const store = createSessionStore(files, { legacy: failing });
  const loaded = store.load();
  store.save({ ...loaded, journal: [...loaded.journal, set(2)] });
  store.save({ ...loaded, journal: [...loaded.journal, set(2), set(3)] });
  assert.notEqual(legacy.value, null, 'the removal failed');
  assert.deepEqual(createSessionStore(files, { legacy }).load().journal, sets(4));
});

// --- Writes the API reports nothing about ---

test('a plan copy write that silently stores nothing is a failed save, and the next save repairs it', (t) => {
  quiet(t);
  const fs = createFakeZosFs();
  const store = createSessionStore(createWatchFileAdapter(fs));
  assert.equal(store.save({ plan: plan(1), journal: [] }), true);
  fs.fault = ({ kind, path }) => ((kind === 'write' || kind === 'append') && path.includes('-plan-') ? 'noop' : null);
  const p2 = plan(2);
  assert.equal(store.save({ plan: p2, journal: [] }), false);
  fs.fault = () => null;
  let journal = [];
  for (let index = 0; index < 60; index++) {
    journal = [...journal, set(index)];
    assert.equal(store.save({ plan: p2, journal }), true);
  }
  const restored = createSessionStore(createWatchFileAdapter(fs)).load();
  assert.equal(restored.plan.id, 2);
  assert.deepEqual(restored.journal, journal);
});

test('a firmware that ignores O_APPEND still keeps every confirmed set', (t) => {
  quiet(t);
  const fs = createFakeZosFs({ ignoreAppendFlag: true });
  const store = createSessionStore(createWatchFileAdapter(fs));
  const p = plan(1);
  let journal = [];
  store.save({ plan: p, journal });
  for (let index = 0; index < 30; index++) {
    journal = [...journal, set(index)];
    assert.equal(store.save({ plan: p, journal }), true);
  }
  assert.deepEqual(createSessionStore(createWatchFileAdapter(fs)).load().journal, journal);
});

test('an append that lands short, twice or nowhere without an error is never reported saved', (t) => {
  quiet(t);
  for (const fault of ['short', 'twice', 'noop']) {
    const fs = createFakeZosFs({ rnd: () => 0.5 });
    const store = createSessionStore(createWatchFileAdapter(fs));
    const p = plan(1);
    store.save({ plan: p, journal: sets(1) });
    fs.fault = ({ kind }) => (kind === 'append' ? fault : null);
    assert.equal(store.save({ plan: p, journal: sets(2) }), false, fault);
    fs.fault = () => null;
    assert.equal(store.save({ plan: p, journal: sets(3) }), true, fault);
    assert.deepEqual(createSessionStore(createWatchFileAdapter(fs)).load().journal, sets(3), fault);
  }
});

test('a firmware that honours neither O_APPEND nor the write position is detected, not trusted', (t) => {
  quiet(t);
  const fs = createFakeZosFs({ ignoreAppendFlag: true, ignorePosition: true });
  const store = createSessionStore(createWatchFileAdapter(fs));
  const p = plan(1);
  store.save({ plan: p, journal: sets(1) });
  assert.equal(store.save({ plan: p, journal: sets(2) }), true, 'the first line lands at offset 0 of an empty log');
  assert.equal(store.save({ plan: p, journal: sets(3) }), false);
  assert.equal(store.save({ plan: p, journal: sets(4) }), true, 'a whole copy instead');
  assert.deepEqual(createSessionStore(createWatchFileAdapter(fs)).load().journal, sets(4));
});

// --- Removals and truncations that fail half way ---

test('a removal that leaves the file while stat says it is gone never revives a finished workout', (t) => {
  quiet(t);
  const fs = createFakeZosFs();
  const store = createSessionStore(createWatchFileAdapter(fs));
  store.save({ plan: plan(1), journal: sets(3) });
  fs.fault = ({ kind, path }) => (kind === 'remove' && path.includes('-plan-') ? 'rmLies' : null);
  store.clear();
  fs.fault = () => null;
  assert.equal(createSessionStore(createWatchFileAdapter(fs)).load(), null);
});

test('a whole copy is never written twice under one sequence number', (t) => {
  quiet(t);
  const fs = createFakeZosFs();
  const written = [];
  const store = createSessionStore(createWatchFileAdapter(fs));
  const p = plan(1);
  let journal = [];
  store.save({ plan: p, journal });
  fs.fault = ({ kind, path }) => {
    if (kind === 'write' && path.endsWith('-log.dat')) return 'throw';
    return null;
  };
  const writeFileSpy = fs.writeFileSync;
  fs.writeFileSync = (option) => {
    if (!option.path.endsWith('-log.dat')) written.push(seqOf(option.data));
    return writeFileSpy(option);
  };
  const openSpy = fs.openSync;
  const writeSpy = fs.writeSync;
  const closeSpy = fs.closeSync;
  const fdPaths = new Map();
  const fdBuffers = new Map();
  fs.openSync = (option) => {
    const fd = openSpy(option);
    if (Number.isInteger(fd) && fd >= 0 && !option.path.endsWith('-log.dat')) {
      fdPaths.set(fd, option.path);
      fdBuffers.set(fd, '');
    }
    return fd;
  };
  fs.writeSync = (option) => {
    if (fdPaths.has(option.fd)) {
      fdBuffers.set(option.fd, fdBuffers.get(option.fd) + String.fromCharCode(...new Uint8Array(option.buffer)));
    }
    return writeSpy(option);
  };
  fs.closeSync = (option) => {
    if (fdPaths.has(option.fd)) {
      written.push(seqOf(fdBuffers.get(option.fd)));
      fdPaths.delete(option.fd);
      fdBuffers.delete(option.fd);
    }
    return closeSpy(option);
  };
  for (let index = 0; index < 400; index++) {
    journal = [...journal, set(index)];
    store.save({ plan: p, journal });
  }
  assert.ok(written.length > 1, `${written.length} copies`);
  assert.equal(new Set(written).size, written.length, `sequence numbers ${written.join(',')}`);
});

test('write failure note logs raw openSync result and session file sizes', (t) => {
  const logs = [];
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  const fs = createFakeZosFs();
  const store = createSessionStore(createWatchFileAdapter(fs));
  const p = plan(1);
  store.save({ plan: p, journal: sets(1) });
  fs.openSync = () => -12;
  fs.writeFileSync = () => { throw new Error('EIO'); };
  const saved = store.save({ plan: p, journal: sets(2) });
  assert.equal(saved, false);
  const openLog = logs.find((line) => line.includes('[session-store] append unavailable:'));
  assert.match(openLog, /fd=-12/);
  const failureLog = logs.find((line) => line.includes('[session-store] write failed:'));
  assert.ok(failureLog, `expected write failed log, got: ${logs.join(' | ')}`);
  assert.match(failureLog, /lifto-session-[ab]\.dat=(?:-|\d+)/);
  assert.match(failureLog, /lifto-session-plan-[ab]\.dat=\d+/);
  assert.match(failureLog, /lifto-session-log\.dat=(?:-|\d+)/);
});

test('when openSync fails, whole-state writes fall back to writeFileSync and failed appends recover on the next save', (t) => {
  quiet(t);
  // 1. openSync fails from the very first save (initial plan write).
  {
    const fs = createFakeZosFs();
    const realOpen = fs.openSync;
    fs.openSync = () => -1;
    const store = createSessionStore(createWatchFileAdapter(fs));
    const p = plan(1);
    assert.equal(store.save({ plan: p, journal: sets(1) }), true, 'initial plan write falls back to writeFileSync');
    fs.openSync = realOpen;
    assert.deepEqual(createSessionStore(createWatchFileAdapter(fs)).load().journal, sets(1));
  }
  // 2. openSync fails after the session exists (seen on an Active 2 with 1 MB free): nothing was
  // written, so the same save stores a whole copy, and later saves stop trying to open.
  {
    const fs = createFakeZosFs();
    const store = createSessionStore(createWatchFileAdapter(fs));
    const p = plan(1);
    assert.equal(store.save({ plan: p, journal: sets(1) }), true);
    const realOpen = fs.openSync;
    let opens = 0;
    fs.openSync = () => { opens += 1; return -1; };
    const results = [];
    for (let i = 2; i <= 6; i++) results.push(store.save({ plan: p, journal: sets(i) }));
    fs.openSync = realOpen;
    assert.deepEqual(results, [true, true, true, true, true]);
    assert.equal(opens, 1, 'one failed open is enough to stop appending for this run');
    assert.equal(createSessionStore(createWatchFileAdapter(fs)).load().journal.length, 6);
  }
  // 3. writeChunks throws mid-write: falls back to writeFileSync in the same save call.
  {
    const fs = createFakeZosFs();
    const origWriteSync = fs.writeSync;
    let calls = 0;
    fs.writeSync = (opt) => {
      calls += 1;
      if (calls === 2) throw new Error('EIO');
      return origWriteSync(opt);
    };
    const store = createSessionStore(createWatchFileAdapter(fs));
    const p = plan(1);
    assert.equal(store.save({ plan: p, journal: sets(1) }), true);
    assert.deepEqual(createSessionStore(createWatchFileAdapter(fs)).load().journal, sets(1));
  }
});

test('a POSIX short write followed by positioned writes cannot silently corrupt a fold and lose acknowledged sets', (t) => {
  quiet(t);
  const fs = createFakeZosFs();
  const realWrite = fs.writeSync;
  let armed = false;
  let count = 0;
  const wrappedFs = {
    ...fs,
    get dead() { return fs.dead; },
    writeSync: (opt) => {
      const before = new Map(fs.files);
      let res;
      if (armed) {
        count += 1;
        const bytes = new Uint8Array(opt.buffer);
        if (count === 3) {
          res = realWrite({ ...opt, buffer: bytes.slice(0, bytes.length >> 1).buffer });
        } else {
          res = realWrite(opt);
        }
      } else {
        res = realWrite(opt);
      }
      // Model POSIX hole semantics when writing past EOF.
      for (const [k, v] of fs.files) {
        const pos = opt.options?.position ?? 0;
        if (before.get(k) !== v && before.has(k)) {
          const old = before.get(k);
          if (pos > old.length) {
            const data = v.slice(old.length);
            fs.files.set(k, old + '\0'.repeat(pos - old.length) + data);
          }
        }
      }
      return res;
    },
  };
  const store = createSessionStore(createWatchFileAdapter(wrappedFs));
  const p = plan(1);
  assert.equal(store.save({ plan: p, journal: sets(1) }), true);
  for (let n = 2; n <= 4; n++) assert.equal(store.save({ plan: p, journal: sets(n) }), true);
  armed = true;
  const ok = store.save({ plan: p, journal: sets(200) });
  armed = false;
  const loaded = createSessionStore(createWatchFileAdapter(fs)).load();
  if (ok) {
    assert.equal(loaded?.journal.length, 200, 'an acknowledged fold must reload all 200 sets');
  } else {
    assert.equal(loaded?.journal.length, 4, 'a failed fold must preserve all previously acknowledged sets');
  }
});

test('writeSync error is not hidden when closeSync also throws', (t) => {
  quiet(t);
  for (const mode of ['append', 'writeChunks']) {
    const fs = createFakeZosFs();
    fs.writeSync = () => { throw new Error('disk full'); };
    fs.closeSync = () => { throw new Error('close failed'); };
    const adapter = createWatchFileAdapter(fs);
    if (mode === 'append') {
      assert.throws(() => adapter.append('a.dat', 'hello'), /disk full/);
    } else {
      assert.throws(() => adapter.writeChunks('a.dat', (w) => w('hello'), 5), /disk full/);
    }
  }
});

test('a descriptor that is not a plain number is used and closed, not treated as a failed open', (t) => {
  quiet(t);
  // An Active 2 returned a descriptor that printed as 62 yet was not an integer number: the open was
  // taken for a failure on every save and the descriptor was never closed.
  for (const wrap of [(fd) => String(fd), (fd) => BigInt(fd), (fd) => Object(fd)]) {
    const fs = createFakeZosFs();
    const open = fs.openSync;
    const write = fs.writeSync;
    const close = fs.closeSync;
    let opened = 0;
    let closed = 0;
    fs.openSync = (option) => { opened += 1; return wrap(open(option)); };
    fs.writeSync = (option) => write({ ...option, fd: Number(option.fd) });
    fs.closeSync = (option) => { closed += 1; return close({ ...option, fd: Number(option.fd) }); };
    const store = createSessionStore(createWatchFileAdapter(fs));
    const p = plan(1);
    const results = [];
    for (let i = 1; i <= 4; i++) results.push(store.save({ plan: p, journal: sets(i) }));
    assert.deepEqual(results, [true, true, true, true]);
    assert.ok(opened > 0, 'the piecewise and append paths were used');
    assert.equal(closed, opened, 'every descriptor is closed');
    assert.deepEqual(createSessionStore(createWatchFileAdapter(fs)).load().journal, sets(4));
  }
});

test('a refused open closes whatever the firmware handed back', (t) => {
  quiet(t);
  const fs = createFakeZosFs();
  const store = createSessionStore(createWatchFileAdapter(fs));
  const p = plan(1);
  store.save({ plan: p, journal: sets(1) });
  const closed = [];
  fs.openSync = () => -1;
  fs.closeSync = ({ fd }) => { closed.push(fd); };
  assert.equal(store.save({ plan: p, journal: sets(2) }), true);
  assert.deepEqual(closed, [], 'a negative descriptor is not a handle');
});

test('a value that cannot be a descriptor is refused at open, so the save falls back at once', (t) => {
  quiet(t);
  for (const bogus of ['', false, true, []]) {
    const fs = createFakeZosFs();
    const store = createSessionStore(createWatchFileAdapter(fs));
    const p = plan(1);
    assert.equal(store.save({ plan: p, journal: sets(1) }), true);
    fs.openSync = () => bogus;
    const results = [];
    for (let i = 2; i <= 5; i++) results.push(store.save({ plan: p, journal: sets(i) }));
    assert.deepEqual(results, [true, true, true, true], JSON.stringify(bogus));
    assert.deepEqual(createSessionStore(createWatchFileAdapter(createFakeZosFs())).load(), null);
    assert.equal(createSessionStore(createWatchFileAdapter(fs)).load().journal.length, 5, JSON.stringify(bogus));
  }
});

test('a close that throws after the line landed does not fail the save', (t) => {
  quiet(t);
  const fs = createFakeZosFs();
  const store = createSessionStore(createWatchFileAdapter(fs));
  const p = plan(1);
  assert.equal(store.save({ plan: p, journal: sets(1) }), true);
  const close = fs.closeSync;
  fs.closeSync = (option) => { close(option); throw new Error('EIO on close'); };
  const results = [];
  for (let i = 2; i <= 5; i++) results.push(store.save({ plan: p, journal: sets(i) }));
  assert.deepEqual(results, [true, true, true, true]);
  fs.closeSync = close;
  assert.equal(createSessionStore(createWatchFileAdapter(fs)).load().journal.length, 5);
});
