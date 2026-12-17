import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ALWAYS_SCREEN_ON_MS,
  DEFAULT_SCREEN_ON_DURATION,
  SCREEN_ON_SECONDS,
  normalizeScreenOnDuration,
} from '../shared/screen-on.js';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('the screen stays on by default', () => {
  assert.equal(DEFAULT_SCREEN_ON_DURATION, 'always');
  assert.equal(normalizeScreenOnDuration(undefined), 'always');
  assert.equal(normalizeScreenOnDuration(null), 'always');
  assert.equal(normalizeScreenOnDuration('garbage'), 'always');
  assert.equal(normalizeScreenOnDuration('45'), 'always');
});

test('the timed options and always are kept whether raw, JSON or { value }', () => {
  assert.deepEqual(SCREEN_ON_SECONDS, [60, 120, 240]);
  for (const seconds of SCREEN_ON_SECONDS) {
    assert.equal(normalizeScreenOnDuration(seconds), seconds);
    assert.equal(normalizeScreenOnDuration(String(seconds)), seconds);
    assert.equal(normalizeScreenOnDuration(JSON.stringify(seconds)), seconds);
    assert.equal(normalizeScreenOnDuration({ value: String(seconds) }), seconds);
  }
  assert.equal(normalizeScreenOnDuration('always'), 'always');
  assert.equal(normalizeScreenOnDuration('"always"'), 'always');
  assert.equal(normalizeScreenOnDuration({ value: 'always' }), 'always');
});

test('always maps to the largest duration the watch timer accepts without overflow', () => {
  assert.equal(ALWAYS_SCREEN_ON_MS, 2147483000);
  assert.ok(ALWAYS_SCREEN_ON_MS < 2 ** 31);
});

test('every copy of the screen-on default reads the shared module', () => {
  const copies = [
    'data-widget/common/index.js',
    'page/common/index.js',
    'setting/index.js',
    'app-side/index.js',
    'app-side/workout-service.js',
    'app-side/dummy-workout-service.js',
  ];
  for (const path of copies) {
    const source = read(path);
    assert.doesNotMatch(source, /ALWAYS_SCREEN_ON_MS\s*=/, `${path} keeps its own always constant`);
    assert.doesNotMatch(source, /\?\?\s*120\b/, `${path} keeps a 120 default`);
    assert.doesNotMatch(source, /:\s*120,\s*$/m, `${path} keeps a 120 default`);
    assert.doesNotMatch(source, /\[60, 120, 240\]/, `${path} keeps its own option list`);
    assert.doesNotMatch(source, /SCREEN_ON_SECONDS\s*=\s*120/, `${path} keeps a 120 default`);
  }
});
