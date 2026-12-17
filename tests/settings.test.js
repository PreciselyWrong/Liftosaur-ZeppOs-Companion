import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WORKOUT_DIAGNOSTICS_KEY, WORKOUT_DIAGNOSTICS_ENABLED_KEY, WORKOUT_DIAGNOSTICS_EMPTY, WORKOUT_DIAGNOSTIC_CODES, formatWorkoutDiagnostics } from '../shared/workout-diagnostics.js';
import { normalizeExerciseImages } from '../shared/exercise-images.js';
import { WATCH_OPTIONS } from '../shared/watch-options.js';

const source = fs.readFileSync(path.join(process.cwd(), 'setting', 'index.js'), 'utf8');
const appSideSource = fs.readFileSync(path.join(process.cwd(), 'app-side', 'index.js'), 'utf8');
const component = (type) => (props, ...children) => ({ type, props, children });

// Runs the page the way Zepp does: its imports resolved from the real shared modules, the UI
// components replaced by plain nodes. `edit` lets a test change the source, for example the wired list.
async function loadPage(edit = (text) => text) {
  const imports = [...source.matchAll(/^import \{([^}]*)\} from '([^']+)';\r?$/gm)];
  const names = [];
  const values = [];
  for (const [, list, from] of imports) {
    const module = await import(new URL(from, new URL('../setting/index.js', import.meta.url)));
    for (const name of list.split(',').map((part) => part.trim()).filter(Boolean)) {
      names.push(name);
      values.push(module[name]);
    }
  }
  let page;
  new Function(
    'AppSettingsPage', ...names, 'View', 'Text', 'TextInput', 'Button', 'Select', 'Toggle',
    edit(source).replace(/^import [^;]*;\r?\n/gm, ''),
  )(
    (definition) => { page = definition; }, ...values,
    component('View'), component('Text'), component('TextInput'), component('Button'), component('Select'), component('Toggle'),
  );
  return page;
}
// The repository's page is the Companion's; the Workout generator switches its watch options on.
const asWorkout = (text) => {
  assert.ok(text.includes('const SHOWS_WATCH_OPTIONS = false;'));
  return text.replace('const SHOWS_WATCH_OPTIONS = false;', 'const SHOWS_WATCH_OPTIONS = true;');
};
const settingsPage = await loadPage(asWorkout);
const companionPage = await loadPage();
// The base controls without the watch option sections, which have their own tests below.
const basePage = await loadPage((text) => text.replace(/const WIRED_OPTIONS = \[[^\]]*\];/, 'const WIRED_OPTIONS = [];'));

function loadSettings(initial = {}) {
  const values = new Map(Object.entries(initial));
  const writes = [];
  const context = { state: {} };
  const props = {
    settingsStorage: {
      getItem: (key) => values.get(key),
      setItem: (key, value) => {
        values.set(key, value);
        writes.push([key, value]);
      },
    },
  };

  settingsPage.getStorage.call(context, props);
  return { state: context.state, writes };
}

function renderSettings(initial = {}, page = settingsPage) {
  const values = new Map(Object.entries(initial));
  const writes = [];
  const props = {
    settingsStorage: {
      getItem: (key) => values.get(key),
      setItem: (key, value) => {
        values.set(key, value);
        writes.push([key, value]);
      },
      removeItem: (key) => values.delete(key),
    },
  };
  const context = { state: {}, getStorage: page.getStorage };
  const tree = page.build.call(context, props);
  return { tree, selects: collect(tree, 'Select'), writes, values };
}

function collect(tree, type) {
  const found = [];
  const visit = (node) => {
    if (!node) return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node.type === type) found.push(node);
    visit(node.children);
  };
  visit(tree);
  return found;
}

const texts = (tree) => collect(tree, 'Text').flatMap(({ children }) => children.filter((value) => typeof value === 'string'));
const toggle = (tree, label) => collect(tree, 'Toggle').find(({ props }) => props.label === label);
const sections = (tree) => tree.children[0].map((card) => card.children[0]);
const CONTROL_TYPES = ['Toggle', 'Select', 'TextInput', 'Button'];
const YES_NO_SETTINGS = [
  ['Exercise images', 'exerciseImages', 'exerciseImages'],
  ['Workout progress', 'showWorkoutProgress', 'showWorkoutProgress'],
  ['Plate breakdown', 'showPlateBreakdown', 'showPlateBreakdown'],
  ['Record watch diagnostics', 'workoutDiagnosticsEnabled', WORKOUT_DIAGNOSTICS_ENABLED_KEY],
];

test('loads Liftosaur API key and screen-on duration default always without writing to storage', () => {
  const { state, writes } = loadSettings();

  assert.deepEqual(state, { apiKey: '', screenOnDuration: 'always', getReadySeconds: 5, exerciseImages: false, workoutDiagnosticsEnabled: false,
    showWorkoutProgress: false, showPlateBreakdown: true });
  assert.deepEqual(writes, []);
});

test('exercise images are opt-in and preserve the saved preference', () => {
  assert.equal(loadSettings({ exerciseImages: 'true' }).state.exerciseImages, true);
  assert.equal(loadSettings({ exerciseImages: 'false' }).state.exerciseImages, false);
});

test('every yes/no setting is a Toggle and only multi-value settings are dropdowns', () => {
  const { tree, selects } = renderSettings({}, basePage);

  assert.deepEqual(collect(tree, 'Toggle').map(({ props }) => props.label), YES_NO_SETTINGS.map(([label]) => label));
  for (const { props } of selects) assert.ok(props.options.length > 2, props.label);
  for (const [label, stateKey] of YES_NO_SETTINGS) {
    assert.equal(typeof toggle(tree, label).props.value, 'boolean', label);
    assert.equal(toggle(tree, label).props.value, loadSettings().state[stateKey], label);
  }
});

test('every Toggle saves the same true or false string its readers already understand', () => {
  for (const [label, stateKey, storageKey] of YES_NO_SETTINGS) {
    for (const enabled of [true, false]) {
      const { tree, writes } = renderSettings({ [storageKey]: String(!enabled) });
      toggle(tree, label).props.onChange(enabled);
      assert.deepEqual(writes, [[storageKey, String(enabled)]], label);
      assert.equal(loadSettings({ [storageKey]: String(enabled) }).state[stateKey], enabled, label);
    }
  }
});

test('Exercise images keeps the value saved by the former On/Off dropdown', () => {
  // The dropdown saved 'true' or 'false'; its first release saved the raw boolean.
  for (const [stored, enabled] of [[undefined, false], ['false', false], ['true', true], [false, false], [true, true]]) {
    const { tree } = renderSettings(stored === undefined ? {} : { exerciseImages: stored });
    assert.equal(toggle(tree, 'Exercise images').props.value, enabled, String(stored));
  }

  const { tree, writes } = renderSettings({ exerciseImages: 'false' });
  toggle(tree, 'Exercise images').props.onChange(true);
  toggle(tree, 'Exercise images').props.onChange(false);
  assert.deepEqual(writes, [['exerciseImages', 'true'], ['exerciseImages', 'false']]);
  assert.deepEqual(writes.map(([, value]) => normalizeExerciseImages(value)), [true, false]);
});

test('Workout display switches preserve defaults and save each independent choice', () => {
  const initial = renderSettings();
  for (const [label, key, initialValue, nextValue] of [
    ['Workout progress', 'showWorkoutProgress', false, true],
    ['Plate breakdown', 'showPlateBreakdown', true, false],
  ]) {
    const control = toggle(initial.tree, label);
    assert.ok(control, label);
    assert.equal(control.props.value, initialValue);
    control.props.onChange(nextValue);
    assert.deepEqual(initial.writes.at(-1), [key, String(nextValue)]);
    assert.equal(loadSettings({ [key]: String(nextValue) }).state[key], nextValue);
  }
});

test('every dropdown shows its current choice and persists a string value', () => {
  const { selects, writes } = renderSettings({}, basePage);

  assert.deepEqual(selects.map(({ props }) => props.value), ['5', 'always']);
  assert.deepEqual(selects.map(({ props }) => props.options.length), [4, 4]);
  assert.deepEqual(selects.map(({ props }) => props.label), [
    'Ready countdown: 5 sec',
    'Screen timeout: Always',
  ]);
  assert.deepEqual(selects.map(({ props }) => props.title), [undefined, undefined]);

  selects[0].props.onChange('10');
  selects[1].props.onChange('always');
  assert.deepEqual(writes, [
    ['getReadySeconds', '10'],
    ['screenOnDuration', 'always'],
  ]);
});

test('settings are grouped in topic sections, most used first', () => {
  const layout = (tree) => sections(tree).map(([title, ...children]) => [
    title.children[0],
    children.filter(({ type }) => CONTROL_TYPES.includes(type)).map(({ props }) => props.label).join(', '),
  ]);

  assert.deepEqual(layout(renderSettings({}, basePage).tree), [
    ['Connection', 'Liftosaur API key'],
    ['Watch status', ''],
    ['Sets and rest', 'Ready countdown: 5 sec'],
    ['Workout display', 'Screen timeout: Always, Exercise images, Workout progress, Plate breakdown'],
    ['Diagnostics', 'Record watch diagnostics'],
    ['About', ''],
  ]);
  assert.deepEqual(layout(renderSettings({
    apiKey: 'lftsk_example_key',
    [WORKOUT_DIAGNOSTICS_ENABLED_KEY]: 'true',
    [WORKOUT_DIAGNOSTICS_KEY]: JSON.stringify({ version: 1, events: [{ at: 1_000, code: WORKOUT_DIAGNOSTIC_CODES.SET_TAP }] }),
  }, basePage).tree), [
    ['Connection', 'Liftosaur API key, Disconnect'],
    ['Watch status', ''],
    ['Sets and rest', 'Ready countdown: 5 sec'],
    ['Workout display', 'Screen timeout: Always, Exercise images, Workout progress, Plate breakdown'],
    ['Diagnostics', 'Record watch diagnostics, Select and copy logs'],
    ['About', ''],
  ]);
});

test('each explained control has one identically styled helper right below it', () => {
  const { tree } = renderSettings({
    [WORKOUT_DIAGNOSTICS_ENABLED_KEY]: 'true',
    [WORKOUT_DIAGNOSTICS_KEY]: JSON.stringify({ version: 1, events: [{ at: 1_000, code: WORKOUT_DIAGNOSTIC_CODES.SET_TAP }] }),
  }, basePage);
  const helpers = new Map([
    ['Liftosaur API key', 'Find your API key in Liftosaur.'],
    ['Ready countdown: 5 sec', 'Counts down before a timed set starts.'],
    ['Screen timeout: Always', null],
    ['Exercise images', 'Uses the most watch memory; paused automatically when the watch is low on memory.'],
    ['Workout progress', 'Show completed sets at the top of the watch.'],
    ['Plate breakdown', 'Recomputed on each weight change while resting or editing a set.'],
    ['Record watch diagnostics', 'Adds a write on each tap, for troubleshooting. Open this Lifto app on the watch to apply the change.'],
    ['Select and copy logs', 'Open the field, then long-press, Select all and Copy.'],
  ]);
  const helperStyles = [];
  for (const children of sections(tree)) {
    children.forEach((node, index) => {
      if (!CONTROL_TYPES.includes(node.type)) return;
      assert.ok(helpers.has(node.props.label), node.props.label);
      const next = children[index + 1];
      const helper = helpers.get(node.props.label);
      if (!helper) {
        assert.ok(!next || CONTROL_TYPES.includes(next.type), `${node.props.label} needs no helper`);
        return;
      }
      assert.equal(next.type, 'Text', node.props.label);
      assert.deepEqual(next.children, [helper]);
      helperStyles.push(next.props);
    });
  }

  assert.equal(helperStyles.length, [...helpers.values()].filter(Boolean).length);
  for (const style of helperStyles) assert.deepEqual(style, helperStyles[0]);
  const [apiKey, copyLogs] = collect(tree, 'TextInput');
  assert.deepEqual(copyLogs.props.labelStyle, apiKey.props.labelStyle);
});

test('the rest timer note explains its section instead of floating between controls', () => {
  const setsAndRest = sections(renderSettings().tree).find(([title]) => title.children[0] === 'Sets and rest');

  assert.equal(setsAndRest[0].children[0], 'Sets and rest');
  assert.deepEqual(setsAndRest[1].children, ['Rest timers follow your Liftosaur settings.']);
  assert.equal(CONTROL_TYPES.includes(setsAndRest[2].type), true);
});

test('the settings page uses flex column cards with centered section titles', () => {
  const cardStyle = source.slice(source.indexOf('const CARD_STYLE'), source.indexOf('};', source.indexOf('const CARD_STYLE')));

  assert.match(cardStyle, /display:\s*'flex'/);
  assert.match(cardStyle, /flexDirection:\s*'column'/);
  for (const [title] of sections(renderSettings().tree)) {
    assert.equal(title.type, 'Text');
    assert.equal(title.props.style.textAlign, 'center');
  }
  assert.doesNotMatch(source, /'Lifto Companion'|'Workout settings'|'Account help'/);
  assert.doesNotMatch(source, /title:\s*'Get ready countdown'/);
  assert.doesNotMatch(source, /Exercise images \(List \+ Info \+ Prepare\)/);
  assert.doesNotMatch(source, /'REST TIMERS'|'WORKOUT DISPLAY'|'API KEY'/);
  assert.doesNotMatch(source, /pre-line|\. \\n|\\n\d/, 'separate Text elements, not newlines, lay out the page');
});

test('phone settings show watch diagnostic steps only after a sanitized report arrives', () => {
  const report = JSON.stringify({
    version: 1,
    events: [{ at: 1_000, code: WORKOUT_DIAGNOSTIC_CODES.SET_TAP }],
  });
  const { tree } = renderSettings({ [WORKOUT_DIAGNOSTICS_ENABLED_KEY]: 'true', [WORKOUT_DIAGNOSTICS_KEY]: report }, basePage);
  const diagnostics = sections(tree).find(([title]) => title.children[0] === 'Diagnostics');

  assert.equal(tree.children[0].length, 6);
  assert.deepEqual(texts(diagnostics).slice(0, 4), [
    'Diagnostics',
    'Adds a write on each tap, for troubleshooting. Open this Lifto app on the watch to apply the change.',
    'Recent watch steps',
    'Sent when Lifto connects or resumes.',
  ]);
  assert.ok(texts(diagnostics).includes('1970-01-01T00:00:01.000Z UTC SET_TAP'));
});

test('watch diagnostics require an explicit phone toggle and clear the report when disabled', () => {
  assert.equal(loadSettings().state.workoutDiagnosticsEnabled, false);
  const initial = renderSettings();
  const diagnosticsToggle = toggle(initial.tree, 'Record watch diagnostics');
  assert.ok(diagnosticsToggle);
  assert.equal(diagnosticsToggle.props.value, false);
  diagnosticsToggle.props.onChange(true);
  assert.deepEqual(initial.writes, [[WORKOUT_DIAGNOSTICS_ENABLED_KEY, 'true']]);
  const enabled = renderSettings({ [WORKOUT_DIAGNOSTICS_ENABLED_KEY]: 'true', [WORKOUT_DIAGNOSTICS_KEY]: 'saved' });
  const enabledDiagnostics = toggle(enabled.tree, 'Record watch diagnostics');
  assert.equal(enabledDiagnostics.props.value, true);
  enabledDiagnostics.props.onChange(false);
  assert.deepEqual(enabled.writes, [[WORKOUT_DIAGNOSTICS_ENABLED_KEY, 'false']]);
  assert.equal(enabled.values.has(WORKOUT_DIAGNOSTICS_KEY), false);
});

test('diagnostics card provides multiline enabled TextInput for copying logs with full report value and copy instructions', () => {
  const report = JSON.stringify({
    version: 1,
    previousEvents: [{ at: 100, code: WORKOUT_DIAGNOSTIC_CODES.RENDER_END, secret: "private detail" }],
    events: [{ at: 1_000, code: WORKOUT_DIAGNOSTIC_CODES.SET_TAP }],
  });
  const { tree } = renderSettings({
    apiKey: 'test-api-key-placeholder',
    [WORKOUT_DIAGNOSTICS_ENABLED_KEY]: 'true',
    [WORKOUT_DIAGNOSTICS_KEY]: report,
  });
  const text = texts(tree);

  const copyInput = collect(tree, 'TextInput').find(({ props }) => props.label === 'Select and copy logs');
  assert.ok(copyInput, 'export TextInput should be rendered');
  assert.equal(copyInput.props.multiline, true);
  assert.equal(copyInput.props.rows, 6);
  assert.equal(copyInput.props.settingsKey, undefined);
  assert.notEqual(copyInput.props.disabled, true);
  assert.equal(copyInput.props.value, formatWorkoutDiagnostics(report));
  assert.doesNotMatch(copyInput.props.value, /secret_12345|private detail/);
  for (const line of copyInput.props.value.split('\n').slice(-3)) assert.ok(text.includes(line));
  assert.ok(text.includes('Open the field, then long-press, Select all and Copy.'));
});

test('diagnostics export TextInput onChange cannot modify storage or overwrite canonical report', () => {
  const report = JSON.stringify({
    version: 1,
    events: [{ at: 1_000, code: WORKOUT_DIAGNOSTIC_CODES.SET_TAP }],
  });
  const { tree, writes, values } = renderSettings({
    [WORKOUT_DIAGNOSTICS_ENABLED_KEY]: 'true',
    [WORKOUT_DIAGNOSTICS_KEY]: report,
  });

  const copyInput = collect(tree, 'TextInput').find(({ props }) => props.label === 'Select and copy logs');
  assert.ok(copyInput);
  const writeCountBefore = writes.length;
  copyInput.props.onChange('malicious edit');
  assert.equal(writes.length, writeCountBefore);
  assert.equal(values.get(WORKOUT_DIAGNOSTICS_KEY), report);
});

test('diagnostics export control is hidden when there are no valid diagnostics or when disabled', () => {
  const empty = renderSettings({ [WORKOUT_DIAGNOSTICS_ENABLED_KEY]: 'true' });
  assert.equal(collect(empty.tree, 'TextInput').some(({ props }) => props.label === 'Select and copy logs'), false);
  assert.ok(texts(empty.tree).includes('No watch diagnostics yet'));
  assert.equal(texts(empty.tree).includes('Open the field, then long-press, Select all and Copy.'), false);

  const disabled = renderSettings({
    [WORKOUT_DIAGNOSTICS_ENABLED_KEY]: 'false',
    [WORKOUT_DIAGNOSTICS_KEY]: JSON.stringify({ version: 1, events: [{ at: 1_000, code: WORKOUT_DIAGNOSTIC_CODES.BOOT }] }),
  });
  assert.equal(collect(disabled.tree, 'TextInput').some(({ props }) => props.label === 'Select and copy logs'), false);
  assert.equal(texts(disabled.tree).includes('No watch diagnostics yet'), false);
});

test('account status uses separate centered lines instead of ignored newline characters', () => {
  const statusStyle = source.slice(source.indexOf('const STATUS_STYLE'), source.indexOf('function settingsHeading'));

  assert.match(statusStyle, /flexDirection:\s*'column'/);
  assert.match(source, /hasKey \? 'Connected to Liftosaur' : 'Demo mode'/);
  assert.match(source, /hasKey \? maskedKey : 'Add an API key to sync your workouts\.'/);
  assert.doesNotMatch(source, /Demo mode\\n|Liftosaur\\n/);
});

test('the Side Service defaults exercise images off even in demo mode', () => {
  assert.match(appSideSource, /let exerciseImages = false/);
  assert.match(appSideSource, /normalizeExerciseImages\(storage\.getItem\('exerciseImages'\)\)/);
});

test('the settings page explains that Liftosaur owns rest defaults', () => {
  assert.ok(texts(renderSettings().tree).includes('Rest timers follow your Liftosaur settings.'));
  assert.doesNotMatch(source, /defaultStandardRest|defaultWarmupRest|defaultSupersetRest/);
});

test('keeps a stored API key without writing it during load', () => {
  const { state, writes } = loadSettings({ apiKey: 'lftsk_example' });
  assert.equal(state.apiKey, 'lftsk_example');
  assert.deepEqual(writes, []);
});

test('loads and preserves allowed screen-on duration settings without writing during load', () => {
  for (const allowed of [60, 120, 240, 'always']) {
    const { state, writes } = loadSettings({ screenOnDuration: allowed });
    assert.equal(state.screenOnDuration, allowed);
    assert.deepEqual(writes, []);
  }
});

test('the settings page configures screen-on duration options 60, 120, 240 and always', () => {
  assert.match(source, /screenOnDuration/);
  assert.match(source, /60/);
  assert.match(source, /120/);
  assert.match(source, /240/);
  assert.match(source, /always/i);
});

test('the Side Service keeps screen-on local but never reads local timer settings', () => {
  assert.match(appSideSource, /screenOnDuration/);
  assert.doesNotMatch(appSideSource, /defaultStandardRest|defaultWarmupRest|defaultSupersetRest/);
});

const HEALTH_REPORT = {
  version: 1,
  events: [{ at: 1_000, code: WORKOUT_DIAGNOSTIC_CODES.SET_TAP }],
  details: { runtime: { appVersion: '0.5.15', appCode: 51 } },
  health: {
    version: 1, seq: 2, unclean: 0,
    run: { at: Date.UTC(2026, 10, 29, 9, 30), minFree: 200 * 1024, imageRequests: 12, imageRefusals: 5, imageFailures: 1, saveWorstMs: 420 },
  },
};
const watchStatus = (tree) => sections(tree).find(([title]) => title.children[0] === 'Watch status');

test('Watch status sits right after Connection and says in plain words what the last workout cost the watch', () => {
  const { tree } = renderSettings({ [WORKOUT_DIAGNOSTICS_ENABLED_KEY]: 'true', [WORKOUT_DIAGNOSTICS_KEY]: JSON.stringify(HEALTH_REPORT) });
  assert.deepEqual(sections(tree).map(([title]) => title.children[0]).slice(0, 2), ['Connection', 'Watch status']);
  const lines = texts(watchStatus(tree));
  assert.ok(lines.includes('Last report: 2026-11-29 09:30 UTC'), lines.join('|'));
  assert.ok(lines.includes('Lowest free memory: 200 KB'));
  assert.ok(lines.includes('Low: under 256 KB, images are paused'));
  assert.ok(lines.includes('Images: 12 requested, 5 refused for low memory, 1 failed'));
  assert.ok(lines.includes('Slowest set save: 420 ms'));
  assert.equal(lines.some((line) => /[{}]|undefined|NaN/.test(line)), false);
});

test('Watch status verdict follows the memory governor thresholds', () => {
  const verdict = (kb) => {
    const report = { ...HEALTH_REPORT, health: { ...HEALTH_REPORT.health, run: { ...HEALTH_REPORT.health.run, minFree: kb * 1024 } } };
    return texts(watchStatus(renderSettings({ [WORKOUT_DIAGNOSTICS_KEY]: JSON.stringify(report) }).tree)).filter((line) => /^(Good|Getting low|Low|Critical):/.test(line));
  };
  assert.deepEqual(verdict(500), ['Good: 384 KB or more']);
  assert.deepEqual(verdict(300), ['Getting low: under 384 KB, images are still shown']);
  assert.deepEqual(verdict(200), ['Low: under 256 KB, images are paused']);
  assert.deepEqual(verdict(100), ['Critical: under 160 KB, images are paused']);
});

test('Watch status shows one helper line until the watch has reported, and needs no diagnostics', () => {
  const lines = texts(watchStatus(renderSettings().tree));
  assert.deepEqual(lines, ['Watch status', 'The watch has not reported yet. Open Lifto on the watch to send its status.']);
});

test('Watch status and About work with Record watch diagnostics off, and count failed session saves', () => {
  const health = { ...HEALTH_REPORT.health, run: { ...HEALTH_REPORT.health.run, saveFailures: 2, saveFailure: 'write' } };
  const stored = JSON.stringify({ version: 1, events: [], details: { runtime: { appVersion: '0.5.16', appCode: 52 } }, health });
  const { tree } = renderSettings({ [WORKOUT_DIAGNOSTICS_KEY]: stored });
  assert.equal(toggle(tree, 'Record watch diagnostics').props.value, false);
  const lines = texts(watchStatus(tree));
  assert.ok(lines.includes('Lowest free memory: 200 KB'), lines.join('|'));
  assert.ok(lines.includes('Session saves that failed: 2'), lines.join('|'));
  assert.ok(texts(tree).includes('Lifto watch app 0.5.16 (build 52)'));
  assert.equal(texts(tree).includes('Recent watch steps'), false, 'the step log stays hidden');
  const none = texts(watchStatus(renderSettings({ [WORKOUT_DIAGNOSTICS_KEY]: JSON.stringify({ ...JSON.parse(stored), health: HEALTH_REPORT.health }) }).tree));
  assert.ok(none.includes('Session saves that failed: 0'), none.join('|'));
});

test('turning Record watch diagnostics off deletes the step log and keeps the health summary', () => {
  const report = JSON.stringify({ ...HEALTH_REPORT, details: { runtime: { appVersion: '0.5.16', appCode: 52 } } });
  const { tree, values } = renderSettings({ [WORKOUT_DIAGNOSTICS_ENABLED_KEY]: 'true', [WORKOUT_DIAGNOSTICS_KEY]: report });
  toggle(tree, 'Record watch diagnostics').props.onChange(false);
  const kept = JSON.parse(values.get(WORKOUT_DIAGNOSTICS_KEY));
  assert.deepEqual(kept.events, []);
  assert.equal(kept.health.run.imageRequests, 12);
  assert.equal(kept.details.runtime.appVersion, '0.5.16');
  const status = texts(watchStatus(renderSettings({ [WORKOUT_DIAGNOSTICS_KEY]: values.get(WORKOUT_DIAGNOSTICS_KEY) }).tree));
  assert.ok(status.includes('Images: 12 requested, 5 refused for low memory, 1 failed'));
});

test('the memory, speed and diagnostics options say what they cost', () => {
  const { tree } = renderSettings();
  const helperAfter = (label) => {
    const all = sections(tree).flat();
    return all[all.findIndex((node) => node.props?.label === label) + 1].children[0];
  };
  assert.equal(helperAfter('Exercise images'), 'Uses the most watch memory; paused automatically when the watch is low on memory.');
  assert.equal(helperAfter('Plate breakdown'), 'Recomputed on each weight change while resting or editing a set.');
  assert.equal(helperAfter('Record watch diagnostics'), 'Adds a write on each tap, for troubleshooting. Open this Lifto app on the watch to apply the change.');
});

test('the API key is always stored trimmed and there is no separate Save key button', () => {
  const { tree, writes } = renderSettings();
  const field = collect(tree, 'TextInput')[0];
  assert.equal(collect(tree, 'Button').some(({ props }) => props.label === 'Save key'), false);
  assert.equal(field.props.settingsKey, 'apiKey');
  field.props.onChange('  lftsk_example_key \n');
  field.props.onChange({ value: ' lftsk_other_key ' });
  assert.deepEqual(writes, [['apiKey', 'lftsk_example_key'], ['apiKey', 'lftsk_other_key']]);
});

test('the API key help sits under the key field only while no key is set', () => {
  const connection = (initial) => sections(renderSettings(initial).tree)[0];
  const demo = connection({});
  const fieldIndex = demo.findIndex((node) => node.type === 'TextInput');
  assert.deepEqual(demo.slice(fieldIndex + 1).flatMap((node) => node.children).filter((value) => typeof value === 'string'), [
    'Find your API key in Liftosaur.',
    '1. Open Liftosaur.',
    '2. Go to Settings > API Keys.',
    '3. Copy your personal key.',
    '4. Paste it in the field above.',
  ]);
  const connected = renderSettings({ apiKey: 'lftsk_example_key' });
  assert.equal(texts(connected.tree).includes('1. Open Liftosaur.'), false);
  assert.equal(sections(connected.tree).some(([title]) => title.children[0] === 'Help'), false);
});

test('the diagnostics report is shown once: a short tail as text and the full report in the copy field', () => {
  const events = Array.from({ length: 6 }, (_, index) => ({ at: 1_000 + index * 10, code: WORKOUT_DIAGNOSTIC_CODES.SET_TAP }));
  const stored = JSON.stringify({ version: 1, events });
  const { tree } = renderSettings({ [WORKOUT_DIAGNOSTICS_ENABLED_KEY]: 'true', [WORKOUT_DIAGNOSTICS_KEY]: stored });
  const full = formatWorkoutDiagnostics(stored).split('\n');
  const field = collect(tree, 'TextInput').find(({ props }) => props.label === 'Select and copy logs');
  assert.equal(field.props.value, full.join('\n'));
  assert.ok(field.props.rows <= 6);
  const diagnostics = texts(sections(tree).find(([title]) => title.children[0] === 'Diagnostics'));
  const shown = diagnostics.filter((line) => full.includes(line));
  assert.deepEqual(shown, full.slice(-3));
});

test('the About line names the watch build the watch reported, and does not invent one', () => {
  const last = (tree) => texts(tree).at(-1);
  assert.equal(last(renderSettings({ [WORKOUT_DIAGNOSTICS_KEY]: JSON.stringify(HEALTH_REPORT) }).tree), 'Lifto watch app 0.5.15 (build 51)');
  assert.equal(last(renderSettings().tree), 'The watch app version shows here once the watch has reported.');
});

test('an option the watch does not read yet is not rendered, a wired one is and saves a normalized string', async () => {
  const unwired = renderSettings({}, basePage);
  assert.equal(collect(unwired.tree, 'Select').some(({ props }) => props.label.startsWith('Memory mode')), false);
  assert.equal(collect(unwired.tree, 'Toggle').some(({ props }) => props.label === 'Rest halo'), false);

  const page = await loadPage((text) => asWorkout(text).replace(/const WIRED_OPTIONS = \[[^\]]*\];/, "const WIRED_OPTIONS = ['memoryMode', 'restHalo'];"));
  const wired = renderSettings({ memoryMode: 'light' }, page);
  const mode = collect(wired.tree, 'Select').find(({ props }) => props.label.startsWith('Memory mode'));
  assert.equal(mode.props.label, 'Memory mode: Light always');
  assert.equal(mode.props.value, 'light');
  mode.props.onChange('bogus');
  mode.props.onChange('full');
  const halo = toggle(wired.tree, 'Rest halo');
  assert.equal(halo.props.value, true);
  halo.props.onChange(false);
  assert.deepEqual(wired.writes, [['memoryMode', 'auto'], ['memoryMode', 'full'], ['restHalo', 'false']]);
  assert.equal(collect(wired.tree, 'Toggle').some(({ props }) => props.label === 'Rest vibration'), false);
});

test('the settings page lists every watch option, in its group, with its helper text', () => {
  const { tree } = renderSettings();
  const titles = sections(tree).map(([title]) => title.children[0]);
  assert.deepEqual(titles, [
    'Connection', 'Watch status', 'Sets and rest', 'Workout display', 'Memory', 'Exercise image places', 'Rest',
    'Set screen', 'Sync and start', 'Diagnostics', 'About',
  ]);
  const controls = [...collect(tree, 'Select'), ...collect(tree, 'Toggle')].length;
  const base = [...collect(renderSettings({}, basePage).tree, 'Select'), ...collect(renderSettings({}, basePage).tree, 'Toggle')].length;
  assert.equal(controls - base, WATCH_OPTIONS.length, 'one control per option');
  for (const text of ['Vibrates shortly before rest ends.', 'Hiding it frees a little memory. A set that needs it still shows it.', 'Skips program browsing and opens your next workout.']) {
    assert.ok(texts(tree).includes(text), text);
  }
});

test('on the fully wired page every option control has exactly one helper below it, styled like every other helper', () => {
  const optionTitles = ['Memory', 'Exercise image places', 'Rest', 'Set screen', 'Sync and start'];
  const baseHelperStyle = (() => {
    const { tree } = renderSettings({}, basePage);
    const children = sections(tree).find(([title]) => title.children[0] === 'Sets and rest');
    const index = children.findIndex((node) => node.props?.label === 'Ready countdown: 5 sec');
    return children[index + 1].props;
  })();
  let controls = 0;
  for (const children of sections(renderSettings().tree)) {
    if (!optionTitles.includes(children[0].children[0])) continue;
    children.forEach((node, index) => {
      if (!CONTROL_TYPES.includes(node.type)) return;
      controls += 1;
      assert.ok(node.props.label && node.props.label.trim(), 'a control has a label');
      const next = children[index + 1];
      assert.equal(next?.type, 'Text', `${node.props.label} has a helper below it`);
      assert.ok(next.children.length === 1 && typeof next.children[0] === 'string' && next.children[0].trim(), `${node.props.label}: non-empty helper text`);
      assert.deepEqual(next.props, baseHelperStyle, `${node.props.label}: helper styled like the others`);
      const after = children[index + 2];
      assert.ok(!after || CONTROL_TYPES.includes(after.type) || after.type !== 'Text', `${node.props.label}: one helper only`);
    });
  }
  assert.equal(controls, WATCH_OPTIONS.length, 'one control per option');
});

test('the Companion settings page shows no watch option, since only the Workout app reads them', () => {
  const titles = sections(renderSettings({}, companionPage).tree).map(([title]) => title.children[0]);
  assert.deepEqual(titles, ['Connection', 'Watch status', 'Sets and rest', 'Workout display', 'Diagnostics', 'About']);
});
