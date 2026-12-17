import assert from 'node:assert/strict';
import test from 'node:test';
import { createWatchDiagnostics, WORKOUT_DIAGNOSTIC_CODES as CODES } from '../shared/watch-diagnostics.js';
import { capDiagnosticsUpload, MAX_DIAGNOSTICS_UPLOAD_BYTES } from '../shared/diagnostics-upload.js';

const BUILD = { build: () => ({ appVersion: '0.5.16', appCode: 52, product: 'workout', firmware: '9' }) };

// The journal is the file the watch appends steps to; the recorder flushes it before each upload.
function journalStorage() {
  const values = new Map();
  const lines = [];
  return {
    lines,
    getItem: key => values.get(key),
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
    appendLines: more => lines.push(...more),
    readLines: () => lines.slice(),
    clearLines: () => { lines.length = 0; },
  };
}

function recordedSteps(count) {
  const storage = journalStorage();
  const diagnostics = createWatchDiagnostics(storage, () => 1_000_000, () => null, BUILD);
  diagnostics.setEnabled(true);
  for (let index = 0; index < count; index += 1) diagnostics.record(CODES.ACTION_TAP, { action: 'COMPLETE_SET' });
  return { storage, diagnostics };
}

test('a capped upload is at most 4 KB and carries the newest steps', () => {
  assert.equal(MAX_DIAGNOSTICS_UPLOAD_BYTES, 4096);
  const { storage, diagnostics } = recordedSteps(400);
  const all = storage.readLines();
  const upload = diagnostics.prepareUpload();
  assert.ok(JSON.stringify(upload.payload).length > 4096, 'the full report does not fit one message');

  const capped = capDiagnosticsUpload(upload.payload);
  const { lines } = capped.diagnostics;
  assert.ok(lines.length > 0 && lines.length < all.length, 'some steps are sent, not all');
  assert.ok(JSON.stringify(capped).length <= 4096, `capped payload is ${JSON.stringify(capped).length} bytes`);
  assert.deepEqual(lines, all.slice(all.length - lines.length), 'the newest steps are sent');
  assert.deepEqual(capped.diagnostics.health, upload.payload.diagnostics.health, 'the health summary is untouched');
});

test('a report that already fits is sent whole', () => {
  const { diagnostics } = recordedSteps(3);
  const upload = diagnostics.prepareUpload();
  assert.deepEqual(capDiagnosticsUpload(upload.payload), upload.payload);
});

test('steps recorded while an upload is in flight survive its commit', () => {
  const { storage, diagnostics } = recordedSteps(3);
  const upload = diagnostics.prepareUpload();
  diagnostics.record(CODES.PAUSE);
  diagnostics.prepareUpload();
  upload.commit();
  assert.deepEqual(storage.readLines().map(line => JSON.parse(line).code), [CODES.PAUSE]);
});
