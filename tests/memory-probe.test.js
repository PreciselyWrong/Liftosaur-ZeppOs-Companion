import assert from 'node:assert/strict';
import test from 'node:test';

import { createMemoryProbe, formatMemoryProbeLine } from '../shared/memory-probe.js';
import { WORKOUT_DIAGNOSTICS_ENABLED_KEY } from '../shared/workout-diagnostics.js';
import { createWorkoutService } from '../app-side/workout-service.js';
import { createDummyProgramService } from '../app-side/dummy-program-service.js';
import { createFakeZosFs } from './helpers/fake-zos-fs.js';
import { buildApiWorkout, createFakeCloud, createPhoneLink, flush } from './helpers/phone-harness.js';
import { loadWatchPage } from './helpers/watch-page.js';

function sampleProfile() {
  return {
    memory: {
      system: { used: 2_800_000, total: 3_145_728 },
      app: [
        { appid: 99, used: 100, peak: 200, modules: [{ file: 'other.js', used: 100, peak: 200 }] },
        {
          appid: 42,
          used: 850_000,
          peak: 910_000,
          modules: [
            { file: 'shared/a.js', used: 1_000, peak: 1_200 },
            { file: 'data-widget/common/index.js', used: 420_000, peak: 450_000 },
            { file: '/opt/zepp/lib/b.js', used: 50_000, peak: 55_000 },
            { file: 'shared\\c.js', used: 12_000, peak: 12_000 },
            { file: 'shared/d.js', used: 80_000, peak: 85_000 },
            { file: 'shared/e.js', used: 30_000, peak: 31_000 },
            { file: 'shared/f.js', used: 90_000, peak: 92_000 },
            { file: 'shared/g.js', used: 20_000, peak: 21_000 },
            { file: 'shared/h.js', used: 70_000, peak: 71_000 },
            { file: 'shared/i.js', used: 5_000, peak: 5_000 },
          ],
        },
      ],
      leaking: [
        { appid: 99, used: 9_999, modules: [{ file: 'other-leak.js', used: 9_999 }] },
        {
          appid: 42,
          used: 18_000,
          modules: [
            { file: 'shared/small-leak.js', used: 2_000 },
            { file: 'data-widget/common/big-leak.js', used: 16_000 },
          ],
        },
      ],
    },
  };
}

test('formatMemoryProbeLine sorts modules descending, truncates to 8, uses basenames, and formats leaks', () => {
  const line = formatMemoryProbeLine('set12', () => ({ appId: 42 }), () => sampleProfile());
  assert.equal(
    line,
    '[lifto-mem] set12 free=345728 sys=2800000/3145728 app=850000 peak=910000 ' +
      'top=index.js:420000,f.js:90000,d.js:80000,h.js:70000,b.js:50000,e.js:30000,g.js:20000,c.js:12000 ' +
      'leak=big-leak.js:16000,small-leak.js:2000 others=99:100'
  );
});

test('formatMemoryProbeLine outputs leak=none when leaking is empty or absent', () => {
  const profile = sampleProfile();
  profile.memory.leaking = [];
  const line = formatMemoryProbeLine('build', () => ({ appId: 42 }), () => profile);
  assert.match(line, /^\[lifto-mem\] build free=345728 .* leak=none others=99:100$/);
});

test('formatMemoryProbeLine degrades to unavailable on missing data or thrown errors', () => {
  assert.equal(formatMemoryProbeLine('plan', () => ({ appId: 42 }), () => ({})), '[lifto-mem] plan unavailable');
  assert.equal(formatMemoryProbeLine('plan', () => ({ appId: 42 }), () => null), '[lifto-mem] plan unavailable');
  assert.equal(formatMemoryProbeLine('plan', () => ({ appId: 999 }), () => sampleProfile()), '[lifto-mem] plan unavailable');
  assert.equal(
    formatMemoryProbeLine('start', () => ({ appId: 42 }), () => { throw new Error('unsupported'); }),
    '[lifto-mem] start unavailable'
  );
  assert.equal(
    formatMemoryProbeLine('pause', null, () => sampleProfile()),
    '[lifto-mem] pause unavailable'
  );
});

test('createMemoryProbe skips getPackageInfo and getPerformance entirely when disabled', () => {
  let packageCalls = 0;
  let perfCalls = 0;
  const lines = [];
  const probe = createMemoryProbe({
    getPackageInfo: () => { packageCalls += 1; return { appId: 42 }; },
    getPerformance: () => { perfCalls += 1; return sampleProfile(); },
    isEnabled: () => false,
    log: (line) => lines.push(line),
  });
  probe.probe('build');
  probe.probe('set1');
  probe.probe('save-failed');
  assert.equal(packageCalls, 0);
  assert.equal(perfCalls, 0);
  assert.deepEqual(lines, []);
});

test('createMemoryProbe rate-limits save-failed to once per minute without throttling other tags', () => {
  let time = 10_000;
  const lines = [];
  const probe = createMemoryProbe({
    getPackageInfo: () => ({ appId: 42 }),
    getPerformance: () => sampleProfile(),
    isEnabled: () => true,
    log: (line) => lines.push(line),
    now: () => time,
  });

  probe.probe('save-failed');
  time += 10_000;
  probe.probe('save-failed');
  probe.probe('set1');
  time += 49_999;
  probe.probe('save-failed');
  time += 1;
  probe.probe('save-failed');

  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\[lifto-mem\] save-failed /);
  assert.match(lines[1], /^\[lifto-mem\] set1 /);
  assert.match(lines[2], /^\[lifto-mem\] save-failed /);
});

async function runWidgetScenario({ diagnosticsEnabled }) {
  const START = 1_700_000_000_000;
  const cloud = createFakeCloud(buildApiWorkout([[0, 2]]));
  await cloud.client.startRunningWorkout({ startTime: START - 60_000 });
  const catalogService = { ...createDummyProgramService(), mode: 'CLOUD' };
  const baseService = createWorkoutService({ client: cloud.client, catalogService });
  const link = createPhoneLink(cloud, {
    workoutService: baseService,
    diagnosticsStorage: {
      getItem: (key) => (key === WORKOUT_DIAGNOSTICS_ENABLED_KEY ? diagnosticsEnabled : undefined),
      setItem() {},
      removeItem() {},
    },
  });
  link.setAuto(true);

  const fs = createFakeZosFs();
  const logs = [];
  let perfCalls = 0;
  const watch = await loadWatchPage('workout', {
    link,
    start: START,
    fs,
    log: (...args) => logs.push(args.join(' ')),
    app: {
      getPackageInfo: () => ({ appId: 42 }),
      getPerformance: () => { perfCalls += 1; return sampleProfile(); },
    },
  });
  await flush();
  watch.clock.advance(100);
  await flush();

  const isProbeLine = (l) => l.startsWith('[lifto-mem]') && !l.startsWith('[lifto-mem] level ');
  const memLinesBeforeTap = logs.filter(isProbeLine).length;
  // Complete first set (without failing fs yet)
  const completeBtn = watch.screen.widgets.find((w) => w.visible && typeof w.props.click_func === 'function' && String(w.props.text ?? '').includes('Done'));
  assert.ok(completeBtn, `Done button should be visible among ${JSON.stringify(watch.screen.texts())}`);
  completeBtn.props.click_func(completeBtn);
  await flush();
  watch.clock.advance(1500);
  await flush();

  const afterSetLines = logs.filter(isProbeLine);

  // Now fail session file writes to trigger save-failed on the next set
  fs.openSync = () => -12;
  fs.writeFileSync = () => { throw new Error('out of memory'); };
  const nextBtn = watch.screen.widgets.find((w) => w.visible && typeof w.props.click_func === 'function' && String(w.props.text ?? '').includes('Start set'));
  if (nextBtn) {
    nextBtn.props.click_func(nextBtn);
    await flush();
    watch.clock.advance(1500);
    await flush();
  }
  const completeBtn2 = watch.screen.widgets.find((w) => w.visible && typeof w.props.click_func === 'function' && String(w.props.text ?? '').includes('Done'));
  assert.ok(completeBtn2, `Second Done button should be visible among ${JSON.stringify(watch.screen.texts())}`);
  completeBtn2.props.click_func(completeBtn2);
  await flush();
  watch.clock.advance(1500);
  await flush();

  return {
    memLines: logs.filter(isProbeLine),
    afterSetLines: afterSetLines.slice(memLinesBeforeTap),
  };
}

test('workout widget emits set and save-failed memory probes when diagnostics are enabled and nothing when disabled', async () => {
  const enabled = await runWidgetScenario({ diagnosticsEnabled: true });
  assert.ok(enabled.afterSetLines.some((l) => l.startsWith('[lifto-mem] set1 ')), `expected set1 line, got: ${enabled.memLines.join(' | ')}`);
  assert.ok(enabled.memLines.some((l) => l.startsWith('[lifto-mem] save-failed ')), `expected save-failed line, got: ${enabled.memLines.join(' | ')}`);

  const disabled = await runWidgetScenario({ diagnosticsEnabled: false });
  assert.deepEqual(disabled.memLines, []);
});
