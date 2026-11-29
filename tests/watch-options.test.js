import test from 'node:test';
import assert from 'node:assert/strict';
import { WATCH_OPTIONS, normalizeWatchOptions, readWatchOptions, watchOptionsReply } from '../shared/watch-options.js';
import { createDummyWorkoutService } from '../app-side/dummy-workout-service.js';
import { createDummyProgramService } from '../app-side/dummy-program-service.js';

const DEFAULTS = Object.fromEntries(WATCH_OPTIONS.map(({ key, fallback }) => [key, fallback]));
const NON_DEFAULT = Object.fromEntries(WATCH_OPTIONS.map(({ key, values, fallback }) => [key, values.find((v) => v !== fallback)]));

test('option keys and short keys are unique', () => {
  assert.equal(new Set(WATCH_OPTIONS.map(({ key }) => key)).size, WATCH_OPTIONS.length);
  assert.equal(new Set(WATCH_OPTIONS.map(({ short }) => short)).size, WATCH_OPTIONS.length);
});

test('defaults keep the behavior the watch had before the options existed', () => {
  assert.deepEqual(normalizeWatchOptions(), DEFAULTS);
  assert.equal(DEFAULTS.memoryMode, 'auto');
  assert.equal(DEFAULTS.restWarning, '8');
  assert.equal(DEFAULTS.startOnNextWorkout, 'false');
  assert.equal(DEFAULTS.imagePreload, 'true');
});

test('every option gives its default for missing, invalid or legacy values', () => {
  for (const { key, fallback } of WATCH_OPTIONS) {
    for (const bad of [undefined, null, '', 'garbage', 42, {}, { value: 'nope' }, '{"value":"nope"}', [], NaN]) {
      assert.equal(normalizeWatchOptions({ [key]: bad })[key], fallback, `${key} ${JSON.stringify(bad)}`);
    }
  }
});

test('every option accepts each of its values in the shapes Zepp storage returns', () => {
  for (const { key, values } of WATCH_OPTIONS) {
    for (const value of values) {
      const shapes = [value, JSON.stringify(value), { value }, JSON.stringify({ value })];
      if (value === 'true' || value === 'false') shapes.push(value === 'true');
      if (/^\d+$/.test(value)) shapes.push(Number(value));
      for (const shape of shapes) assert.equal(normalizeWatchOptions({ [key]: shape })[key], value, `${key} ${JSON.stringify(shape)}`);
    }
  }
});

test('the settings reply omits every default and keeps the lifter changes under short keys', () => {
  assert.deepEqual(watchOptionsReply(DEFAULTS), {});
  assert.deepEqual(watchOptionsReply(), {});
  assert.deepEqual(watchOptionsReply({ memoryMode: 'light', restHalo: 'false', restWarning: '8', syncMode: 'rare' }),
    { opts: { mm: 'light', rh: 'false', sy: 'rare' } });
});

test('the watch reads the full option set back from a compact reply, defaults for anything missing', () => {
  assert.deepEqual(readWatchOptions({}), DEFAULTS);
  assert.deepEqual(readWatchOptions(undefined), DEFAULTS);
  assert.deepEqual(readWatchOptions({ opts: 'broken' }), DEFAULTS);
  assert.deepEqual(readWatchOptions({ opts: { mm: 'bogus', zz: 'x' } }), DEFAULTS);
  assert.deepEqual(readWatchOptions(watchOptionsReply(NON_DEFAULT)), NON_DEFAULT);
});

test('the dummy settings reply carries the options only when changed, and stays small', async () => {
  const make = (local) => createDummyWorkoutService({ catalogService: createDummyProgramService(), getLocalSettings: () => local });
  const plain = await make(DEFAULTS).getSettings();
  assert.equal('opts' in plain, false);
  const changed = await make(NON_DEFAULT).getSettings();
  assert.deepEqual(Object.keys(changed.opts).sort(), WATCH_OPTIONS.map(({ short }) => short).sort());
  const bytes = (value) => JSON.stringify(value).length;
  // All defaults add nothing; everything changed adds well under 400 bytes.
  assert.ok(bytes(changed) - bytes(plain) < 400, `option payload ${bytes(changed) - bytes(plain)} bytes`);
});
