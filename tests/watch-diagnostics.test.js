import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { MINIFY_OPTIONS } from '../tools/prepare-dev-project.js';
import { MESSAGE_TYPES, createMessage } from '../shared/protocol.js';
import { createSideRouter } from '../app-side/router.js';
import {
  createFileDiagnosticsStorage as createFullStorage,
  createWorkoutDiagnostics as createFullDiagnostics,
  formatWorkoutDiagnostics,
  WORKOUT_DIAGNOSTIC_CODES as CODES,
  WORKOUT_DIAGNOSTICS_ENABLED_KEY,
} from '../shared/workout-diagnostics.js';
import {
  createFileDiagnosticsStorage as createThinStorage,
  createWatchDiagnostics as createThinDiagnostics,
} from '../shared/watch-diagnostics.js';

const root = path.resolve(import.meta.dirname, '..');

function watchFiles() {
  const files = new Map();
  const writes = [];
  const handles = new Map();
  let nextHandle = 1;
  return {
    files,
    writes,
    O_WRONLY: 1,
    O_CREAT: 64,
    O_APPEND: 1024,
    readFileSync: ({ path: p }) => files.get(p),
    writeFileSync: ({ path: p, data }) => { files.set(p, data); writes.push(p); },
    openSync: ({ path: p }) => { handles.set(nextHandle, p); return nextHandle++; },
    writeSync: ({ fd, buffer }) => {
      const p = handles.get(fd);
      files.set(p, `${files.get(p) || ''}${Buffer.from(buffer).toString('utf8')}`);
      writes.push(p);
    },
    closeSync: ({ fd }) => handles.delete(fd),
  };
}

function kvStorage(initial = []) {
  const map = new Map(initial);
  return {
    getItem: (key) => map.get(key),
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  };
}

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

function timers() {
  const pending = new Map();
  let next = 0;
  return {
    setTimeout: (cb) => { pending.set(++next, cb); return next; },
    clearTimeout: (id) => pending.delete(id),
    runAll: () => { for (const [id, cb] of [...pending]) { pending.delete(id); cb(); } },
  };
}

const runtime = {
  product: 'workout',
  revision: 'crash-trace-1',
  appVersion: '0.5.15',
  appCode: 51,
  firmware: '7.23.0.1',
  os: '4.0',
  api: '4.0',
  deviceSource: 123,
  width: 480,
  height: 480,
  screenShape: 1,
};

function makePair(scenarioFn) {
  const results = {};
  for (const [kind, createStorage, createDiag] of [
    ['thin', createThinStorage, createThinDiagnostics],
    ['full', createFullStorage, createFullDiagnostics],
  ]) {
    const fs = watchFiles();
    const time = clock();
    const timer = timers();
    const phoneStore = kvStorage([[WORKOUT_DIAGNOSTICS_ENABLED_KEY, 'true']]);
    const phone = createFullDiagnostics(phoneStore);
    const launch = (journalLen = 10) => createDiag(
      createStorage(fs),
      time.now,
      () => ({ appUsed: 1_200_000, appPeak: 1_450_000, systemUsed: 2_900_000, systemTotal: 3_145_728 }),
      {
        flushDelayMs: 250,
        setTimeout: timer.setTimeout,
        clearTimeout: timer.clearTimeout,
        persistHealth: true,
        journalLength: () => journalLen,
        runtime: () => runtime,
        context: () => ({ screen: 'SESSION', state: 'REST', widgets: 24, modal: false, overview: false, imagesEnabled: true }),
      }
    );
    scenarioFn({ launch, time, timer, phone, fs });
    results[kind] = phone.read();
  }
  return results;
}

test('phone builds identical report from thin recorder: scenario 1 (normal workout)', () => {
  const { thin, full } = makePair(({ launch, time, timer, phone }) => {
    const d = launch(15);
    d.setEnabled(true);
    d.record(CODES.BOOT);
    d.record(CODES.BUILD);
    timer.runAll();
    d.record(CODES.ACTION_TAP, { action: 'COMPLETE_SET' });
    d.record(CODES.SET_TAP);
    time.advance(400);
    d.notePersist(320, 8192);
    d.record(CODES.SET_SAVED);
    d.record(CODES.RENDER_START);
    time.advance(120);
    d.record(CODES.RENDER_END);
    d.record(CODES.PHONE_REQUEST, { request: MESSAGE_TYPES.SYNC_WORKOUT_SETS });
    d.record(CODES.PHONE_REPLY, { request: MESSAGE_TYPES.SYNC_WORKOUT_SETS }, {
      type: MESSAGE_TYPES.SYNC_WORKOUT_SETS_RESULT,
      payload: { workout: { startTime: 100 } },
      bytes: 64,
    });
    d.record(CODES.IMAGE_READY);
    d.record(CODES.IMAGE_UNAVAILABLE, { image: 'LOW_MEMORY', httpStatus: 503 });
    d.record(CODES.PAUSE);
    d.record(CODES.EXIT);
    d.cancel();
    timer.runAll();
    const upload = d.prepareUpload();
    assert.equal(phone.replace(upload.payload.diagnostics), true);
    upload.commit();
  });

  assert.deepEqual(thin, full);
  assert.equal(formatWorkoutDiagnostics(thin), formatWorkoutDiagnostics(full));
});

test('phone builds identical report from thin recorder: scenario 2 (crashed run + restart + second run)', () => {
  const { thin, full } = makePair(({ launch, time, timer, phone }) => {
    const run1 = launch(8);
    run1.setEnabled(true);
    run1.record(CODES.BOOT);
    run1.record(CODES.BUILD);
    timer.runAll();
    run1.record(CODES.ACTION_TAP, { action: 'START_SET' });
    for (let i = 0; i < 14; i++) {
      time.advance(1000);
      run1.record(CODES.RENDER_START);
      time.advance(50);
      run1.record(CODES.RENDER_END);
    }
    // Crash before PAUSE/EXIT

    const run2 = launch(9);
    run2.record(CODES.BOOT);
    run2.record(CODES.BUILD);
    timer.runAll();
    const up1 = run2.prepareUpload();
    assert.equal(phone.replace(up1.payload.diagnostics), true);
    up1.commit();

    run2.record(CODES.ACTION_TAP, { action: 'OPEN_INFO' });
    run2.record(CODES.PAUSE);

    const run3 = launch(9);
    run3.record(CODES.BOOT);
    const up2 = run3.prepareUpload();
    assert.equal(phone.replace(up2.payload.diagnostics), true);
    up2.commit();
  });

  assert.deepEqual(thin, full);
  assert.equal(formatWorkoutDiagnostics(thin), formatWorkoutDiagnostics(full));
});

test('phone builds identical report from thin recorder: scenario 3 (memory samples, trace JS_ERROR, heartbeat, health patch)', () => {
  const { thin, full } = makePair(({ launch, time, timer, phone }) => {
    const d = launch(20);
    d.setEnabled(true);
    d.record(CODES.BOOT);
    d.record(CODES.BUILD);
    d.heartbeat();
    time.advance(31_000);
    d.heartbeat();
    const err = new TypeError('simulated');
    assert.throws(() => d.trace('ACTION', () => { throw err; }), (e) => e === err);
    d.noteMemory({ appUsed: 1_300_000, appPeak: 1_500_000, systemUsed: 3_000_000, systemTotal: 3_145_728 });
    timer.runAll();

    const up1 = d.prepareUpload();
    assert.equal(phone.replace(up1.payload.diagnostics), true);
    up1.commit();

    // Subsequent change only sends health patch (or new lines + health)
    d.notePersist(550, 12_000);
    const up2 = d.prepareUpload();
    assert.equal(phone.replace(up2.payload.diagnostics), true);
    up2.commit();
  });

  assert.deepEqual(thin, full);
  assert.equal(formatWorkoutDiagnostics(thin), formatWorkoutDiagnostics(full));
});

test('thin recorder opt-in setting gates all diagnostics file writes and providers', () => {
  const fs = watchFiles();
  const time = clock();
  const timer = timers();
  const forbidden = () => assert.fail('provider must not be called when disabled');
  const d = createThinDiagnostics(createThinStorage(fs), time.now, forbidden, {
    flushDelayMs: 250,
    setTimeout: timer.setTimeout,
    clearTimeout: timer.clearTimeout,
    persistHealth: false,
    runtime: forbidden,
    context: forbidden,
  });

  assert.equal(d.isEnabled(), false);
  d.record(CODES.BOOT);
  d.record(CODES.ACTION_TAP, { action: 'COMPLETE_SET' });
  d.heartbeat();
  assert.throws(() => d.trace('ACTION', () => { throw new Error('boom'); }), /boom/);
  timer.runAll();

  assert.equal(fs.writes.filter((p) => p.startsWith('lifto-diagnostics')).length, 0);
  assert.deepEqual(d.prepareUpload().payload, {});
});

test('app-side router ingests thin recorder lines on GET_SETTINGS when enabled', async () => {
  const fs = watchFiles();
  const time = clock();
  const d = createThinDiagnostics(createThinStorage(fs), time.now, () => ({ appUsed: 1000 }));
  d.setEnabled(true);
  d.record(CODES.BOOT);
  d.record(CODES.ACTION_TAP, { action: 'START_SET' });
  const upload = d.prepareUpload();

  const phoneStore = kvStorage([[WORKOUT_DIAGNOSTICS_ENABLED_KEY, 'true']]);
  const router = createSideRouter({
    workoutService: { getSettings: async () => ({ exerciseImages: true }) },
    diagnosticsStorage: phoneStore,
  });

  const res = await router.handle(createMessage({
    type: MESSAGE_TYPES.GET_SETTINGS,
    payload: upload.payload,
  }));
  assert.equal(res.type, MESSAGE_TYPES.SETTINGS_DATA);
  assert.equal(res.payload.workoutDiagnosticsEnabled, true);

  const stored = createFullDiagnostics(phoneStore).read();
  assert.equal(stored.events.at(-1).code, CODES.ACTION_TAP);
  assert.equal(stored.details.lastAction.context.action, 'START_SET');
});

test('bundle size: thin watch-diagnostics.js is less than half of workout-diagnostics.js minified', async (t) => {
  async function measure(importPath) {
    const result = await build({
      ...MINIFY_OPTIONS,
      stdin: {
        contents: `export * from './${importPath}';`,
        resolveDir: root,
        loader: 'js',
      },
      bundle: true,
      write: false,
      external: ['@zos/*'],
      logLevel: 'silent',
    });
    return result.outputFiles[0].contents.length;
  }

  const thinBytes = await measure('shared/watch-diagnostics.js');
  const fullBytes = await measure('shared/workout-diagnostics.js');
  t.diagnostic(`watch-diagnostics.js: ${thinBytes} bytes vs workout-diagnostics.js: ${fullBytes} bytes`);
  assert.ok(thinBytes < fullBytes * 0.5, `expected watch-diagnostics.js (${thinBytes}) < 50% of workout-diagnostics.js (${fullBytes})`);
});

function topLevelDeclarations(filePath) {
  const source = fs.readFileSync(path.join(root, filePath), 'utf8');
  const names = new Set();
  let depth = 0;
  let inBlockComment = false;
  for (const rawLine of source.split('\n')) {
    let line = rawLine;
    if (inBlockComment) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlockComment = false;
    }
    line = line.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/, '');
    const startBlock = line.indexOf('/*');
    if (startBlock !== -1) {
      line = line.slice(0, startBlock);
      inBlockComment = true;
    }
    if (depth === 0) {
      const trimmed = line.trim();
      const isReexport = /^export\s*\{[^}]*\}\s*from\s+['"]/.test(trimmed);
      if (!isReexport) {
        const match = trimmed.match(/^(?:export\s+)?(?:function|const|let)\s+([A-Za-z_$][\w$]*)/);
        if (match) names.add(match[1]);
      }
    }
    for (const ch of line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '')) {
      if (ch === '{') depth += 1;
      else if (ch === '}' && depth > 0) depth -= 1;
    }
  }
  return names;
}

test('no top-level identifier is declared in both watch-diagnostics.js and workout-diagnostics.js', () => {
  const thinNames = topLevelDeclarations('shared/watch-diagnostics.js');
  const fullNames = topLevelDeclarations('shared/workout-diagnostics.js');
  const overlap = [...thinNames].filter((name) => fullNames.has(name));
  assert.deepEqual(overlap, []);
});

test('thin watch-diagnostics.js bundle excludes heavy-only identifiers and stays <= 10773 bytes', async (t) => {
  const result = await build({
    ...MINIFY_OPTIONS,
    stdin: {
      contents: `export * from './shared/watch-diagnostics.js';`,
      resolveDir: root,
      loader: 'js',
    },
    bundle: true,
    write: false,
    external: ['@zos/*'],
    logLevel: 'silent',
  });
  const code = result.outputFiles[0].text;
  const bytes = result.outputFiles[0].contents.length;
  t.diagnostic(`thin stub minified: ${bytes} bytes`);
  assert.ok(bytes <= 10_773, `expected thin bundle (${bytes}) <= 10773 bytes`);
  for (const heavyText of [
    'formatWorkoutDiagnostics',
    'No watch diagnostics yet',
    'Latest snapshot received from the watch',
    'Health summary (always on',
    'sanitizeReport',
    'sanitizeContext',
    'sanitizeDetail',
    'sanitizeHealthFile',
    'applyStep',
    'fitReport',
    'estimateJsonBytes',
  ]) {
    assert.ok(!code.includes(heavyText), `heavy-only identifier/text leaked into thin bundle: ${heavyText}`);
  }
});

test('widget bundle size with thin watch-diagnostics.js (in-memory measurement)', async (t) => {
  async function measureWidget(useThin) {
    let contents = fs.readFileSync(path.join(root, 'data-widget/common/index.js'), 'utf8');
    if (useThin) {
      contents = contents.replace(
        /import\s*\{([^}]*)\}\s*from\s*['"]\.\.\/\.\.\/shared\/workout-diagnostics\.js['"];/,
        (_, specifiers) => `import {${specifiers.replace(/\bcreateWorkoutDiagnostics\b/, 'createWatchDiagnostics as createWorkoutDiagnostics')}} from '../../shared/watch-diagnostics.js';`
      );
    }
    const result = await build({
      ...MINIFY_OPTIONS,
      stdin: {
        contents,
        resolveDir: path.join(root, 'data-widget/common'),
        loader: 'js',
      },
      bundle: true,
      write: false,
      external: ['@zos/*'],
      logLevel: 'silent',
    });
    return result.outputFiles[0].contents.length;
  }

  const currentBytes = await measureWidget(false);
  const thinWidgetBytes = await measureWidget(true);
  t.diagnostic(`widget with workout-diagnostics.js: ${currentBytes} bytes; widget with watch-diagnostics.js: ${thinWidgetBytes} bytes (saved ${currentBytes - thinWidgetBytes} bytes)`);
  assert.ok(thinWidgetBytes < currentBytes, `expected widget with thin module (${thinWidgetBytes}) < widget with full module (${currentBytes})`);
});
