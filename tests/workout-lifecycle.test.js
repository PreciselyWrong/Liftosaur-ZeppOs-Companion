import { stopRestPulseAnimation } from '../shared/rest-visual.js';
import { readWatchOptions } from '../shared/watch-options.js';
import { holdExerciseImagesWhile, UI_WORK_QUIET_MS } from '../shared/exercise-image-client.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import { createWorkoutDiagnostics, phoneFailureReason, WORKOUT_DIAGNOSTIC_CODES } from '../shared/workout-diagnostics.js';
import { withCompactAccept } from '../shared/compact-plan.js';
import { withRequestTimeout } from '../shared/request-timeout.js';
import { MESSAGE_TYPES } from '../shared/protocol.js';
import { SESSION_STATES } from '../shared/workout-session.js';
import { EXTENSION_SCREENS } from '../shared/workout-extension-nav.js';
import { createWatchDiagnostics } from '../shared/watch-diagnostics.js';
import { capDiagnosticsUpload } from '../shared/diagnostics-upload.js';
import { ALWAYS_SCREEN_ON_MS, normalizeScreenOnDuration } from '../shared/screen-on.js';

const source = readFileSync(new URL('../data-widget/common/index.js', import.meta.url), 'utf8');
function extract(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf('\n}', start) + 2);
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture() {
  const calls = [];
  const timers = new Map();
  const delays = new Map();
  const values = new Map();
  let nextTimer = 0;
  const diagnostics = createWorkoutDiagnostics({
    getItem: key => values.get(key),
    setItem: (key, value) => { calls.push('storage'); values.set(key, value); },
    removeItem: key => values.delete(key),
  });
  diagnostics.setEnabled(true);
  const controller = {
    persist: () => calls.push('persist'),
    adjustWeight: () => calls.push('adjust'),
    dispose: () => calls.push('dispose'),
    configureTimedSets: () => calls.push('configure'),
    retryPendingWrites: async () => false,
    requestRefresh: async () => false,
    view: () => ({ state: SESSION_STATES.ACTIVE_SET }),
    status: () => ({ code: 'idle' }),
    plan: () => ({}),
  };
  const env = {
    stopRestPulseAnimation, restHaloWidgets: [], restPulseAnimHandles: [], restPulseAttempted: false,
    prop: { ANIM_STATUS: 1, ALPHA: 2 }, anim_status: { STOP: 3 },
    hasBuilt: true, isTearingDown: false, isPaused: false, lifecycleGeneration: 0,
    controllerUiDirty: false, renderScheduled: false, renderTimer: null,
    connectionRetryTimer: null, connectionRetryAttempt: 0,
    displaySettingsLoad: null, deviceStorage: null, storedAccountSettingsText: null,
    ACCOUNT_SETTINGS_KEY: 'liftosaur.extension.settings.v1',
    STORED_ACCOUNT_SETTING_KEYS: ['screenOnDuration', 'getReadySeconds', 'exerciseImages', 'showWorkoutProgress', 'showPlateBreakdown'],
    diagnosticsUploadPending: true, diagnosticsUploadTimer: null, phoneRequestsInFlight: 0,
    DIAGNOSTICS_UPLOAD_DELAY_MS: 5000, DIAGNOSTICS_UPLOAD_RETRY_MS: 2000, capDiagnosticsUpload,
    normalizeScreenOnDuration, ALWAYS_SCREEN_ON_MS, normalizeWorkoutDisplaySettings: () => ({}),
    clockTimer: null, vibrationTimer: null, vibrator: null,
    isDispatchingClick: false, workoutDiagnostics: diagnostics, WORKOUT_DIAGNOSTIC_CODES,
    memoryProbe: { probe() {} },
    workoutController: controller, accountSettings: null, isNotesModalOpen: false, watchOptions: readWatchOptions(), applyWatchOptions: () => false,
    exerciseImages: null, widgetInstance: {}, nativePauseReconciler: { loseFocus() {} },
    screen: EXTENSION_SCREENS.SESSION, EXTENSION_SCREENS, SESSION_STATES, MESSAGE_TYPES,
    preparationImageUrl: null, activeWidgets: [{}], liveWidgets: {},
    W: 480, H: 480, THEME: { bg: 0 }, widget: { FILL_RECT: 1, BUTTON: 2 },
    PHONE_REQUEST_TIMEOUT_MS: 1000,
    normalizeWorkoutDiagnosticsEnabled: value => value === true,
    normalizeExerciseImages: value => value === true,
    normalizeGetReadySeconds: value => value,
    send: async () => ({ payload: { workoutDiagnosticsEnabled: true } }),
    consumeControllerUiChange: () => { env.controllerUiDirty = false; },
    updateSyncWarning() {}, renderClockTarget() {}, renderClock() {}, renderScreen() {},
    deleteWidget: () => calls.push('deleteWidget'),
    createWidget: () => { calls.push('createWidget'); return {}; },
    redraw: () => calls.push('redraw'),
    setPageBrightTime: () => calls.push('display'),
    pauseDropWristScreenOff: () => calls.push('display'),
    pausePalmScreenOff: () => calls.push('display'),
    resetPageBrightTime() {}, resetDropWristScreenOff() {}, resetPalmScreenOff() {},
    refreshSportMetrics() {}, startClock() {}, retryPendingWrites() {},
    stopClock() {}, stopVibration() {}, logRecoverableError() {}, handlePollFailure() {},
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, callback); delays.set(id, delay); return id; },
    clearTimeout: id => timers.delete(id),
    console: { log() {} }, Date,
    holdExerciseImagesWhile, UI_WORK_QUIET_MS, canPlanScreen: () => false,
    stepperSaveTimer: null, heldSteppers: null, hiddenSteppers: {},
    STEPPER_SAVE_DELAY_MS: Number(/const STEPPER_SAVE_DELAY_MS = (\d+);/.exec(source)[1]),
    widgetPlan: null, widgetSpecs: new Map(), plannedBuild: false, controllerChanges: 0,
    memoryGovernor: { showsLowMemoryChip: () => false, allowsImagePreload: () => true },
  };
  vm.createContext(env);
  const functions = ['loadDisplaySettings', 'selectedScreenOnDuration', 'applyDisplayHold', 'scheduleDiagnosticsUpload', 'sendDiagnosticsUpload',
    'cancelDiagnosticsUpload', 'storeAccountSettings',
    'stopRestBezelAnimation', 'resetDisplayHold', 'scheduleRenderUI', 'renderUI', 'drawScreen', 'clearWidgets', 'addRawWidget',
    'createSpecWidget', 'addActionWidget', 'resetConnectionRetry', 'syncCompletedSets',
    'cancelStepperSave', 'flushStepperSave', 'adjustSet', 'releaseHeldSteppers'];
  if (source.includes('function cancelScheduledRender(')) functions.push('cancelScheduledRender');
  vm.runInContext(functions.map(extract).join('\n'), env);
  const lifecycle = source.slice(source.lastIndexOf('    onResume() {'), source.lastIndexOf('\n  })'));
  vm.runInContext(`globalThis.lifecycle = ({${lifecycle}});`, env);
  calls.length = 0;
  return { env, calls, timers, delays, diagnostics, values };
}

test('a settings reply after destruction cannot touch native APIs or diagnostics storage', async () => {
  const { env, calls } = fixture();
  const reply = deferred();
  env.send = () => reply.promise;
  const request = env.loadDisplaySettings();
  env.lifecycle.onDestroy();
  calls.length = 0;
  reply.resolve({ payload: { workoutDiagnosticsEnabled: true } });
  await request;
  assert.deepEqual(calls, []);
});

test('pause cancels queued drawing and rejects its stale callback after resume', async () => {
  const { env, calls, timers } = fixture();
  env.scheduleRenderUI();
  const stale = [...timers.values()][0];
  env.lifecycle.onPause();
  assert.equal(timers.size, 0);
  calls.length = 0;
  stale();
  env.renderUI();
  assert.deepEqual(calls, []);
  env.lifecycle.onResume();
  await Promise.resolve();
  calls.length = 0;
  stale();
  assert.deepEqual(calls, []);
  env.scheduleRenderUI();
  [...timers.values()].at(-1)();
  assert.equal(calls.filter(call => call === 'redraw').length, 1);
});

test('settings received during pause cannot reapply the display hold', async () => {
  const { env, calls } = fixture();
  const reply = deferred();
  env.send = () => reply.promise;
  const request = env.loadDisplaySettings();
  env.lifecycle.onPause();
  calls.length = 0;
  reply.resolve({ payload: { workoutDiagnosticsEnabled: true } });
  await request;
  assert.equal(calls.includes('display'), false);
});

test('navigation records action and render boundaries without deleting the clicked control', () => {
  const { env, calls, timers, diagnostics } = fixture();
  let props;
  env.createWidget = (_, value) => { props = value; return {}; };
  env.addActionWidget({ click_func: () => env.renderUI() });
  props.click_func();
  assert.equal(calls.includes('deleteWidget'), false);
  [...timers.values()][0]();
  assert.deepEqual(diagnostics.read().events.map(event => event.code),
    ['ACTION_TAP', 'ACTION_DONE', 'RENDER_START', 'CLEAR_START', 'CLEAR_END', 'SCREEN_START', 'SCREEN_END', 'REDRAW_START', 'REDRAW_END', 'RENDER_END']);
});

test('Workout action metadata is semantic, persisted, and removed before native widget creation', () => {
  const { env, diagnostics } = fixture();
  let nativeProps;
  env.createWidget = (_type, props) => { nativeProps = props; return {}; };
  env.addActionWidget({ diagnosticAction: 'START_SET', click_func() {} });
  assert.equal(Object.hasOwn(nativeProps, 'diagnosticAction'), false);
  nativeProps.click_func();
  assert.equal(diagnostics.read().details.lastAction.context.action, 'START_SET');
});

test('destroy abandons controller work without saving or clearing the local journal', () => {
  const { env, calls, diagnostics } = fixture();
  env.scheduleRenderUI();
  env.lifecycle.onDestroy();
  // The only write is the diagnostics EXIT marker, which tells a normal close from a kill.
  assert.deepEqual(calls, ['storage', 'dispose']);
  assert.equal(diagnostics.read().events.at(-1).code, 'EXIT');
});

test('late set sync success and failure cannot write diagnostics after destruction', async () => {
  for (const success of [true, false]) {
    const { env, calls } = fixture();
    const reply = deferred();
    env.workoutController.syncSets = () => reply.promise;
    const request = env.syncCompletedSets();
    env.lifecycle.onDestroy();
    calls.length = 0;
    if (success) reply.resolve(true);
    else reply.reject(new Error('Phone unreachable'));
    await request;
    assert.deepEqual(calls, []);
  }
});

test('an already queued vibration timeout cannot call the sensor after pause or destroy', () => {
  for (const mode of ['Rest', 'Light']) {
    for (const lifecycle of ['onPause', 'onDestroy']) {
      const { env, calls, timers } = fixture();
      env.Vibrator = class {
        start() { calls.push('vibrator.start'); }
        stop() { calls.push('vibrator.stop'); }
      };
      env.setRestVibrationMode = () => {};
      env.setLightVibrationMode = () => {};
      vm.runInContext([extract('stopVibration'), extract(`trigger${mode}Vibration`)].join('\n'), env);
      env[`trigger${mode}Vibration`]();
      const stale = [...timers.values()][0];
      env.lifecycle[lifecycle]();
      calls.length = 0;
      stale();
      assert.deepEqual(calls, []);
    }
  }
});

test('late phone success or error cannot escape the destroyed settings page', async () => {
  for (const success of [true, false]) {
    const { env, calls } = fixture();
    const reply = deferred();
    env.widgetInstance = { request: () => reply.promise };
    env.createMessage = value => value;
    env.withCompactAccept = withCompactAccept;
    env.withRequestTimeout = value => value;
    vm.runInContext([extract('send'), extract('failRequest')].join('\n'), env);
    const request = env.loadDisplaySettings().catch(env.failRequest);
    env.lifecycle.onDestroy();
    calls.length = 0;
    if (success) reply.resolve({ payload: { workoutDiagnosticsEnabled: true } });
    else reply.reject(new Error('Phone disconnected'));
    await request;
    await assert.rejects(env.send(MESSAGE_TYPES.GET_SETTINGS), /closed/);
    assert.deepEqual(calls, []);
  }
});

test('a late phone reply or timeout after destruction does not write diagnostics storage', async () => {
  for (const outcome of ['reply', 'error', 'timeout']) {
    const { env, calls } = fixture();
    const reply = deferred();
    let fireTimeout = null;
    env.widgetInstance = { request: () => reply.promise };
    env.createMessage = value => value;
    env.withCompactAccept = withCompactAccept;
    env.phoneFailureReason = phoneFailureReason;
    env.withRequestTimeout = (request, options) => withRequestTimeout(request, {
      ...options,
      setTimer: (callback) => { fireTimeout = callback; return 1; },
      clearTimer() {},
    });
    vm.runInContext(extract('send'), env);
    const request = env.send(MESSAGE_TYPES.GET_WORKOUT_NEXT).catch(() => {});
    env.lifecycle.onDestroy();
    calls.length = 0;
    if (outcome === 'reply') reply.resolve({ type: MESSAGE_TYPES.WORKOUT_NEXT_DATA, payload: {} });
    else if (outcome === 'error') reply.reject(new Error('Phone disconnected'));
    else fireTimeout();
    await request;
    assert.deepEqual(calls, [], outcome);
  }
});

test('a duration sample from the previous focus cannot pause the resumed session', async () => {
  const { env, calls } = fixture();
  let sample;
  env.SPORT_METRICS_INTERVAL_MS = 3000;
  env.lastSportMetricsSampleAt = 0;
  env.getSportData = (_, callback) => { sample = callback; };
  env.parseSportDataResult = () => { calls.push('parse'); return { ok: true, value: 1 }; };
  env.parseDurationToSeconds = value => value;
  env.nativePauseReconciler.sample = () => [];
  env.applyNativePauseActions = () => calls.push('native pause');
  vm.runInContext(extract('refreshSportMetrics'), env);
  env.refreshSportMetrics();
  const stale = sample;
  env.lifecycle.onPause();
  env.lifecycle.onResume();
  await Promise.resolve();
  calls.length = 0;
  stale({});
  assert.deepEqual(calls, []);
});

test('late finish and discard results cannot draw, record or clear after destruction', async () => {
  for (const [action, method] of [
    ['submitWorkout', 'finishWorkoutRemote'], ['handleDiscardWorkout', 'discardWorkoutRemote'],
  ]) {
    for (const success of [true, false]) {
      const { env, calls } = fixture();
      const reply = deferred();
      env.finishState = null;
      env.workoutController[method] = () => reply.promise;
      env.returnAfterDiscard = () => calls.push('clear');
      vm.runInContext([extract(action), extract('beginRequest'), extract('failRequest')].join('\n'), env);
      env[action]();
      env.lifecycle.onDestroy();
      calls.length = 0;
      if (success) reply.resolve({ success: true });
      else reply.reject(new Error('Phone disconnected'));
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(calls, []);
    }
  }
});

test('pause stops native rest breathing before deletion; destroy does not call widgets', () => {
  const { env, calls } = fixture();
  env.restPulseAnimHandles = [{ id: 0, widget: { setProperty: (key) => calls.push(`pulse:${key}`) } }];
  env.lifecycle.onPause();
  assert.deepEqual(calls.filter(call => call.startsWith('pulse:')), ['pulse:1', 'pulse:2']);
  assert.equal(env.restPulseAnimHandles.length, 0);
  env.restPulseAnimHandles = [{ id: 1, widget: { setProperty: () => calls.push('unexpected-native') } }];
  calls.length = 0;
  env.lifecycle.onDestroy();
  assert.ok(!calls.includes('unexpected-native'));
  assert.equal(env.restPulseAnimHandles.length, 0);
});

test('build, pause and resume ask the phone for settings once, and the reply is applied', async () => {
  const { env } = fixture();
  const types = [];
  const reply = deferred();
  env.normalizeWorkoutDisplaySettings = () => ({});
  env.send = (type) => { types.push(type); return reply.promise; };
  const launch = env.loadDisplaySettings();
  env.lifecycle.onPause();
  env.lifecycle.onResume();
  assert.deepEqual(types, [MESSAGE_TYPES.GET_SETTINGS]);
  reply.resolve({ payload: { screenOnDuration: 60, workoutDiagnosticsEnabled: false } });
  await launch;
  assert.equal(env.accountSettings.screenOnDuration, 60);
});

test('the settings request carries no diagnostics report', async () => {
  const { env, diagnostics } = fixture();
  diagnostics.record(WORKOUT_DIAGNOSTIC_CODES.BOOT);
  env.normalizeWorkoutDisplaySettings = () => ({});
  const sent = [];
  env.send = async (type, payload) => { sent.push({ type, payload }); return { payload: {} }; };
  await env.loadDisplaySettings();
  assert.deepEqual(sent.map(({ type }) => type), [MESSAGE_TYPES.GET_SETTINGS]);
  assert.equal(sent[0].payload?.diagnostics, undefined);
});

function journalWatchDiagnostics(steps) {
  const journal = [];
  const storage = {
    getItem: () => null,
    setItem() {},
    removeItem() {},
    appendLines: more => journal.push(...more),
    readLines: () => journal.slice(),
    clearLines: () => { journal.length = 0; },
  };
  const diagnostics = createWatchDiagnostics(storage, () => 1_000_000, () => null, { build: () => ({ appVersion: '0.5.16', appCode: 52 }) });
  diagnostics.setEnabled(true);
  for (let index = 0; index < steps; index += 1) diagnostics.record(WORKOUT_DIAGNOSTIC_CODES.ACTION_TAP, { action: 'COMPLETE_SET' });
  return diagnostics;
}

const flushMicrotasks = () => new Promise(resolve => setTimeout(resolve, 0));

test('the diagnostics report uploads once, a few seconds after launch, within 4 KB', async () => {
  const { env, timers, delays } = fixture();
  env.workoutDiagnostics = journalWatchDiagnostics(300);
  const sent = [];
  env.send = async (type, payload) => { sent.push({ type, payload }); return { type: MESSAGE_TYPES.DIAGNOSTICS_STORED, payload: {} }; };

  env.scheduleDiagnosticsUpload();
  const timerId = [...timers.keys()].at(-1);
  assert.ok(delays.get(timerId) >= 2000 && delays.get(timerId) <= 10000, `a few seconds after launch, not ${delays.get(timerId)} ms`);
  assert.equal(sent.length, 0, 'nothing is sent during the launch');
  timers.get(timerId)();
  await flushMicrotasks();

  assert.deepEqual(sent.map(({ type }) => type), [MESSAGE_TYPES.UPLOAD_DIAGNOSTICS]);
  assert.ok(JSON.stringify(sent[0].payload).length <= 4096, `upload is ${JSON.stringify(sent[0].payload).length} bytes`);
  env.scheduleDiagnosticsUpload();
  assert.equal(delays.size, 1, 'a later resume does not schedule the report again');
});

test('the diagnostics upload waits while a phone request is in flight', async () => {
  const { env, timers } = fixture();
  env.workoutDiagnostics = journalWatchDiagnostics(3);
  const sent = [];
  env.send = async (type) => { sent.push(type); return { payload: {} }; };
  env.phoneRequestsInFlight = 1;
  env.scheduleDiagnosticsUpload();
  timers.get([...timers.keys()].at(-1))();
  assert.deepEqual(sent, [], 'busy phone: the report waits');
  env.phoneRequestsInFlight = 0;
  timers.get([...timers.keys()].at(-1))();
  await flushMicrotasks();
  assert.deepEqual(sent, [MESSAGE_TYPES.UPLOAD_DIAGNOSTICS]);
});

test('with diagnostics off the upload carries the health summary only, never the steps', async () => {
  const { env, timers } = fixture();
  env.workoutDiagnostics = journalWatchDiagnostics(3);
  env.workoutDiagnostics.setEnabled(false);
  const sent = [];
  env.send = async (type, payload) => { sent.push({ type, payload }); return { payload: {} }; };
  env.scheduleDiagnosticsUpload();
  timers.get([...timers.keys()].at(-1))();
  await flushMicrotasks();
  assert.deepEqual(sent.map(({ type }) => type), [MESSAGE_TYPES.UPLOAD_DIAGNOSTICS]);
  assert.equal(sent[0].payload.diagnostics.lines, undefined);
  assert.ok(sent[0].payload.diagnostics.health);
});

test('a recoverable error is logged as one line with its code and reason', () => {
  const { env } = fixture();
  const lines = [];
  env.console = { log: (...args) => lines.push(args) };
  vm.runInContext(extract('logRecoverableError'), env);
  env.logRecoverableError('[lifto-ext] display settings unavailable', { code: 'API_FAILED', message: 'Phone not reachable' });
  env.logRecoverableError('[lifto-ext] program list unavailable', { reason: 'timeout' });
  assert.deepEqual(lines, [
    ['[lifto-ext] display settings unavailable code=API_FAILED Phone not reachable'],
    ['[lifto-ext] program list unavailable code=UNKNOWN timeout'],
  ]);
});

test('a relaunch without a phone reply applies the stored screen-on duration', () => {
  const { env } = fixture();
  const stored = new Map([['liftosaur.extension.settings.v1', JSON.stringify({ screenOnDuration: 60, showPlateBreakdown: false })]]);
  env.deviceStorage = { getItem: key => stored.get(key) ?? null, setItem() {}, removeItem() {} };
  vm.runInContext([extract('storedAccountSettings')].join('\n'), env);
  env.accountSettings = env.storedAccountSettings();
  const bright = [];
  env.setPageBrightTime = ({ brightTime }) => bright.push(brightTime);
  env.applyDisplayHold();
  assert.deepEqual(bright, [60000]);
  assert.equal(env.accountSettings.showPlateBreakdown, false);
});

test('a relaunch without a phone reply applies the stored images and get-ready settings before the session is restored', () => {
  const launch = (accountSettings) => {
    const { env } = fixture();
    const calls = [];
    Object.assign(env, {
      accountSettings, isSyncDetailsOpen: false, isEditLastSetOpen: false, lastSetDraft: null, lastSetEditError: null,
      createWatchExerciseImages: () => ({ setEnabled: (value) => calls.push(['images', value]) }),
      createWorkoutController: () => ({
        configureTimedSets: (options) => calls.push(['getReady', options.getReadySeconds]),
        restore: () => { calls.push(['restore']); return { success: false }; },
      }),
      holdExerciseImagesDuringSaves: (store) => store, holdExerciseImagesDuring() {}, sessionStore: {},
      handleExerciseImageChange() {}, markControllerUiDirty() {}, createGovernedRefreshPolicy() {}, planAdapter: {},
      normalizeGetReadySeconds: (value) => value ?? 5, initialLoadPending: false, restoredDisplaySettingsPending: false,
    });
    const onInit = source.slice(source.indexOf('    onInit() {'), source.indexOf('\n    build() {'));
    const applyStored = source.includes('function applyStoredAccountSettings(') ? extract('applyStoredAccountSettings') : '';
    vm.runInContext(`${applyStored}\n({${onInit}}).onInit();`, env);
    return calls;
  };
  assert.deepEqual(launch({ exerciseImages: true, getReadySeconds: 10 }), [['images', true], ['getReady', 10], ['restore']]);
  // Turning the image client off deletes its cached files: no stored setting must never do that.
  assert.deepEqual(launch({}), [['getReady', 5], ['restore']]);
});

test('the display hold logs its return codes when one is not zero', () => {
  const { env } = fixture();
  const logs = [];
  env.console = { log: (...args) => logs.push(args.join(' ')) };
  env.setPageBrightTime = () => 0;
  env.pauseDropWristScreenOff = () => 0;
  env.pausePalmScreenOff = () => 2;
  env.applyDisplayHold();
  assert.deepEqual(logs, ['[lifto-ext] display hold codes=0,0,2']);
  logs.length = 0;
  env.pausePalmScreenOff = () => 0;
  env.applyDisplayHold();
  assert.deepEqual(logs, []);
});

test('the real stepper save: a redraw and a pause write the pending adjustment, a destroy writes nothing', () => {
  const pending = (env, timers) => { env.adjustSet('adjustWeight', 1); assert.equal(timers.size, 1, 'the delayed write is armed'); };
  {
    const { env, calls, timers } = fixture();
    pending(env, timers);
    calls.length = 0;
    env.renderUI();
    assert.deepEqual(calls.filter((call) => call === 'persist'), ['persist'], 'a redraw flushes it');
    assert.equal(timers.size, 0);
  }
  {
    const { env, calls, timers } = fixture();
    pending(env, timers);
    calls.length = 0;
    env.lifecycle.onPause();
    assert.deepEqual(calls.filter((call) => call === 'persist'), ['persist'], 'a pause writes it, once');
    assert.equal(timers.size, 0, 'and no timer is left to write again');
  }
  {
    const { env, calls, timers } = fixture();
    pending(env, timers);
    calls.length = 0;
    env.lifecycle.onDestroy();
    assert.equal(calls.includes('persist'), false, 'a bare destroy writes nothing');
    assert.equal(timers.size, 0, 'and cancels the timer');
  }
});
