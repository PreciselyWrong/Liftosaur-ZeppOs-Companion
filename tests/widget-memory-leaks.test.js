import test from 'node:test';
import { readWatchOptions } from '../shared/watch-options.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createWorkoutDiagnostics, WORKOUT_DIAGNOSTIC_CODES } from '../shared/workout-diagnostics.js';
import { MESSAGE_TYPES } from '../shared/protocol.js';
import { EXTENSION_SCREENS } from '../shared/workout-extension-nav.js';
import * as restVisual from '../shared/rest-visual.js';

const root = process.cwd();
const widgetSource = fs.readFileSync(path.join(root, 'data-widget', 'common', 'index.js'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`Function ${name} not found`);
  let parenDepth = 0;
  let bodyStart = -1;
  for (let i = start + `function ${name}`.length; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth -= 1;
    else if (ch === '{' && parenDepth === 0) {
      bodyStart = i;
      break;
    }
  }
  if (bodyStart === -1) throw new Error(`Body not found for ${name}`);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

function extractLifecycleMethod(source, name) {
  const marker = `    ${name}() {`;
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`Lifecycle method ${name} not found`);
  let depth = 0;
  let inBrace = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') {
      depth += 1;
      inBrace = true;
    } else if (ch === '}') {
      depth -= 1;
      if (inBrace && depth === 0) {
        return `function ${source.slice(start + 4, i + 1)}`;
      }
    }
  }
  throw new Error(`Unclosed lifecycle method ${name}`);
}

function compile(source, names, state, entry) {
  const code = names.map((name) => extractFunction(source, name)).join('\n\n');
  const fn = new Function('state', `with (state) {\n${code}\nreturn ${entry};\n}`);
  return fn(state);
}

test('updatePreparedRestVisuals deletes replaced action widget from widgetSpecs', () => {
  let nextId = 1;
  const deleted = [];
  const state = {
    widget: { BUTTON: 'BUTTON', ARC: 'ARC', STROKE_RECT: 'STROKE_RECT', TEXT: 'TEXT' },
    LAYOUT: { isFitted: false, fit: (props) => props },
    THEME: { primary: 0x8356f6, primaryLight: 0xa48bfa, yellow: 0xffd820, error: 0xff8066, textPrimary: 0xffffff, bg: 0x000000 },
    SESSION_STATES: { REST: 'REST' },
    activeWidgets: [],
    liveWidgets: {},
    widgetSpecs: new Map(),
    widgetPlan: null,
    plannedBuild: true,
    controllerUiDirty: false,
    isTearingDown: false,
    isPaused: false,
    hasBuilt: true,
    isDispatchingClick: false,
    controllerChanges: 0,
    workoutDiagnostics: createWorkoutDiagnostics(),
    WORKOUT_DIAGNOSTIC_CODES,
    exerciseImages: null,
    PRELOAD_TAP_QUIET_MS: 5000,
    UI_WORK_QUIET_MS: 1000,
    scheduleRenderUI() {},
    createWidget: (_type, props) => ({ id: nextId++, props }),
    deleteWidget: (w) => deleted.push(w),
    updateRestBezelAndHalo() {},
    updateLiveWidget: () => true,
    getChangedFieldTextColor: ({ normalColor }) => normalColor,
    ...restVisual,
  };

  const restStatusColor = compile(widgetSource, ['restStatusColor'], state, 'restStatusColor');
  state.restStatusColor = restStatusColor;
  const addLiveButton = compile(
    widgetSource,
    ['addRawWidget', 'createSpecWidget', 'addActionWidget', 'addLiveButton'],
    state,
    'addLiveButton'
  );
  const updatePreparedRestVisuals = compile(
    widgetSource,
    ['addRawWidget', 'createSpecWidget', 'addActionWidget', 'updatePreparedRestVisuals'],
    state,
    'updatePreparedRestVisuals'
  );

  addLiveButton('actionButton', {
    x: 10, y: 10, w: 100, h: 40,
    normal_color: restStatusColor({ isPaused: false, isOvertime: false }),
    press_color: 0x000000,
    click_func: () => {},
  });
  state.liveWidgets.restBezel = { widget: { id: 999 }, props: {} };

  assert.equal(state.widgetSpecs.size, 1);
  assert.equal(state.activeWidgets.length, 1);

  const states = [
    { isPaused: true, isOvertime: false },
    { isPaused: false, isOvertime: true },
    { isPaused: false, isOvertime: false },
    { isPaused: true, isOvertime: false },
    { isPaused: false, isOvertime: true },
    { isPaused: false, isOvertime: false },
  ];

  for (const rest of states) {
    updatePreparedRestVisuals({ state: 'REST', rest, pending: { changes: {} } });
  }

  assert.equal(deleted.length, states.length);
  assert.equal(state.activeWidgets.length, 1);
  assert.equal(state.widgetSpecs.size, 1, 'replaced action buttons must be removed from widgetSpecs');
  assert.equal(state.widgetSpecs.has(state.liveWidgets.actionButton.widget), true);
});

test('renderExerciseInfo reads current workout view at click time instead of capturing render-time details', () => {
  const createdButtons = [];
  const openedNotes = [];
  let currentView = {
    state: 'ACTIVE_SET',
    exerciseName: 'Bench Press',
    exerciseDetails: 'Old details',
    exerciseImageUrl: 'https://example.com/bench.png',
  };
  const state = {
    widget: { BUTTON: 'BUTTON' },
    THEME: { cardActive: 1, card: 2, primaryLight: 3 },
    SESSION_STATES: { REST: 'REST' },
    LAYOUT: { fit: (props) => props },
    px: (v) => v,
    font: () => 18,
    exerciseImages: null, watchOptions: readWatchOptions(), hiddenSteppers: {}, releaseHeldSteppers() {},
    workoutController: { view: () => currentView },
    addWidget(_type, props) {
      createdButtons.push(props);
      return props;
    },
    openNotes(name, details, imageUrl) {
      openedNotes.push({ name, details, imageUrl });
    },
  };

  const renderExerciseInfo = compile(widgetSource, ['renderExerciseInfo'], state, 'renderExerciseInfo');
  renderExerciseInfo('Bench Press', 'Old details', 88, 38, 'https://example.com/bench.png', false);

  currentView = {
    state: 'REST',
    pending: {
      exerciseName: 'Squat',
      exerciseDetails: 'Updated details',
      exerciseImageUrl: 'https://example.com/squat.png',
    },
  };

  createdButtons[0].click_func();
  assert.deepEqual(openedNotes, [{
    name: 'Squat',
    details: 'Updated details',
    imageUrl: 'https://example.com/squat.png',
  }]);
});

test('renderActiveSetScreen and renderReadyScreen closures do not capture the view object', () => {
  const activeSetFn = extractFunction(widgetSource, 'renderActiveSetScreen');
  const readyFn = extractFunction(widgetSource, 'renderReadyScreen');

  const actionButtonStart = activeSetFn.indexOf("addLiveButton('actionButton'");
  assert.ok(actionButtonStart !== -1);
  const actionButtonBlock = activeSetFn.slice(actionButtonStart);
  const clickFuncStart = actionButtonBlock.indexOf('click_func:');
  const clickFuncBlock = actionButtonBlock.slice(clickFuncStart);
  assert.doesNotMatch(clickFuncBlock, /\bview\./, 'actionButton click_func must not capture view');

  const startBtnStart = readyFn.indexOf("diagnosticAction: 'START_WORKOUT'");
  assert.ok(startBtnStart !== -1);
  const startBtnBlock = readyFn.slice(startBtnStart);
  assert.doesNotMatch(startBtnBlock, /\bview\./, 'Start workout click_func must not capture view');
});

test('browse state is cleared when a workout becomes active and returnAfterDiscard re-fetches', () => {
  const startedLoads = [];
  const state = {
    isBusy: false,
    statusMessage: '',
    errorMessage: '',
    dayPlan: null,
    programs: [{ id: 'p1', name: 'Program 1' }],
    selectedProgram: { id: 'p1', name: 'Program 1' },
    outline: { programId: 'p1', weeks: [{ number: 1, days: [{ number: 1 }] }] },
    selectedWeek: { number: 1, days: [{ number: 1 }] },
    defaultWorkoutPlan: { programId: 'p1', week: 1, dayInWeek: 1 },
    defaultWorkoutFetchedAt: 123456,
    finishState: null,
    isOverviewOpen: false,
    overviewPage: 0,
    readyPage: 0,
    listPage: 0,
    screen: EXTENSION_SCREENS.HOME,
    EXTENSION_SCREENS,
    defaultDirectSync: () => ({ mode: 'DIRECT' }),
    workoutController: {
      loadPlan() {},
      startWorkout() {},
      clear() {},
    },
    nativePauseReconciler: { reset() {} },
    renderUI() {},
    scheduleRenderUI() {},
    startInitialNetworkLoad() { startedLoads.push(true); },
  };

  const clearBrowseState = compile(widgetSource, ['clearBrowseState'], state, 'clearBrowseState');
  const returnAfterDiscard = compile(widgetSource, ['returnAfterDiscard'], state, 'returnAfterDiscard');

  clearBrowseState();
  assert.deepEqual(state.programs, []);
  assert.equal(state.selectedProgram, null);
  assert.equal(state.outline, null);
  assert.equal(state.selectedWeek, null);
  assert.equal(state.defaultWorkoutPlan, null);
  assert.equal(state.defaultWorkoutFetchedAt, null);

  returnAfterDiscard();
  assert.equal(state.screen, EXTENSION_SCREENS.LOADING);
  assert.equal(startedLoads.length, 1);
});

test('replyBytes avoids JSON.stringify when diagnostics are off or on', () => {
  const diagnostics = createWorkoutDiagnostics({ flushDelayMs: 0 });
  const reply = {
    type: MESSAGE_TYPES.GET_WORKOUT_CURRENT_RESULT,
    payload: {
      workout: {
        id: 'w1',
        startTime: 1000,
        exercises: [{ name: 'Squat', sets: [{ weight: 100, reps: 5 }] }],
      },
      toJSON() {
        throw new Error('replyBytes must not call JSON.stringify');
      },
    },
  };

  diagnostics.record(WORKOUT_DIAGNOSTIC_CODES.BOOT);
  diagnostics.record(WORKOUT_DIAGNOSTIC_CODES.PHONE_REPLY, { request: MESSAGE_TYPES.GET_WORKOUT_CURRENT }, reply);
  diagnostics.setEnabled(true);

  const runOff = diagnostics.prepareUpload().payload.diagnostics.health.run;
  assert.ok(Number.isFinite(runOff.replyBytes) && runOff.replyBytes > 0, 'replyBytes must estimate size without JSON.stringify');

  diagnostics.record(WORKOUT_DIAGNOSTIC_CODES.PHONE_REPLY, { request: MESSAGE_TYPES.GET_WORKOUT_CURRENT }, reply);
  const runOn = diagnostics.prepareUpload().payload.diagnostics.health.run;
  assert.ok(Number.isFinite(runOn.replyBytes) && runOn.replyBytes > 0, 'replyBytes must estimate size without JSON.stringify when enabled');
});
