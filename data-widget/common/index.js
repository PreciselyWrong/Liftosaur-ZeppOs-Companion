import { recordingLabel, recordingDetails } from '../../shared/recording-status.js';
import { syncConflictMessage } from '../../shared/sync-conflict-text.js';
import { timedSetPresentation, timedSetIdentity } from '../../shared/timed-set-ui.js';
import { ACTIVE_SET_ACTION_LAYOUT, ACTIVE_SET_IMAGE_TILE, activeSetHeaderLayout, PREPARED_TOP_BAR_LAYOUT, WORKOUT_PROGRESS_LAYOUT, TIMED_SET_LAYOUT, WORKOUT_TIMER_MODAL_LAYOUT, SET_CORRECTION_LAYOUT, stepperRowLayout, fitStepperValueSize } from '../../shared/watch-layout.js';
import { normalizeGetReadySeconds } from '../../shared/timed-settings.js';
import { exerciseInfoPages } from '../../shared/exercise-info-pages.js';
import { INFO_NAV, INFO_TEXT_LAYOUT, WORKOUT_INFO_PANEL } from '../../shared/exercise-info-layout.js';
import { normalizeExerciseImages } from '../../shared/exercise-images.js';
import { ALWAYS_SCREEN_ON_MS, normalizeScreenOnDuration } from '../../shared/screen-on.js';
import { normalizeWorkoutDisplaySettings, workoutProgress, weightStepperDisplay } from '../../shared/workout-display-settings.js';
import { capDiagnosticsUpload } from '../../shared/diagnostics-upload.js';
import { createWatchExerciseImages } from '../../shared/watch-exercise-images.js';
import { exerciseImagePreloadFor, holdExerciseImagesDuring, holdExerciseImagesDuringSaves, holdExerciseImagesWhile, PRELOAD_TAP_QUIET_MS, UI_WORK_QUIET_MS } from '../../shared/exercise-image-client.js';
import { exerciseDisplayImageUrl } from '../../shared/exercise-notes.js';
import {
  createRestHaloLayers,
  getRestRingStartAngle,
  darkenColor,
  isPurpleRestRing,
  stopRestPulseAnimation,
} from '../../shared/rest-visual.js';
import { createMemoryGovernor, MEMORY_LEVELS } from '../../shared/memory-governor.js';
import { createWorkoutRefreshPolicy, PASSIVE_REFRESH_INTERVAL_MS } from '../../shared/workout-refresh-policy.js';
import { createWidget, deleteWidget, redraw, widget, align, text_style, prop, sport_data, edit_widget_group_type, anim_status } from '@zos/ui';
import { px } from '@zos/utils';
import { getDeviceInfo, SCREEN_SHAPE_ROUND } from '@zos/device';
import {
  Time,
  TIME_HOUR_FORMAT_12,
  Vibrator,
  VIBRATOR_SCENE_STRONG_REMINDER,
  VIBRATOR_SCENE_SHORT_LIGHT,
} from '@zos/sensor';
import { LocalStorage } from '@zos/storage';
import * as appApi from '@zos/app';
import { getSystemInfo } from '@zos/settings';
import { getSportData } from '@zos/app-access';
import {
  setPageBrightTime,
  resetPageBrightTime,
  pauseDropWristScreenOff,
  resetDropWristScreenOff,
  pausePalmScreenOff,
  resetPalmScreenOff,
} from '@zos/display';
import { BasePage } from '@zeppos/zml/base-page';

import { createScreenLayout, pairWidgetSpecs } from '../../shared/screen-layout.js';
import { createMessage, MESSAGE_TYPES } from '../../shared/protocol.js';
import { SESSION_STATES } from '../../shared/workout-session.js';
import { createWorkoutController, defaultDirectSync } from '../../shared/workout-controller.js';
import { createSessionStore, createWatchFileAdapter } from '../../shared/session-storage.js';
import { createFileDiagnosticsStorage, createWatchDiagnostics as createWorkoutDiagnostics, readWorkoutMemory, readWorkoutRuntimeInfo, normalizeWorkoutDiagnosticsEnabled, phoneFailureReason, WORKOUT_DIAGNOSTIC_CODES, WORKOUT_DIAGNOSTICS_KEY } from '../../shared/watch-diagnostics.js';
import { createMemoryProbe } from '../../shared/memory-probe.js';
import * as watchFiles from '@zos/fs';
import {
  createCompactPlanAdapter,
  withCompactAccept,
  PHONE_UPDATE_REQUIRED_CODE,
  PHONE_UPDATE_REQUIRED_MESSAGE,
} from '../../shared/compact-plan.js';
import { formatLoadoutLabel } from '../../shared/weight-rounding.js';
import { plateLabelFromGrid } from '../../shared/plate-grid.js';
import {
  PHONE_CONNECTING_MESSAGE,
  PHONE_CONNECTION_TITLE,
  PHONE_REQUEST_TIMEOUT_MS,
  isTemporaryPhoneError,
  nextPhoneRetryDelay,
  phoneConnectionMessage,
} from '../../shared/connection-state.js';
import { withRequestTimeout } from '../../shared/request-timeout.js';
import {
  TYPOGRAPHY,
  LIST_PAGE_SIZE,
  OVERVIEW_PAGE_SIZE,
  EXTENSION_CLOCK_LAYOUT,
  extensionActiveSetLayout,
  readyExercisePage,
  formatWorkoutPosition,
  formatMarqueeText,
} from '../../shared/watch-layout.js';
import {
  parseSportDataResult,
  parseDurationToSeconds,
  createNativePauseReconciler,
} from '../../shared/workout-extension-metrics.js';
import { createRestAlertTracker } from '../../shared/rest-alert.js';
import { readWatchOptions, watchOptionsReply } from '../../shared/watch-options.js';
import {
  EXTENSION_SCREENS,
  EXTENSION_TOP_BAR_LAYOUT,
  MENU_LABEL,
  checkRequiredPhoneInput,
  formatSeconds,
  formatEditableSetValue,
  formatWeightValue,
  formatActiveSetProgress,
  formatOverviewExerciseLines,
  supersetColor,
  truncate,
} from '../../shared/workout-extension-nav.js';
import {
  suggestedProgramIndex,
  suggestedWeekIndex,
  suggestedDayIndex,
  suggestedStart,
  withoutIndex,
  programForSavedPlan,
  launchPlanFor,
} from '../../shared/selection.js';

const THEME = {
  primary: 0x8356f6,
  primaryLight: 0xa48bfa,
  primaryPale: 0xccc1f9,
  primaryDark: 0x393248,
  primaryDeep: 0x2c1065,
  success: 0x2bdc9b,
  error: 0xff8066,
  yellow: 0xffd820,
  orange: 0xffb544,

  bg: 0x000000,
  card: 0x332d42,
  cardActive: 0x453d58,

  textPrimary: 0xffffff,
  textSecondary: 0xa4b0bc,
  textMuted: 0x4f5c6b,
};

const PENDING_SYNC_RETRY_MS = 15000;

const deviceInfo = getDeviceInfo();
const LAYOUT = createScreenLayout({
  width: deviceInfo?.width,
  height: deviceInfo?.height,
  isRound:
    typeof SCREEN_SHAPE_ROUND === 'number' && typeof deviceInfo?.screenShape === 'number'
      ? deviceInfo.screenShape === SCREEN_SHAPE_ROUND
      : undefined,
});

const W = LAYOUT.width;
const H = LAYOUT.height;

function font(role) {
  return px(TYPOGRAPHY[role] || 24);
}

const STORAGE_KEY = 'liftosaur.extension.session.v2';

let deviceStorage = null;
try {
  deviceStorage = new LocalStorage();
} catch (err) {
  console.log('[lifto-ext] storage fallback to memory');
}

// Up to 0.5.15 the whole session was this LocalStorage value; it is read once and then removed.
const legacySession = deviceStorage
  ? {
      read: () => deviceStorage.getItem(STORAGE_KEY, null),
      remove: () => deviceStorage.removeItem(STORAGE_KEY),
    }
  : null;
const sessionStore = createSessionStore(
  // The always-on health summary keeps the duration of each session write.
  createWatchFileAdapter(watchFiles, { onWrite: (ms, bytes) => workoutDiagnostics.notePersist(ms, bytes) }),
  {
    legacy: legacySession,
    prefix: 'lifto-ext-session',
    isMemoryLow: () => !memoryGovernor.allowsWholePlanRewrite(),
    onFail: (kind) => workoutDiagnostics.noteSaveFailure(kind),
  }
);
const diagnosticsStorage = createFileDiagnosticsStorage(watchFiles);
const appendDiagnosticsLines = diagnosticsStorage.appendLines;
diagnosticsStorage.appendLines = (lines) => {
  if (!memoryGovernor.allowsDiagnosticsLineWrites()) return;
  return appendDiagnosticsLines(lines);
};
try {
  // Reports used to share LocalStorage with the session; dropping that copy keeps each set save small.
  if (deviceStorage && deviceStorage.getItem(WORKOUT_DIAGNOSTICS_KEY) != null) deviceStorage.removeItem(WORKOUT_DIAGNOSTICS_KEY);
} catch {}
const workoutDiagnostics = createWorkoutDiagnostics(diagnosticsStorage, undefined, () => readWorkoutMemory(appApi.getPackageInfo, appApi.getPerformance), {
  flushDelayMs: 250,
  // onPause marks a clean exit, so the next launch can tell a silent kill from a normal close.
  persistHealth: true,
  journalLength: () => workoutController?.getJournalLength(),
  runtime: () => readWorkoutRuntimeInfo('workout', appApi.getPackageInfo, deviceInfo, getSystemInfo),
  build: () => readWorkoutRuntimeInfo('workout', appApi.getPackageInfo),
  context: () => {
    let state;
    try { state = workoutController?.state(); } catch {}
    if (!['NO_PLAN', 'IDLE', 'READY', 'ACTIVE_SET', 'REST', 'PAUSED', 'FINISHED'].includes(state)) state = 'UNKNOWN';
    return {
      screen, state, widgets: activeWidgets.length,
      modal: Boolean(isNotesModalOpen || isSyncDetailsOpen || isWorkoutTimerControlsOpen || isEditLastSetOpen),
      overview: Boolean(isOverviewOpen),
      imagesEnabled: normalizeExerciseImages(accountSettings?.exerciseImages),
    };
  },
});
const memoryProbe = createMemoryProbe({
  getPackageInfo: appApi.getPackageInfo,
  getPerformance: appApi.getPerformance,
  isEnabled: () => workoutDiagnostics.isEnabled(),
});
const originalSessionSave = sessionStore.save;
sessionStore.save = (snapshot) => {
  const ok = originalSessionSave(snapshot);
  if (!ok) memoryProbe.probe('save-failed');
  return ok;
};

let timeSensor = null;
try {
  timeSensor = new Time();
} catch (err) {
  console.log('[lifto-ext] time sensor unavailable');
}

const memoryGovernor = createMemoryGovernor({
  readMemory: () => workoutDiagnostics.noteMemory(readWorkoutMemory(appApi.getPackageInfo, appApi.getPerformance)),
  onLevelChange: (next, previous, reading) => {
    const free = reading && Number.isFinite(reading.systemTotal) && Number.isFinite(reading.systemUsed)
      ? reading.systemTotal - reading.systemUsed
      : 'unknown';
    console.log(`[lifto-mem] level ${previous} -> ${next} free=${free}`);
    if (!memoryGovernor.allowsImagePreload()) exerciseImages?.pausePreload();
    if (memoryGovernor.shouldDropCachedDetails()) {
      if (screen === EXTENSION_SCREENS.SESSION) clearBrowseState();
      if (!isNotesModalOpen) {
        activeNotesTitle = '';
        activeNotesContent = '';
        activeNotesImageUrl = null;
      }
    }
    const wasBlocked = previous === MEMORY_LEVELS.RED || previous === MEMORY_LEVELS.CRITICAL;
    const nowAllowed = next === MEMORY_LEVELS.GREEN || next === MEMORY_LEVELS.AMBER;
    if (wasBlocked && nowAllowed) exerciseImages?.clearLowMemoryFailures?.();
    if (wasBlocked !== !nowAllowed || next === MEMORY_LEVELS.CRITICAL || previous === MEMORY_LEVELS.CRITICAL) {
      scheduleRenderUI();
    }
  },
});
const RARE_SYNC_FACTOR = 5;
let lifterRequestedSync = false;

function createGovernedRefreshPolicy() {
  const base = createWorkoutRefreshPolicy();
  let lastAllowedAt = null;
  let requested = false;
  return {
    request() {
      // Only the Sync button asks the phone when the lifter chose to be the one who asks.
      if (watchOptions.syncMode === 'manual' && !lifterRequestedSync) return;
      requested = true;
      base.request();
    },
    beginPoll(opts) {
      if (!memoryGovernor.allowsPolling()) return false;
      const mult = memoryGovernor.pollIntervalMultiplier() * (watchOptions.syncMode === 'rare' ? RARE_SYNC_FACTOR : 1);
      const now = Date.now();
      if (!requested && mult > 1 && lastAllowedAt !== null && now - lastAllowedAt < PASSIVE_REFRESH_INTERVAL_MS * mult) {
        return false;
      }
      if (!base.beginPoll(watchOptions.syncMode === 'manual' ? { ...opts, allowPassive: false } : opts)) return false;
      lastAllowedAt = now;
      requested = false;
      return true;
    },
    markSuccess() { base.markSuccess(); },
    markFailure() { base.markFailure(); },
    markAuthoritativeResponse() {
      lastAllowedAt = Date.now();
      requested = false;
      base.markAuthoritativeResponse();
    },
  };
}

let vibrator = null;
let vibrationTimer = null;

function stopVibration() {
  if (vibrationTimer) {
    clearTimeout(vibrationTimer);
    vibrationTimer = null;
  }
  try {
    if (vibrator && !isTearingDown) {
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.VIBRATION_START);
      workoutDiagnostics.trace('VIBRATION', () => vibrator.stop());
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.VIBRATION_END);
    } else if (vibrator) {
      vibrator.stop();
    }
  } catch (err) {
    console.log('[lifto-ext] vibrator error');
  }
}

function setRestVibrationMode() {
  try {
    vibrator.setMode(VIBRATOR_SCENE_STRONG_REMINDER);
    return;
  } catch (e) {
    // Firmware versions disagree with the SDK typings on the accepted signature.
  }
  try {
    vibrator.setMode({ mode: VIBRATOR_SCENE_STRONG_REMINDER });
  } catch (err) {
    console.log('[lifto-ext] vibrator mode error:', err?.message || String(err));
  }
}

function setLightVibrationMode() {
  try {
    vibrator.setMode(VIBRATOR_SCENE_SHORT_LIGHT);
    return;
  } catch (e) {
    // Firmware versions disagree with the SDK typings on the accepted signature.
  }
  try {
    vibrator.setMode({ mode: VIBRATOR_SCENE_SHORT_LIGHT });
  } catch (err) {
    console.log('[lifto-ext] vibrator light mode error:', err?.message || String(err));
  }
}

function triggerRestVibration() {
  if (isTearingDown || isPaused || !hasBuilt || watchOptions.restVibration === 'false') return;
  const generation = lifecycleGeneration;
  try {
    stopVibration();
    if (!vibrator) {
      vibrator = new Vibrator();
    }
    setRestVibrationMode();
    workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.VIBRATION_START);
    workoutDiagnostics.trace('VIBRATION', () => vibrator.start());
    workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.VIBRATION_END);
    vibrationTimer = setTimeout(() => {
      if (isTearingDown || isPaused || generation !== lifecycleGeneration) return;
      vibrationTimer = null;
      stopVibration();
    }, 1400);
  } catch (err) {
    console.log('[lifto-ext] vibrator error:', err?.message || String(err));
  }
}

function triggerLightVibration() {
  if (isTearingDown || isPaused || !hasBuilt) return;
  const generation = lifecycleGeneration;
  try {
    stopVibration();
    if (!vibrator) {
      vibrator = new Vibrator();
    }
    setLightVibrationMode();
    workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.VIBRATION_START);
    workoutDiagnostics.trace('VIBRATION', () => vibrator.start());
    workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.VIBRATION_END);
    vibrationTimer = setTimeout(() => {
      if (isTearingDown || isPaused || generation !== lifecycleGeneration) return;
      vibrationTimer = null;
      stopVibration();
    }, 300);
  } catch (err) {
    console.log('[lifto-ext] vibrator light error:', err?.message || String(err));
  }
}

let widgetInstance = null;
let workoutController = null;

// The phone-tunable options, every default equal to the behavior before they existed. The last ones
// received are kept in LocalStorage (compact, defaults omitted) and read before the first frame, so a
// launch without a reply, or before it, behaves the way the lifter configured.
const WATCH_OPTIONS_KEY = 'liftosaur.extension.options.v1';
const restWarningSeconds = (options) => (options.restWarning === 'off' ? 0 : Number(options.restWarning));
const hiddenSteppersOf = (options) => ({
  weight: options.showWeightStepper === 'false',
  reps: options.showRepsStepper === 'false',
  rpe: options.showRpeStepper === 'false',
});

let storedOptionsText = null;
let watchOptions = readWatchOptions();
try {
  storedOptionsText = deviceStorage ? deviceStorage.getItem(WATCH_OPTIONS_KEY, null) : null;
  watchOptions = readWatchOptions({ opts: storedOptionsText ? JSON.parse(storedOptionsText) : null });
} catch {
  watchOptions = readWatchOptions();
}
memoryGovernor.setMode(watchOptions.memoryMode);
let restAlertTracker = createRestAlertTracker({ warningSeconds: restWarningSeconds(watchOptions) });

// The steppers the active-set screen leaves out. A reply that changes them while a set is on screen
// waits for the first full redraw of another state (or screen), so a press aimed at a stepper never
// lands on a row that moved under the finger.
let hiddenSteppers = hiddenSteppersOf(watchOptions);
let heldSteppers = null;

function releaseHeldSteppers() {
  if (!heldSteppers) return;
  if (screen === EXTENSION_SCREENS.SESSION && workoutController?.state() === heldSteppers.state) return;
  hiddenSteppers = heldSteppers.hidden;
  heldSteppers = null;
}

// Written only when the compact form differs from what is stored: never on a tap.
function storeWatchOptions(options) {
  const compact = watchOptionsReply(options).opts;
  const text = compact ? JSON.stringify(compact) : null;
  if (!deviceStorage || text === storedOptionsText) return;
  try {
    if (text === null) deviceStorage.removeItem(WATCH_OPTIONS_KEY);
    else deviceStorage.setItem(WATCH_OPTIONS_KEY, text);
    storedOptionsText = text;
  } catch {
    console.log('[lifto-ext] watch options not stored');
  }
}

// Returns whether any option differs from the one in force.
function applyWatchOptions(settings) {
  const next = readWatchOptions(settings);
  const changed = JSON.stringify(next) !== JSON.stringify(watchOptions);
  watchOptions = next;
  memoryGovernor.setMode(next.memoryMode);
  restAlertTracker.setWarningSeconds(restWarningSeconds(next));
  storeWatchOptions(next);
  const hidden = hiddenSteppersOf(next);
  if (JSON.stringify(hidden) === JSON.stringify(hiddenSteppers)) heldSteppers = null;
  else if (screen === EXTENSION_SCREENS.SESSION && [SESSION_STATES.ACTIVE_SET, SESSION_STATES.REST].includes(workoutController?.state())) {
    heldSteppers = { hidden, state: workoutController.state() };
  } else {
    hiddenSteppers = hidden;
    heldSteppers = null;
  }
  return changed;
}
let hasBuilt = false;
let isTearingDown = false;
let isPaused = false;
let lifecycleGeneration = 0;
let initialLoadPending = false;
let restoredDisplaySettingsPending = false;
let terminalActionPending = null;
let connectionRetryTimer = null;
let connectionRetryAttempt = 0;

let screen = EXTENSION_SCREENS.LOADING;
let isBusy = false;
let statusMessage = '';
let errorMessage = '';

let programs = [];
let selectedProgram = null;
let outline = null;
let selectedWeek = null;
let defaultWorkoutPlan = null;
let defaultWorkoutFetchedAt = null;
let dayPlan = null;

function clearBrowseState() {
  programs = [];
  selectedProgram = null;
  outline = null;
  selectedWeek = null;
  defaultWorkoutPlan = null;
  defaultWorkoutFetchedAt = null;
}
// The display keys of the last settings reply, read before the first frame: a relaunch that gets no
// reply from the phone keeps the screen-on duration and the other display settings the lifter set.
const ACCOUNT_SETTINGS_KEY = 'liftosaur.extension.settings.v1';
const STORED_ACCOUNT_SETTING_KEYS = ['screenOnDuration', 'getReadySeconds', 'exerciseImages', 'showWorkoutProgress', 'showPlateBreakdown'];
let storedAccountSettingsText = null;

function storedAccountSettings() {
  try {
    storedAccountSettingsText = deviceStorage ? deviceStorage.getItem(ACCOUNT_SETTINGS_KEY, null) : null;
    return storedAccountSettingsText ? JSON.parse(storedAccountSettingsText) : {};
  } catch {
    return {};
  }
}

function storeAccountSettings(settings) {
  const picked = {};
  for (const key of STORED_ACCOUNT_SETTING_KEYS) {
    if (settings[key] !== undefined) picked[key] = settings[key];
  }
  const text = JSON.stringify(picked);
  if (!deviceStorage || text === storedAccountSettingsText) return;
  try {
    deviceStorage.setItem(ACCOUNT_SETTINGS_KEY, text);
    storedAccountSettingsText = text;
  } catch {
    console.log('[lifto-ext] account settings not stored');
  }
}

let accountSettings = storedAccountSettings();

// Before the first settings reply. The image client starts off, and turning it off deletes its cached
// files, so only a stored "on" is applied.
function applyStoredAccountSettings() {
  if (normalizeExerciseImages(accountSettings.exerciseImages)) exerciseImages.setEnabled(true);
  workoutController.configureTimedSets({ getReadySeconds: normalizeGetReadySeconds(accountSettings.getReadySeconds) });
}

let displaySettingsLoad = null;
let phoneRequestsInFlight = 0;
// One diagnostics upload per launch, a few quiet seconds after it, never beside another phone request.
const DIAGNOSTICS_UPLOAD_DELAY_MS = 5000;
const DIAGNOSTICS_UPLOAD_RETRY_MS = 2000;
let diagnosticsUploadPending = true;
let diagnosticsUploadTimer = null;

let listPage = 0;
let readyPage = 0;
let overviewPage = 0;
let notesPage = 0;
let notesModalHasImage = false;
let activeNotesImageUrl = null;
let notesImageWidget = null;
let exerciseImages = null;
let preparationImageUrl = null;

let isOverviewOpen = false;
let isNotesModalOpen = false;
let activeNotesTitle = '';
let activeNotesContent = '';
let isWorkoutTimerControlsOpen = false;
let isSyncDetailsOpen = false;
let isEditLastSetOpen = false;
let lastSetDraft = null;
let lastSetEditError = null;
let phoneRequiredReason = null;
let discardConfirmationRequested = false;

let finishState = null;
let syncWarning = null;
let controllerUiDirty = false;

let lastPendingSyncRetryAt = 0;
const nativePauseReconciler = createNativePauseReconciler();

let clockTimer = null;
// Rest countdowns and alerts need a tighter cadence; network requests and
// sport-metric sampling remain independently throttled.
const TICK_FAST_MS = 250;
const TICK_SLOW_MS = 1000;
let clockInterval = null;
let lastRenderedState = null;
let lastRenderedSecond = null;
let lastRenderedClock = null;
let lastClockCheckSec = null;
let lastPollTickAt = 0;
let lastHaloRestSecond = null;
let cachedClockHour = null;
let cachedClockMinute = null;
let cachedClockLabel = '';

const ACTION_MARKER = () => {};
const PREPARED_FIELDS = [
  ['exercise', 'exerciseTitle'],
  ['weight', 'weight-value'],
  ['reps', 'reps-value'],
  ['rpe', 'rpe-value'],
];

let activeWidgets = [];
let liveWidgets = {};

const planAdapter = createCompactPlanAdapter({ getUnits: () => accountSettings?.units || null });

// The phone answers with a compact plan; it is decoded once and the reply is not kept.
function planFromReply(replyPayload) {
  const snapshot = planAdapter.read(replyPayload);
  return snapshot ? planAdapter.dayPlan(snapshot) : null;
}

function send(type, payload = {}, options = {}) {
  if (isTearingDown) return Promise.reject(new Error('Workout page closed'));
  if (!widgetInstance || typeof widgetInstance.request !== 'function') {
    return Promise.reject(new Error('Phone not reachable'));
  }
  const timeoutMs = options.timeoutMs;
  workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.PHONE_REQUEST, { request: type });
  phoneRequestsInFlight += 1;
  return withRequestTimeout(widgetInstance.request(createMessage({ type, payload: withCompactAccept(type, payload) })), timeoutMs ? { timeoutMs } : {
    timeoutMs: PHONE_REQUEST_TIMEOUT_MS,
  }).then((res) => {
    if (isTearingDown) throw new Error('Workout page closed');
    workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.PHONE_REPLY, { request: type }, res);
    if (res && res.type === MESSAGE_TYPES.ERROR) {
      const err = new Error(res.payload?.message || 'Liftosaur API error');
      err.code = res.payload?.code;
      throw err;
    }
    return res;
  }).catch((err) => {
    // A reply or timeout that outlives the page must not write diagnostics storage.
    if (!isTearingDown) {
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.PHONE_FAILED, { request: type, failure: phoneFailureReason(err) });
    }
    throw err;
  }).finally(() => {
    phoneRequestsInFlight -= 1;
  });
}


function updateSyncWarning() {
  if (!workoutController) return;
  if (workoutController.isSaveFailing()) {
    syncWarning = 'Unsaved on watch';
    return;
  }
  const status = workoutController.status();
  if (status.code === 'pending') {
    syncWarning = 'Sync pending';
  } else if (status.code === 'remote-missing') {
    syncWarning = 'Phone workout missing';
  } else if (status.code === 'conflict') {
    syncWarning = syncConflictMessage(status.detail) || 'Sync conflict';
  } else if (status.code === 'error') {
    syncWarning = status.detail === PHONE_UPDATE_REQUIRED_CODE
      ? PHONE_UPDATE_REQUIRED_MESSAGE
      : 'Sync needs attention';
  } else {
    syncWarning = null;
  }
}

let isDispatchingClick = false;
let renderTimer = null;

let controllerChanges = 0;

function markControllerUiDirty() {
  if (isTearingDown) return;
  controllerUiDirty = true;
  controllerChanges += 1;
}

function scheduleRenderUI() {
  if (isTearingDown) return;
  controllerUiDirty = true;
  if (isPaused || !hasBuilt || renderTimer !== null) return;
  const generation = lifecycleGeneration;
  renderTimer = setTimeout(() => {
    if (generation !== lifecycleGeneration || isTearingDown || isPaused) return;
    renderTimer = null;
    renderUI();
  }, 0);
}

function cancelScheduledRender() {
  if (renderTimer !== null) clearTimeout(renderTimer);
  renderTimer = null;
}

// Stepper taps change memory and screen at once and are written when the lifter stops tapping: each
// write is a flash append and the lifter reported seconds per tap. The owner accepted the trade-off:
// an app or firmware crash inside this window loses an unvalidated adjustment, never a completed set,
// because completing a set (and every other session change) writes the pending adjustments with it.
// onPause, every redraw and every session change flush it. Nothing in the docs or tests says Zepp OS
// calls onPause before onDestroy for a workout extension, and onDestroy may not touch storage, so the
// window is kept short.
const STEPPER_SAVE_DELAY_MS = 300;
let stepperSaveTimer = null;

function cancelStepperSave() {
  if (stepperSaveTimer !== null) clearTimeout(stepperSaveTimer);
  stepperSaveTimer = null;
}

// persist() writes the whole session and costs nothing when nothing changed, so it is the flush.
function flushStepperSave() {
  if (stepperSaveTimer === null) return;
  cancelStepperSave();
  workoutController?.persist();
}

function adjustSet(name, delta) {
  workoutController[name](delta, { defer: true });
  // A deferred tap does not count as a change for the click handler, so it holds image work itself:
  // until the delayed write has happened, plus the quiet moment a write gets.
  exerciseImages?.defer?.(STEPPER_SAVE_DELAY_MS + UI_WORK_QUIET_MS);
  cancelStepperSave();
  stepperSaveTimer = setTimeout(flushStepperSave, STEPPER_SAVE_DELAY_MS);
}

function consumeControllerUiChange() {
  if (!controllerUiDirty || !workoutController) return false;
  controllerUiDirty = false;
  dayPlan = workoutController.plan();
  updateSyncWarning();
  return true;
}

function beginRequest(message) {
  isBusy = true;
  errorMessage = '';
  statusMessage = message;
  renderUI();
}

function failRequest(err) {
  if (isTearingDown) return;
  isBusy = false;
  statusMessage = '';
  errorMessage = err?.message || 'Request failed';
  console.log('[lifto-ext] request failed');
  renderUI();
}

function logRecoverableError(message, err) {
  if (isTearingDown) return;
  console.log(`${message} code=${String(err?.code ?? 'UNKNOWN')} ${String(err?.message || err?.reason || '')}`);
}

function handlePollFailure(err) {
  if (isTearingDown) return;
  logRecoverableError('[lifto-ext] workout refresh failed', err);
  const previousWarning = syncWarning;
  updateSyncWarning();
  if (previousWarning !== syncWarning) renderUI();
}

function applyNativePauseActions(actions) {
  if (isTearingDown || isPaused || !workoutController || !Array.isArray(actions) || actions.length === 0) return;
  for (const action of actions) {
    if (action.type === 'pause') {
      workoutController.pauseWorkout({ timestamp: action.timestamp, source: 'native' });
    } else if (action.type === 'resume') {
      workoutController.resumeWorkout({ timestamp: action.timestamp, source: 'native' });
    }
  }
  scheduleRenderUI();
}

const SPORT_METRICS_INTERVAL_MS = 3000;
let lastSportMetricsSampleAt = 0;

function refreshSportMetrics() {
  if (isTearingDown || isPaused || !hasBuilt) return;
  const generation = lifecycleGeneration;
  const requestedAt = Date.now();
  if (requestedAt - lastSportMetricsSampleAt < SPORT_METRICS_INTERVAL_MS) return;
  lastSportMetricsSampleAt = requestedAt;
  try {
    getSportData({ type: 'duration' }, (result) => {
      if (isTearingDown || isPaused || generation !== lifecycleGeneration) return;
      const parsed = parseSportDataResult(result, 'duration');
      const durationSeconds = parsed.ok ? parseDurationToSeconds(parsed.value) : null;
      const view = workoutController?.view();
      if (
        durationSeconds !== null &&
        (view?.state === SESSION_STATES.ACTIVE_SET || view?.state === SESSION_STATES.REST)
      ) {
        applyNativePauseActions(
          nativePauseReconciler.sample({
            durationSeconds,
            timestamp: requestedAt,
            isNativePaused: Boolean(view?.isNativeWorkoutPaused),
          })
        );
      } else if (view?.state !== SESSION_STATES.ACTIVE_SET && view?.state !== SESSION_STATES.REST) {
        nativePauseReconciler.reset();
      }
    });
  } catch (err) {
    // A missing duration sample cannot establish a pause or resume.
    return;
  }
}

function selectedScreenOnDuration() {
  return normalizeScreenOnDuration(accountSettings?.screenOnDuration);
}

function applyDisplayHold() {
  if (isTearingDown || isPaused || !hasBuilt) return;
  const duration = selectedScreenOnDuration();
  const durationMs = duration === 'always' ? ALWAYS_SCREEN_ON_MS : duration * 1000;
  const gestureDuration = duration === 'always' ? 0 : durationMs;
  try {
    const codes = [
      setPageBrightTime({ brightTime: durationMs }),
      pauseDropWristScreenOff({ duration: gestureDuration }),
      pausePalmScreenOff({ duration: gestureDuration }),
    ];
    if (codes.some(code => code !== 0)) console.log(`[lifto-ext] display hold codes=${codes.join(',')}`);
  } catch (err) {
    console.log('[lifto-ext] display hold unavailable');
  }
}

function resetDisplayHold() {
  try {
    resetPageBrightTime();
    resetDropWristScreenOff();
    resetPalmScreenOff();
  } catch (err) {
    console.log('[lifto-ext] display reset unavailable');
  }
}

function retryPendingWrites() {
  if (!workoutController) return;
  const requestedAt = Date.now();
  if (requestedAt - lastPendingSyncRetryAt < PENDING_SYNC_RETRY_MS) return;
  lastPendingSyncRetryAt = requestedAt;
  workoutController
    .retryPendingWrites()
    .then((changed) => {
      if (!changed) return;
      updateSyncWarning();
      renderUI();
    })
    .catch(handlePollFailure);
}

function syncCompletedSets() {
  const recordResult = (synced) => {
    if (isTearingDown) return;
    workoutDiagnostics.record(synced
      ? WORKOUT_DIAGNOSTIC_CODES.SET_SYNCED
      : WORKOUT_DIAGNOSTIC_CODES.SET_SYNC_FAILED);
    if (!synced) controllerUiDirty = true;
  };
  return workoutController.syncSets().then(recordResult, () => recordResult(false));
}

let restHaloWidgets = [];
let restPulseAnimHandles = [];
let restPulseAttempted = false;

function stopRestBezelAnimation() {
  restPulseAttempted = false;
  if (restPulseAnimHandles.length > 0) {
    stopRestPulseAnimation(restPulseAnimHandles, prop, anim_status);
    restPulseAnimHandles = [];
  }
}

function clearWidgets() {
  stopRestBezelAnimation();
  restHaloWidgets = [];
  for (const w of activeWidgets) {
    try {
      deleteWidget(w);
    } catch (err) {
      console.log('[lifto-ext] widget removal failed');
    }
  }
  activeWidgets = [];
  liveWidgets = {};
  widgetSpecs = new Map();
  plannedBuild = false;
}

// Every native widget keeps the spec it was created from, kept current by in-place updates: a redraw
// first plans the screen as specs, then updates the few values that changed or, when the widget tree
// itself changed, rebuilds from the plan. A full rebuild costs 430 to 550 ms on an Active 2.
let widgetSpecs = new Map();
let widgetPlan = null;
let plannedBuild = false;

// `extra` carries an action's handler slot or a transparent label's key.
function addRawWidget(type, props, extra = {}) {
  const spec = Object.assign(extra, { type, props });
  if (widgetPlan) {
    widgetPlan.push(spec);
    return spec;
  }
  return createSpecWidget(spec);
}

function createSpecWidget(spec, retainSpec = false) {
  const w = createWidget(spec.type, spec.props);
  // A transparent label lets taps through to the widgets under it.
  if (spec.key) w.setEnable(false);
  spec.widget = w;
  activeWidgets.push(w);
  if (retainSpec || plannedBuild) {
    // Drop dead undefined entries and swap per-button closures for one shared marker once created.
    const props = spec.props;
    if (props) {
      for (const k in props) {
        if (props[k] === undefined) delete props[k];
      }
      if (typeof props.click_func === 'function' && typeof ACTION_MARKER === 'function') {
        props.click_func = ACTION_MARKER;
      }
    }
    widgetSpecs.set(w, spec);
  }
  return w;
}

function addActionWidget(props) {
  const { diagnosticAction = 'BUTTON', click_func: handler, ...nativeProps } = props;
  // An in-place redraw keeps this native button and hands it the handler of the screen it now shows.
  const slot = { handler, action: diagnosticAction };
  return addRawWidget(widget.BUTTON, {
    ...nativeProps,
    click_func: typeof handler === 'function' ? (w) => {
      if (isTearingDown || isPaused || !hasBuilt || isDispatchingClick || !activeWidgets.includes(slot.widget)) return;
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.ACTION_TAP, { action: slot.action });
      exerciseImages?.pausePreload(PRELOAD_TAP_QUIET_MS);
      const changes = controllerChanges;
      isDispatchingClick = true;
      try {
        workoutDiagnostics.trace('ACTION', () => slot.handler(w));
      } finally {
        isDispatchingClick = false;
        // A tap that changed the workout saved the session: image work waits for the flash write.
        if (changes !== controllerChanges) exerciseImages?.defer?.(UI_WORK_QUIET_MS);
      }
      if (controllerUiDirty) {
        scheduleRenderUI();
      }
    } : undefined,
  }, slot);
}

function addWidget(type, props) {
  const fitted = LAYOUT.fit(props);
  if (type === widget.BUTTON && typeof fitted.click_func === 'function') {
    return addActionWidget(fitted);
  }
  return addRawWidget(type, fitted);
}

function addLiveLabel(key, props) {
  const fitted = LAYOUT.fit(props);
  const w = addRawWidget(widget.BUTTON, fitted);
  liveWidgets[key] = { widget: w, props: fitted };
  return w;
}

function addLiveButton(key, props) {
  const fitted = LAYOUT.fit(props);
  const w = addActionWidget(fitted);
  liveWidgets[key] = { widget: w, props: fitted };
  return w;
}

function addTransparentLabel(key, props) {
  const fitted = LAYOUT.fit(props);
  const w = addRawWidget(widget.TEXT, fitted, { key });
  liveWidgets[key] = { widget: w, props: fitted };
  return w;
}

// This runtime does not reliably repaint TEXT after setProperty: a changed label is replaced.
function replaceTransparentLabel(key, previousWidget, props) {
  const nextWidget = addRawWidget(widget.TEXT, props, { key });
  deleteWidget(previousWidget);
  activeWidgets = activeWidgets.filter(w => w !== previousWidget);
  widgetSpecs.delete(previousWidget);
  return nextWidget;
}

function updateTransparentLabel(key, changes) {
  const entry = liveWidgets[key];
  if (!entry || Object.keys(changes).every(key => entry.props[key] === changes[key])) return true;
  const nextProps = { ...entry.props, ...changes };
  try {
    liveWidgets[key] = { widget: replaceTransparentLabel(key, entry.widget, nextProps), props: nextProps };
    return true;
  } catch (err) {
    plannedBuild = false;
    return false;
  }
}

const LIVE_WIDGET_MUTABLE_KEYS = ['x', 'y', 'w', 'h', 'text', 'color', 'text_size', 'radius', 'line_width', 'start_angle', 'end_angle'];
// What an in-place redraw may change, per widget type: values setProperty already updates on the watch.
const IN_PLACE_PROPS = {
  [widget.BUTTON]: ['text', 'color', 'text_size'],
  [widget.FILL_RECT]: ['color'],
  [widget.ARC]: ['color', 'start_angle'],
  [widget.STROKE_RECT]: ['color'],
};

function setWidgetProps(nativeWidget, props, changes) {
  Object.assign(props, changes);
  // A planned widget is its own spec, created later with these props.
  const spec = widgetPlan ? nativeWidget : widgetSpecs.get(nativeWidget);
  if (spec && spec.props !== props) Object.assign(spec.props, changes);
  if (widgetPlan) return;
  const mutableProps = {};
  for (const property of LIVE_WIDGET_MUTABLE_KEYS) {
    if (property in props) mutableProps[property] = props[property];
  }
  nativeWidget.setProperty(prop.MORE, mutableProps);
}

function updateLiveWidget(key, changes) {
  if (isTearingDown || isPaused || !hasBuilt) return false;
  const entry = liveWidgets[key];
  if (!entry) return true;
  let hasDiff = false;
  for (const property in changes) {
    if (entry.props[property] !== changes[property]) {
      hasDiff = true;
      break;
    }
  }
  if (!hasDiff) return true;
  try {
    setWidgetProps(entry.widget, entry.props, changes);
    return true;
  } catch (err) {
    // The spec may now claim a value the screen does not show: only a rebuild is sure to be right.
    plannedBuild = false;
    return false;
  }
}

// Draws the screen as specs only, without touching a native widget.
function planScreen() {
  const drawn = { live: liveWidgets, halo: restHaloWidgets };
  widgetPlan = [];
  liveWidgets = {};
  restHaloWidgets = [];
  try {
    drawScreen();
    return { widgets: widgetPlan, live: liveWidgets, halo: restHaloWidgets, pulse: widgetPlan.pulse };
  } catch (err) {
    // The full rebuild draws again and reports the error the way it always has.
    return null;
  } finally {
    widgetPlan = null;
    liveWidgets = drawn.live;
    restHaloWidgets = drawn.halo;
  }
}

function adoptPlan(plan) {
  for (const key in plan.live) {
    const entry = plan.live[key];
    const native = entry.widget.widget;
    entry.widget = native;
    if (key !== 'actionButton' && key !== 'clockTarget') {
      const spec = widgetSpecs.get(native);
      if (spec) entry.props = spec.props;
    }
  }
  for (const halo of plan.halo) {
    const native = halo.widget.widget;
    halo.widget = native;
    const spec = widgetSpecs.get(native);
    if (spec) halo.props = spec.props;
  }
  liveWidgets = plan.live;
  restHaloWidgets = plan.halo;
}

// Returns false, having changed nothing the rebuild cannot replace, when the plan needs a rebuild.
function updateScreenInPlace(plan) {
  if (!plannedBuild) return false;
  const pairs = pairWidgetSpecs(activeWidgets.map(w => widgetSpecs.get(w)), plan.widgets, IN_PLACE_PROPS);
  if (!pairs) return false;
  try {
    for (const { previous, next, changes } of pairs) {
      if (next.handler !== undefined) {
        previous.handler = next.handler;
        previous.action = next.action;
      }
      if (Object.keys(changes).length === 0) next.widget = previous.widget;
      else if (next.key) next.widget = replaceTransparentLabel(next.key, previous.widget, next.props);
      else {
        setWidgetProps(previous.widget, previous.props, changes);
        next.widget = previous.widget;
      }
    }
  } catch (err) {
    return false;
  }
  adoptPlan(plan);
  if (!plan.pulse) stopRestBezelAnimation();
  else if (restPulseAnimHandles.length === 0) startRestBezelPulse();
  return true;
}

function buildPlannedScreen(plan) {
  for (const spec of plan.widgets) createSpecWidget(spec, true);
  adoptPlan(plan);
  if (plan.pulse) startRestBezelPulse();
  plannedBuild = true;
}

function currentClockLabel() {
  if (!timeSensor || watchOptions.showClock === 'false') return '';
  try {
    const minutes = timeSensor.getMinutes();
    const hour = timeSensor.getFormatHour();
    const hours24 = timeSensor.getHours();
    if (minutes === cachedClockMinute && hours24 === cachedClockHour && cachedClockLabel) {
      return cachedClockLabel;
    }
    const mm = minutes < 10 ? `0${minutes}` : String(minutes);
    const is12h =
      typeof TIME_HOUR_FORMAT_12 === 'number' && timeSensor.getHourFormat() === TIME_HOUR_FORMAT_12;
    cachedClockMinute = minutes;
    cachedClockHour = hours24;
    cachedClockLabel = is12h
      ? `${hour}:${mm} ${hours24 < 12 ? 'AM' : 'PM'}`
      : `${hour < 10 ? `0${hour}` : hour}:${mm}`;
    return cachedClockLabel;
  } catch (err) {
    timeSensor = null;
    return '';
  }
}

// The sync-details target sits under the rest ring and the transparent label: a footer button drew
// a black box whose lower corners hid the ring where the round screen curves into the bottom row.
function renderClockTarget() {
  if (!canOpenSyncDetails()) return;
  addLiveButton('clockTarget', {
    x: px(EXTENSION_CLOCK_LAYOUT.x),
    y: px(EXTENSION_CLOCK_LAYOUT.y),
    w: px(EXTENSION_CLOCK_LAYOUT.width),
    h: px(EXTENSION_CLOCK_LAYOUT.height),
    radius: px(4),
    normal_color: THEME.bg,
    press_color: THEME.card,
    click_func: openSyncDetailsModal,
  });
}

function renderClock() {
  const sync = workoutController?.sync() || {};
  const writes = workoutController?.getWorkoutSetWrites?.() || [];
  const pendingCount = workoutController?.getPendingSetCount?.();
  const timeText = currentClockLabel();
  const recText = recordingLabel(sync, writes.length, pendingCount);
  const label = timeText && recText ? `${timeText} | ${recText}` : (timeText || recText);
  if (!label) return;
  lastRenderedClock = label;
  const props = {
    x: px(EXTENSION_CLOCK_LAYOUT.x),
    y: px(EXTENSION_CLOCK_LAYOUT.y),
    w: px(EXTENSION_CLOCK_LAYOUT.width),
    h: px(EXTENSION_CLOCK_LAYOUT.height),
    color: THEME.textSecondary,
    text_size: font('micro'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: label,
  };
  addTransparentLabel('clock', props);
}

function updateClock() {
  const sync = workoutController?.sync() || {};
  const writes = workoutController?.getWorkoutSetWrites?.() || [];
  const pendingCount = workoutController?.getPendingSetCount?.();
  const timeText = currentClockLabel();
  const recText = recordingLabel(sync, writes.length, pendingCount);
  const label = timeText && recText ? `${timeText} | ${recText}` : (timeText || recText);
  if (!label || label === lastRenderedClock) return;
  lastRenderedClock = label;
  // An acknowledged set changes only this label; the open Sync status modal shows the same count.
  if (isSyncDetailsOpen || Boolean(liveWidgets.clockTarget) !== canOpenSyncDetails()) {
    renderUI();
    return;
  }
  if (!updateTransparentLabel('clock', { text: label })) controllerUiDirty = true;
}


function openNotes(title, content, imageUrl = null) {
  notesPage = 0;
  activeNotesTitle = title;
  activeNotesContent = content;
  activeNotesImageUrl = exerciseDisplayImageUrl(imageUrl);
  notesImageWidget = null;
  notesModalHasImage = Boolean(currentNotesPages()[0]?.image);
  if (memoryGovernor.allowsImageDecode() && watchOptions.imagesInInfo !== 'false') {
    exerciseImages?.load(activeNotesImageUrl, { retry: true, priority: true });
  }
  isNotesModalOpen = true;
  scheduleRenderUI();
}

function renderExerciseInfo(exerciseName, details, y, height, imageUrl, prefetch = true) {
  if (watchOptions.showInfoButton === 'false') return;
  // A set under way never asks the phone for an image: the BLE transfer would overlap the set sync.
  if (prefetch && watchOptions.imagePreload !== 'false') exerciseImages?.prefetch(imageUrl);
  addWidget(widget.BUTTON, {
    x: px(356),
    y: px(y),
    w: px(62),
    h: px(height),
    radius: px(height / 2),
    normal_color: THEME.cardActive,
    press_color: THEME.card,
    color: THEME.primaryLight,
    text: 'Info',
    text_size: font('micro'),
    diagnosticAction: 'OPEN_INFO',
    click_func: () => {
      const currentView = workoutController?.view?.();
      const target = currentView?.state === SESSION_STATES.REST && currentView.pending
        ? currentView.pending
        : currentView;
      if (!target) return;
      openNotes(
        target.exerciseName,
        target.exerciseDetails || 'No exercise notes or description available.',
        target.exerciseImageUrl
      );
    },
  });
}

function closeNotes() {
  isNotesModalOpen = false;
  notesModalHasImage = false;
  notesImageWidget = null;
  activeNotesTitle = '';
  activeNotesContent = '';
  notesPage = 0;
  scheduleRenderUI();
}

function renderTitle(text, color = THEME.primaryLight) {
  addWidget(widget.TEXT, {
    x: px(60),
    y: px(38),
    w: px(360),
    h: px(32),
    color,
    text_size: font('title'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: truncate(text, 22),
  });
}

function renderSubtitle(text, { isError = false } = {}) {
  addWidget(widget.TEXT, {
    x: px(60),
    y: px(68),
    w: px(360),
    h: px(28),
    color: isError ? THEME.error : THEME.textSecondary,
    text_size: font('caption'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: truncate(text, 44),
  });
}

function renderWorkoutProgress(view) {
  if (!normalizeWorkoutDisplaySettings(accountSettings).showWorkoutProgress) return;
  const { completed, total, fraction } = workoutProgress(view.overviewExercises);
  if (!total) return;
  const bar = WORKOUT_PROGRESS_LAYOUT;
  addWidget(widget.FILL_RECT, {
    x: px(bar.x), y: px(bar.y), w: px(bar.width), h: px(bar.height),
    radius: px(bar.height / 2), color: THEME.card,
  });
  if (completed > 0) addWidget(widget.FILL_RECT, {
    x: px(bar.x), y: px(bar.y), w: Math.max(px(bar.height), px(bar.width * fraction)), h: px(bar.height),
    radius: px(bar.height / 2), color: THEME.primaryLight,
  });
}

function renderTopBar(view, onBack) {
  renderWorkoutProgress(view);
  const topBar = EXTENSION_TOP_BAR_LAYOUT;
  const metricIconWidth = 32;
  addWidget(widget.BUTTON, {
    x: px(topBar.menu.x),
    y: px(topBar.y),
    w: px(topBar.menu.width),
    h: px(topBar.height),
    radius: px(topBar.height / 2),
    normal_color: THEME.card,
    press_color: THEME.cardActive,
    text: syncWarning ? 'Sync!' : MENU_LABEL,
    color: syncWarning ? THEME.orange : THEME.textPrimary,
    text_size: font('button'),
    diagnosticAction: 'OPEN_MENU',
    click_func: onBack,
  });

  addLiveButton('elapsed', {
    x: px(topBar.elapsed.x),
    y: px(topBar.y),
    w: px(topBar.elapsed.width),
    h: px(topBar.height),
    radius: px(12),
    normal_color: THEME.bg,
    press_color: THEME.primaryDark,
    color: view.isWorkoutPaused ? THEME.yellow : THEME.primaryLight,
    text_size: font('button'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: formatSeconds(view.elapsedSeconds),
    click_func: openWorkoutTimerControls,
  });

  addWidget(widget.TEXT, {
    x: px(topBar.metric.x),
    y: px(topBar.y),
    w: px(metricIconWidth),
    h: px(topBar.height),
    color: THEME.textSecondary,
    text_size: font('caption'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: '\u2665',
  });

  addWidget(widget.SPORT_DATA, {
    x: px(topBar.metric.x + metricIconWidth),
    y: px(topBar.y),
    w: px(topBar.metric.width - metricIconWidth),
    h: px(topBar.height),
    edit_id: 1,
    category: edit_widget_group_type.SPORTS,
    default_type: sport_data.HR,
    text_size: font('caption'),
    text_color: THEME.textSecondary,
    text_x: 0,
    text_y: 0,
    text_w: px(topBar.metric.width - metricIconWidth),
    text_h: px(topBar.height),
    sub_text_visible: false,
    rect_visible: false,
  });
}

function restStatusColor(rest) {
  if (rest?.isPaused) return THEME.yellow;
  if (rest?.isOvertime) return THEME.error;
  return THEME.primary;
}

function updateRestBezelAndHalo(rest) {
  const baseColor = restStatusColor(rest);
  const startAngle = rest?.isOvertime ? -90 : getRestRingStartAngle(rest);
  const bezel = liveWidgets.restBezel;
  const bezelColorChanged = bezel && bezel.props.color !== baseColor;
  const bezelAngleChanged = !LAYOUT.isFitted && bezel && bezel.props.start_angle !== startAngle;
  if (bezelColorChanged || bezelAngleChanged) {
    const bezelChanges = {};
    if (bezelColorChanged) bezelChanges.color = baseColor;
    if (bezelAngleChanged) bezelChanges.start_angle = startAngle;
    if (!updateLiveWidget('restBezel', bezelChanges)) {
      controllerUiDirty = true;
    }
  }
  // Halos stay static (no alpha animation) and update their arc at most once per rest second.
  const restSecond = rest && Number.isFinite(rest.remaining) ? Math.floor(rest.remaining) : null;
  const allowHaloAngle = !LAYOUT.isFitted
    && (typeof lastHaloRestSecond === 'undefined' || restSecond !== lastHaloRestSecond || Boolean(rest?.isOvertime));
  for (let i = 1; i < restHaloWidgets.length; i++) {
    const h = restHaloWidgets[i];
    const color = darkenColor(baseColor, h.factor);
    const colorChanged = h.props.color !== color;
    const angleChanged = allowHaloAngle && h.props.start_angle !== startAngle;
    if (colorChanged || angleChanged) {
      const changes = {};
      if (colorChanged) changes.color = color;
      if (angleChanged) changes.start_angle = startAngle;
      if (!updateLiveWidget(`restHalo_${i}`, changes)) {
        controllerUiDirty = true;
      }
    }
  }
  if (typeof lastHaloRestSecond !== 'undefined') lastHaloRestSecond = restSecond;
  if (rest?.isPaused) {
    stopRestBezelAnimation();
  }
}

function startRestBezelPulse() {
  // Workout extension keeps rest halos static to avoid 5x 20 fps native alpha animations on the 3 MiB heap.
  restPulseAttempted = true;
}

function renderRestBezel(rest) {
  if (!widgetPlan) stopRestBezelAnimation();
  restHaloWidgets = [];

  const includeHalos = memoryGovernor.allowsDecorativeHalos() && watchOptions.restHalo !== 'false';
  const { layers } = createRestHaloLayers({
    width: W,
    height: H,
    isFitted: LAYOUT.isFitted,
    includeHalos,
  });
  const baseColor = restStatusColor(rest);
  const startAngle = rest?.isOvertime ? -90 : getRestRingStartAngle(rest);
  if (typeof lastHaloRestSecond !== 'undefined') {
    lastHaloRestSecond = rest && Number.isFinite(rest.remaining) ? Math.floor(rest.remaining) : null;
  }

  for (const layer of layers) {
    const layerColor = darkenColor(baseColor, layer.factor);
    const props = {
      x: layer.x,
      y: layer.y,
      w: layer.w,
      h: layer.h,
      radius: layer.radius,
      line_width: layer.line_width,
      color: layerColor,
    };
    if (!LAYOUT.isFitted) {
      props.start_angle = startAngle;
      props.end_angle = 270;
    }
    const nativeWidget = addRawWidget(LAYOUT.isFitted ? widget.STROKE_RECT : widget.ARC, props);
    restHaloWidgets.push({ widget: nativeWidget, props, factor: layer.factor });
    if (layer.index === 0) {
      liveWidgets.restBezel = { widget: nativeWidget, props };
    } else {
      liveWidgets[`restHalo_${layer.index}`] = { widget: nativeWidget, props };
    }
  }
}

function updatePreparedRestVisuals(view) {
  if (!liveWidgets.restBezel || view.state !== SESSION_STATES.REST || !view.rest) return;
  updateRestBezelAndHalo(view.rest);
  const action = liveWidgets.actionButton;
  const actionColor = restStatusColor(view.rest);
  if (action && action.props.normal_color !== actionColor) {
    // BUTTON background updates are undocumented; replace only this action.
    const previousWidget = action.widget;
    action.props = { ...action.props, normal_color: actionColor, press_color: darkenColor(actionColor, 0.75) };
    action.widget = addActionWidget(action.props);
    deleteWidget(previousWidget);
    activeWidgets = activeWidgets.filter(item => item !== previousWidget);
    widgetSpecs.delete(previousWidget);
  }
  const purple = isPurpleRestRing({ isResting: true, rest: view.rest });
  const changes = view.pending?.changes;
  const fields = typeof PREPARED_FIELDS !== 'undefined'
    ? PREPARED_FIELDS
    : [['exercise', 'exerciseTitle'], ['weight', 'weight-value'], ['reps', 'reps-value'], ['rpe', 'rpe-value']];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i][0];
    const key = fields[i][1];
    const entry = liveWidgets[key];
    if (!entry) continue;
    const color = purple && changes?.[field] ? THEME.primaryLight : THEME.textPrimary;
    if (entry.props.color !== color) {
      if (!updateLiveWidget(key, { color })) controllerUiDirty = true;
    }
  }
}

function renderPreparedTopBar(view) {
  renderWorkoutProgress(view);
  const topBar = PREPARED_TOP_BAR_LAYOUT;
  const metricIconWidth = 32;
  // The menu stays reachable during rest so the lifter can open the overview and pick another exercise.
  addWidget(widget.BUTTON, {
    x: px(topBar.menu.x), y: px(topBar.y), w: px(topBar.menu.width), h: px(topBar.height),
    radius: px(topBar.height / 2), normal_color: THEME.card, press_color: THEME.cardActive,
    text: syncWarning ? 'Sync!' : MENU_LABEL,
    color: syncWarning ? THEME.orange : THEME.textPrimary,
    text_size: font('button'),
    diagnosticAction: 'OPEN_MENU',
    click_func: () => {
      isOverviewOpen = true;
      scheduleRenderUI();
    },
  });
  addLiveButton('elapsed', {
    x: px(topBar.elapsed.x), y: px(topBar.y), w: px(topBar.elapsed.width), h: px(topBar.height),
    radius: px(12), normal_color: THEME.bg, press_color: THEME.primaryDark,
    color: view.isWorkoutPaused ? THEME.yellow : THEME.primaryLight,
    text_size: font('button'), align_h: align.CENTER_H, align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: formatSeconds(view.elapsedSeconds), click_func: openWorkoutTimerControls,
  });
  addWidget(widget.TEXT, {
    x: px(topBar.metric.x), y: px(topBar.y), w: px(metricIconWidth), h: px(topBar.height),
    color: THEME.textSecondary, text_size: font('caption'), text: '\u2665',
    text_style: text_style.NONE,
  });
  addWidget(widget.SPORT_DATA, {
    x: px(topBar.metric.x + metricIconWidth), y: px(topBar.y),
    w: px(topBar.metric.width - metricIconWidth), h: px(topBar.height),
    edit_id: 2, category: edit_widget_group_type.SPORTS, default_type: sport_data.HR,
    text_size: font('caption'), text_color: THEME.textSecondary,
    text_x: 0, text_y: 0, text_w: px(topBar.metric.width - metricIconWidth),
    text_h: px(topBar.height), sub_text_visible: false, rect_visible: false,
  });
}

function renderList({ items, onSelect, onBack, featured = null }) {
  if (featured) {
    addWidget(widget.BUTTON, {
      x: px(62),
      y: px(100),
      w: px(356),
      h: px(88),
      radius: px(22),
      normal_color: THEME.primary,
      press_color: THEME.primaryDeep,
      color: THEME.textPrimary,
      text: `${truncate(featured.title, 20)}\n${featured.label}`,
      text_size: font('title'),
      click_func: featured.onSelect,
    });
  }

  const pageSize = featured ? LIST_PAGE_SIZE - 1 : LIST_PAGE_SIZE;
  const cardH = featured ? px(68) : px(76);
  const cardStep = featured ? px(74) : px(82);
  let y = featured ? px(198) : px(100);

  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  if (listPage >= totalPages) listPage = totalPages - 1;
  if (listPage < 0) listPage = 0;

  const start = listPage * pageSize;

  items.slice(start, start + pageSize).forEach((item, i) => {
    addWidget(widget.BUTTON, {
      x: px(62),
      y,
      w: px(356),
      h: cardH,
      radius: px(16),
      normal_color: THEME.card,
      press_color: THEME.cardActive,
      color: THEME.textPrimary,
      text: item.subtitle ? `${item.title}\n${item.subtitle}` : item.title,
      text_size: item.subtitle ? font('caption') : font('body'),
      click_func: () => onSelect(start + i),
    });
    y += cardStep;
  });

  const pagerY = px(374);

  if (onBack) {
    addWidget(widget.BUTTON, {
      x: px(70),
      y: pagerY,
      w: px(80),
      h: px(52),
      radius: px(26),
      normal_color: THEME.card,
      press_color: THEME.cardActive,
      color: THEME.textSecondary,
      text: 'Back',
      text_size: font('caption'),
      click_func: onBack,
    });
  }

  if (totalPages > 1) {
    addWidget(widget.BUTTON, {
      x: px(160),
      y: pagerY,
      w: px(62),
      h: px(52),
      radius: px(26),
      normal_color: THEME.primaryDark,
      press_color: THEME.cardActive,
      text: '<',
      text_size: font('button'),
      click_func: () => {
        listPage = (listPage - 1 + totalPages) % totalPages;
        scheduleRenderUI();
      },
    });

    addWidget(widget.TEXT, {
      x: px(228),
      y: pagerY,
      w: px(60),
      h: px(52),
      color: THEME.textSecondary,
      text_size: font('caption'),
      align_h: align.CENTER_H,
      align_v: align.CENTER_V,
      text_style: text_style.NONE,
      text: `${listPage + 1}/${totalPages}`,
    });

    addWidget(widget.BUTTON, {
      x: px(294),
      y: pagerY,
      w: px(62),
      h: px(52),
      radius: px(26),
      normal_color: THEME.primaryDark,
      press_color: THEME.cardActive,
      text: '>',
      text_size: font('button'),
      click_func: () => {
        listPage = (listPage + 1) % totalPages;
        scheduleRenderUI();
      },
    });
  }
}

function renderLoadingScreen() {
  renderTitle('Lifto Workout');
  addWidget(widget.TEXT, {
    x: px(62),
    y: px(210),
    w: px(356),
    h: px(60),
    color: THEME.textSecondary,
    text_size: font('button'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.WRAP,
    text: statusMessage || 'Connecting to phone...',
  });
}

function renderSetupScreen() {
  renderTitle('Lifto Workout');

  addWidget(widget.FILL_RECT, {
    x: px(60),
    y: px(95),
    w: px(360),
    h: px(215),
    radius: px(20),
    color: THEME.card,
  });

  addWidget(widget.TEXT, {
    x: px(75),
    y: px(110),
    w: px(330),
    h: px(30),
    color: THEME.orange,
    text_size: font('title'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: isBusy ? 'Connecting...' : 'Setup required',
  });

  addWidget(widget.TEXT, {
    x: px(80),
    y: px(148),
    w: px(320),
    h: px(150),
    color: THEME.textSecondary,
    text_size: font('body'),
    align_h: align.CENTER_H,
    align_v: align.TOP,
    text_style: text_style.WRAP,
    text: errorMessage || 'Add your Liftosaur API key in the Zepp app:\n\nProfile > Apps > Lifto Workout > Settings',
  });

  addWidget(widget.BUTTON, {
    x: px(90),
    y: px(330),
    w: px(300),
    h: px(76),
    radius: px(38),
    normal_color: THEME.primary,
    press_color: THEME.primaryDeep,
    text: isBusy ? 'Checking...' : 'Retry',
    text_size: font('title'),
    click_func: retryConnection,
  });
}

function renderConnectionScreen() {
  renderTitle(PHONE_CONNECTION_TITLE, THEME.orange);

  addWidget(widget.FILL_RECT, {
    x: px(60),
    y: px(110),
    w: px(360),
    h: px(150),
    radius: px(20),
    color: THEME.card,
  });

  addWidget(widget.TEXT, {
    x: px(82),
    y: px(132),
    w: px(316),
    h: px(108),
    color: THEME.textSecondary,
    text_size: font('body'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.WRAP,
    text: phoneConnectionMessage(connectionRetryAttempt),
  });

  addWidget(widget.BUTTON, {
    x: px(90),
    y: px(300),
    w: px(300),
    h: px(76),
    radius: px(38),
    normal_color: THEME.primary,
    press_color: THEME.primaryDeep,
    text: 'Retry',
    text_size: font('title'),
    click_func: retryConnection,
  });
}

function renderEmptyScreen() {
  renderTitle('No programs');

  addWidget(widget.FILL_RECT, {
    x: px(60),
    y: px(110),
    w: px(360),
    h: px(150),
    radius: px(20),
    color: THEME.card,
  });

  addWidget(widget.TEXT, {
    x: px(82),
    y: px(132),
    w: px(316),
    h: px(108),
    color: THEME.textSecondary,
    text_size: font('body'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.WRAP,
    text: 'No programs on this Liftosaur account. Create a program in Liftosaur on your phone.',
  });

  addWidget(widget.BUTTON, {
    x: px(90),
    y: px(300),
    w: px(300),
    h: px(76),
    radius: px(38),
    normal_color: THEME.primary,
    press_color: THEME.primaryDeep,
    text: 'Retry',
    text_size: font('title'),
    click_func: retryConnection,
  });
}

function renderHomeScreen() {
  let start = null;
  if (defaultWorkoutPlan && outline?.weeks) {
    const week = outline.weeks.find((candidate) => candidate.number === defaultWorkoutPlan.week);
    const day = week?.days.find((candidate) => candidate.number === defaultWorkoutPlan.dayInWeek);
    if (week && day) start = { week, day };
  } else if (outline?.weeks) {
    start = suggestedStart(outline.weeks, outline.lastWorkout);
  }

  if (!start) {
    screen = EXTENSION_SCREENS.PROGRAMS;
    return renderProgramsScreen();
  }

  renderTitle(outline.programName || 'Liftosaur');
  renderSubtitle(errorMessage || 'Next workout', { isError: Boolean(errorMessage) });

  const openWorkout = () => loadDayPlan(start.week, start.day);

  addWidget(widget.BUTTON, {
    x: px(62),
    y: px(100),
    w: px(356),
    h: px(148),
    radius: px(32),
    normal_color: THEME.primary,
    press_color: THEME.primaryDeep,
    color: THEME.textPrimary,
    text: '',
    click_func: openWorkout,
  });

  addWidget(widget.BUTTON, {
    x: px(74),
    y: px(112),
    w: px(332),
    h: px(54),
    radius: px(1),
    normal_color: THEME.primary,
    press_color: THEME.primary,
    color: THEME.textPrimary,
    text: formatWorkoutPosition(start.week.number, start.day.number),
    text_size: font('title'),
    click_func: openWorkout,
  });

  addWidget(widget.BUTTON, {
    x: px(74),
    y: px(172),
    w: px(332),
    h: px(60),
    radius: px(1),
    normal_color: THEME.primary,
    press_color: THEME.primary,
    color: THEME.textPrimary,
    text: formatMarqueeText(start.day.name),
    text_size: font('title'),
    click_func: openWorkout,
  });

  addWidget(widget.BUTTON, {
    x: px(84),
    y: px(260),
    w: px(312),
    h: px(56),
    radius: px(28),
    normal_color: THEME.card,
    press_color: THEME.cardActive,
    color: THEME.textSecondary,
    text: 'Another day',
    text_size: font('button'),
    click_func: () => {
      listPage = 0;
      screen = EXTENSION_SCREENS.WEEKS;
      scheduleRenderUI();
    },
  });

  addWidget(widget.BUTTON, {
    x: px(84),
    y: px(324),
    w: px(312),
    h: px(56),
    radius: px(28),
    normal_color: THEME.card,
    press_color: THEME.cardActive,
    color: THEME.textSecondary,
    text: 'Another program',
    text_size: font('button'),
    click_func: () => {
      listPage = 0;
      screen = EXTENSION_SCREENS.PROGRAMS;
      scheduleRenderUI();
    },
  });

  const last = outline?.lastWorkout;
  addWidget(widget.TEXT, {
    x: px(74),
    y: px(394),
    w: px(332),
    h: px(28),
    color: THEME.textSecondary,
    text_size: font('micro'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: last && last.dayName ? `Last: ${last.dayName}` : 'No workout recorded yet',
  });
}

function renderProgramsScreen() {
  renderTitle('Choose program');
  renderSubtitle(
    errorMessage || `${programs.length} program${programs.length === 1 ? '' : 's'}`,
    { isError: Boolean(errorMessage) }
  );

  const featuredIndex = suggestedProgramIndex(programs);
  const rest = withoutIndex(programs, featuredIndex);

  renderList({
    featured:
      featuredIndex === -1
        ? null
        : {
            title: programs[featuredIndex].name,
            label: 'Active in Liftosaur',
            onSelect: () => loadOutline(programs[featuredIndex]),
          },
    items: rest.map((program) => ({ title: truncate(program.name, 22), subtitle: null })),
    onSelect: (index) => loadOutline(rest[index]),
    onBack: outline
      ? () => {
          listPage = 0;
          screen = EXTENSION_SCREENS.HOME;
          scheduleRenderUI();
        }
      : null,
  });
}

function renderWeeksScreen() {
  renderTitle(truncate(outline?.programName || 'Program', 24));

  const last = outline?.lastWorkout;
  renderSubtitle(
    errorMessage ||
      (last && last.week
        ? `Last: week ${last.week} | day ${last.dayInWeek}`
        : 'Choose a week'),
    { isError: Boolean(errorMessage) }
  );

  const openWeek = (week) => {
    selectedWeek = week;
    listPage = 0;
    screen = EXTENSION_SCREENS.DAYS;
    scheduleRenderUI();
  };

  const weekLabel = (week) => truncate(week.name || `Week ${week.number}`, 22);
  const featuredIndex = suggestedWeekIndex(outline?.weeks || [], last);
  const rest = withoutIndex(outline?.weeks || [], featuredIndex);

  renderList({
    featured:
      featuredIndex === -1
        ? null
        : {
            title: weekLabel(outline.weeks[featuredIndex]),
            label: 'Where you left off',
            onSelect: () => openWeek(outline.weeks[featuredIndex]),
          },
    items: rest.map((week) => ({
      title: weekLabel(week),
      subtitle: `${week.days.length} day${week.days.length === 1 ? '' : 's'}`,
    })),
    onSelect: (index) => openWeek(rest[index]),
    onBack: () => {
      listPage = 0;
      screen = EXTENSION_SCREENS.PROGRAMS;
      scheduleRenderUI();
    },
  });
}

function renderDaysScreen() {
  renderTitle(truncate(selectedWeek?.name || `Week ${selectedWeek?.number}`, 24));
  renderSubtitle(errorMessage || 'Choose a day', { isError: Boolean(errorMessage) });

  const featuredIndex = suggestedDayIndex(selectedWeek, outline?.lastWorkout);
  const rest = withoutIndex(selectedWeek?.days || [], featuredIndex);

  renderList({
    featured:
      featuredIndex === -1
        ? null
        : {
            title: selectedWeek.days[featuredIndex].name,
            label: 'Next up',
            onSelect: () => loadDayPlan(selectedWeek, selectedWeek.days[featuredIndex]),
          },
    items: rest.map((day) => ({ title: truncate(day.name, 24), subtitle: null })),
    onSelect: (index) => loadDayPlan(selectedWeek, rest[index]),
    onBack: () => {
      listPage = 0;
      screen = EXTENSION_SCREENS.WEEKS;
      scheduleRenderUI();
    },
  });
}

function renderReadyScreen(view) {
  renderTitle(formatWorkoutPosition(view.week, view.dayInWeek));
  renderSubtitle(truncate(view.programName || '', 30));

  const ready = readyExercisePage(view.overviewExercises, readyPage);
  const { exercises, page, totalPages } = ready;
  const imagesEnabled = normalizeExerciseImages(accountSettings?.exerciseImages)
    && memoryGovernor.allowsImageDecode() && watchOptions.imagesInList !== 'false';
  readyPage = page;

  addWidget(widget.FILL_RECT, {
    x: px(62),
    y: px(104),
    w: px(356),
    h: px(184),
    radius: px(20),
    color: THEME.card,
  });

  if (exercises.length === 0) {
    addWidget(widget.TEXT, {
      x: px(78),
      y: px(118),
      w: px(324),
      h: px(54),
      color: THEME.textPrimary,
      text_size: font('caption'),
      align_h: align.LEFT,
      align_v: align.TOP,
      text_style: text_style.WRAP,
      text: 'This day has no exercises',
    });
  }

  exercises.forEach((exercise, index) => {
    const rowY = 112 + index * 84;
    let showsImage = imagesEnabled && Boolean(exercise.imageUrl);
    let image = null;

    if (showsImage) {
      exerciseImages?.load(exercise.imageUrl);
      image = exerciseImages?.get(exercise.imageUrl);
      if (image?.status === 'unavailable') showsImage = false;
    }

    if (exercise.supersetGroup) {
      addWidget(widget.FILL_RECT, {
        x: px(68),
        y: px(rowY + 6),
        w: px(5),
        h: px(64),
        radius: px(3),
        color: supersetColor(exercise.supersetGroup),
      });
    }

    if (image?.status === 'ready') {
      addWidget(widget.FILL_RECT, {
        x: px(76),
        y: px(rowY + 4),
        w: px(70),
        h: px(70),
        radius: px(12),
        color: 0xffffff,
      });
      addWidget(widget.IMG, {
        x: px(80),
        y: px(rowY + 8),
        w: px(62),
        h: px(62),
        src: image.src,
        auto_scale: true,
        auto_scale_obj_fit: false,
      });
    }

    addWidget(widget.TEXT, {
      x: px(showsImage ? 154 : 78),
      y: px(rowY + 6),
      w: px(showsImage ? 248 : 324),
      h: px(32),
      color: THEME.textPrimary,
      text_size: font('caption'),
      align_h: align.LEFT,
      align_v: align.TOP,
      text_style: text_style.NONE,
      text: exercise.name,
    });

    addWidget(widget.TEXT, {
      x: px(showsImage ? 154 : 78),
      y: px(rowY + 40),
      w: px(showsImage ? 248 : 324),
      h: px(28),
      color: THEME.textSecondary,
      text_size: font('micro'),
      align_h: align.LEFT,
      align_v: align.TOP,
      text_style: text_style.NONE,
      text: exercise.prescriptionSummary,
    });
  });

  if (totalPages > 1) {
    addWidget(widget.BUTTON, {
      x: px(62),
      y: px(294),
      w: px(54),
      h: px(40),
      radius: px(20),
      normal_color: THEME.cardActive,
      press_color: THEME.card,
      color: THEME.primaryPale,
      text: '<',
      text_size: font('button'),
      click_func: () => {
        readyPage = (readyPage - 1 + totalPages) % totalPages;
        scheduleRenderUI();
      },
    });

    addWidget(widget.BUTTON, {
      x: px(364),
      y: px(294),
      w: px(54),
      h: px(40),
      radius: px(20),
      normal_color: THEME.cardActive,
      press_color: THEME.card,
      color: THEME.primaryPale,
      text: '>',
      text_size: font('button'),
      click_func: () => {
        readyPage = (readyPage + 1) % totalPages;
        scheduleRenderUI();
      },
    });
  }

  addWidget(widget.TEXT, {
    x: px(120),
    y: px(294),
    w: px(240),
    h: px(40),
    color: THEME.textSecondary,
    text_size: font('micro'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: totalPages > 1
      ? `${page + 1}/${totalPages} | ${view.totalExercises} exercises`
      : `${view.totalExercises} exercises`,
  });

  addWidget(widget.BUTTON, {
    x: px(78),
    y: px(338),
    w: px(150),
    h: px(64),
    radius: px(32),
    normal_color: THEME.card,
    press_color: THEME.cardActive,
    color: THEME.textSecondary,
    text: 'Change',
    text_size: font('button'),
    click_func: () => {
      listPage = 0;
      screen = EXTENSION_SCREENS.DAYS;
      scheduleRenderUI();
    },
  });

  addWidget(widget.BUTTON, {
    x: px(240),
    y: px(338),
    w: px(162),
    h: px(64),
    radius: px(32),
    normal_color: view.totalExercises > 0 ? THEME.primary : THEME.card,
    press_color: THEME.primaryDeep,
    text: 'Start',
    diagnosticAction: 'START_WORKOUT',
    text_size: font('title'),
    click_func: () => {
      if (workoutController.getTotalExercises() === 0) return;
      nativePauseReconciler.reset();
      workoutController.startWorkout();
      memoryProbe.probe('start');
      clearBrowseState();
      scheduleRenderUI();
    },
  });
}

function renderStepper({ key, y, height, label, value, valueColor = THEME.textPrimary, onMinus, onPlus }) {
  const buttonSize = px(height);
  const actionKey = ['weight', 'reps', 'rpe'].includes(key) ? key.toUpperCase() : null;
  const row = stepperRowLayout(height, Boolean(label));
  const valueHeight = px(row.valueHeight);
  const labelHeight = px(row.labelHeight);
  const valueSize = px(fitStepperValueSize(value, row.valueWidth));

  addWidget(widget.BUTTON, {
    x: px(row.minusX),
    y,
    w: buttonSize,
    h: buttonSize,
    radius: buttonSize / 2,
    normal_color: THEME.card,
    press_color: THEME.cardActive,
    text: '-',
    text_size: font('value'),
    ...(actionKey ? { diagnosticAction: `DECREASE_${actionKey}` } : {}),
    click_func: onMinus,
  });

  addLiveLabel(`${key}-value`, {
    x: px(row.valueX),
    y,
    w: px(row.valueWidth),
    h: valueHeight,
    color: valueColor,
    text_size: valueSize,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: value,
  });

  if (label) addLiveLabel(`${key}-label`, {
    x: px(row.valueX),
    y: y + valueHeight,
    w: px(row.valueWidth),
    h: labelHeight,
    color: THEME.textSecondary,
    text_size: font('micro'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: label,
  });

  addWidget(widget.BUTTON, {
    x: px(row.plusX),
    y,
    w: buttonSize,
    h: buttonSize,
    radius: buttonSize / 2,
    normal_color: THEME.card,
    press_color: THEME.cardActive,
    text: '+',
    text_size: font('value'),
    ...(actionKey ? { diagnosticAction: `INCREASE_${actionKey}` } : {}),
    click_func: onPlus,
  });
}

function plateLabelForSet(view, set, loadingEquipment, isResting) {
  if (!set) return null;
  const plan = workoutController?.plan?.() || dayPlan;
  const exerciseIndex = isResting && view.pending ? view.pending.exerciseIndex : view.currentExerciseIndex;
  const ex = plan?.exercises?.[exerciseIndex];
  const isUnedited = (set.weight === null && set.targetWeight === null)
    || (Number.isFinite(set.weight) && Number.isFinite(set.targetWeight)
      && Math.abs(set.weight - set.targetWeight) <= 1e-9);
  if (isUnedited) {
    const list = ex ? (set.isWarmup ? ex.warmupSets : ex.sets) : null;
    if (Array.isArray(list)) {
      let planSet = set.setId != null ? list.find((s) => s && s.setId === set.setId) : null;
      if (!planSet) {
        const idx = (set.isWarmup ? set.warmupIndex : set.workSetIndex) - 1;
        if (idx >= 0 && idx < list.length) planSet = list[idx];
      }
      // A null label is the phone knowing no equipment: the watch may have kept some of its own.
      if (planSet && planSet.plateLabel != null) return planSet.plateLabel;
    }
  }
  const unit = set.unit || view.unit;
  // The phone's grid holds the label of every weight the stepper reaches near the prescription, as the
  // solver answers it for an edited weight. Direct plates only count for an unedited weight.
  const edited = Number.isFinite(set.weight) && Number.isFinite(set.targetWeight)
    && Math.abs(set.weight - set.targetWeight) > 1e-9;
  if (!Array.isArray(set.plates) || edited) {
    const gridLabel = plateLabelFromGrid(plan, ex, set.weight, unit);
    if (gridLabel !== undefined) return gridLabel;
  }
  // Off the grid, or a plan stored before grids existed: the solver keeps the breakdown.
  return formatLoadoutLabel(set.weight, loadingEquipment, unit, set.plates, set.targetWeight);
}

function refreshActiveSetControls() {
  const view = workoutController.view();
  const isResting = view.state === SESSION_STATES.REST && view.rest;
  const pending = view.pending;
  const set = (isResting && pending ? pending.set : null) || view.currentSet;
  const loadingEquipment = isResting && pending ? pending.loadingEquipment : view.loadingEquipment;
  if (!set) return;
  const display = normalizeWorkoutDisplaySettings(accountSettings);
  const weightDisplay = weightStepperDisplay(set.weight, set.unit || view.unit, null, display.showPlateBreakdown);
  // The plate label follows the weight alone: a reps or RPE tap, or a hidden breakdown, skips its work.
  const shownWeight = liveWidgets['weight-value'];
  // Fitted like a full redraw, or the size would jump on the first tap on a square screen.
  const weightValueSize = LAYOUT.fit({
    text_size: px(fitStepperValueSize(weightDisplay.value, stepperRowLayout(extensionActiveSetLayout(set, hiddenSteppers).rowHeight).valueWidth)),
  }).text_size;
  const showsLabel = display.showPlateBreakdown && shownWeight && shownWeight.props.text !== weightDisplay.value;

  consumeControllerUiChange();
  const hasPurpleBezel = isPurpleRestRing({ isResting, rest: view.rest, hasRing: Boolean(liveWidgets.restBezel) });
  const updates = [
    updateLiveWidget('exerciseTitle', {
      color: hasPurpleBezel && pending?.changes.exercise ? THEME.primaryLight : THEME.textPrimary,
    }),
    updateLiveWidget('weight-value', {
      text: weightDisplay.value,
      text_size: weightValueSize,
      color: hasPurpleBezel && pending?.changes.weight ? THEME.primaryLight : THEME.textPrimary,
    }),
    ...(showsLabel ? [updateLiveWidget('weight-label', {
      text: weightStepperDisplay(set.weight, set.unit || view.unit, plateLabelForSet(view, set, loadingEquipment, isResting), true).label,
    })] : []),
    updateLiveWidget('reps-value', {
      text: formatEditableSetValue(set.reps, set.isAmrap),
      color: hasPurpleBezel && pending?.changes.reps ? THEME.primaryLight : THEME.textPrimary,
    }),
    updateLiveWidget('rpe-value', {
      text: formatEditableSetValue(set.rpe, set.logRpe),
      color: hasPurpleBezel && pending?.changes.rpe ? THEME.primaryLight : THEME.textPrimary,
    }),
  ];
  if (updates.includes(false)) controllerUiDirty = true;
}

let renderedTimedPhase = null;
let timedTargetAlerted = false;
let timedAlertIdentity = null;

function addLiveShape(key, props) {
  const fitted = LAYOUT.fit(props);
  const nativeWidget = addRawWidget(widget.FILL_RECT, fitted);
  liveWidgets[key] = { widget: nativeWidget, props: fitted };
}

function renderTimedSetScreen(view) {
  const timer = view.timedSet;
  const identity = timedSetIdentity(view);
  const ui = timedSetPresentation(timer);
  const layout = TIMED_SET_LAYOUT;
  renderedTimedPhase = timer.phase;
  renderTopBar(view, () => {
    isOverviewOpen = true;
    renderUI();
  });
  renderExerciseInfo(view.exerciseName, view.exerciseDetails, 88, 36, view.exerciseImageUrl, false);
  const label = (key, y, h, text, size, color = THEME.textPrimary) => addLiveLabel(key, {
    x: px(62), y: px(y), w: px(356), h: px(h), text, text_size: font(size),
    color, normal_color: THEME.bg, press_color: THEME.bg, radius: 0,
  });
  addWidget(widget.TEXT, { x: px(62), y: px(92), w: px(280), h: px(30),
    color: THEME.textPrimary, text_size: font('title'), align_h: align.CENTER_H,
    text: truncate(view.exerciseName, 20) });
  label('timedSide', 126, 28, `SET ${view.currentSetIndex + 1}/${view.totalSets}${timer.side ? ' - ' + timer.side : ''}`, 'caption');
  for (let i = 0; i < layout.segments; i += 1) {
    const angle = i * Math.PI * 2 / layout.segments - Math.PI / 2;
    addLiveShape(`timedSegment${i}`, {
      x: px(layout.centerX + Math.cos(angle) * layout.horizontalRadius - layout.dotSize / 2),
      y: px(layout.centerY + Math.sin(angle) * layout.radius - layout.dotSize / 2),
      w: px(layout.dotSize), h: px(layout.dotSize), radius: px(layout.dotSize / 2),
      color: i / layout.segments < ui.progress ? ui.color : THEME.card,
    });
  }
  addLiveLabel('timedValue', { x: px(layout.valueX), y: px(layout.valueY), w: px(layout.valueWidth), h: px(layout.valueHeight),
    text: ui.value, text_size: font(ui.valueFont), color: ui.color, normal_color: THEME.bg, press_color: THEME.bg });
  label('timedLabel', layout.labelY, 30, ui.label, 'title', ui.color);
  label('timedDetail', layout.detailY, 28, ui.detail, 'caption', THEME.textSecondary);
  const action = (index, text, callback, diagnosticAction) => addWidget(widget.BUTTON, {
    x: px(layout.actionX + index * (layout.actionWidth + layout.actionGap)), y: px(layout.actionY),
    w: px(layout.actionWidth), h: px(layout.actionHeight), radius: px(layout.actionHeight / 2),
    normal_color: THEME.card, press_color: THEME.cardActive, text, text_size: font('button'),
    diagnosticAction,
    click_func: () => {
      const currentView = workoutController.view();
      if (timedSetIdentity(currentView) !== identity) return;
      callback(currentView.timedSet);
      controllerUiDirty = true;
    },
  });
  action(0, ui.pauseAction, (current) => {
    if (current.isWorkoutPaused) return;
    if (current.isPaused) workoutController.resumeTimedSet();
    else workoutController.pauseTimedSet();
  }, timer.isPaused ? 'RESUME' : 'PAUSE');
  action(1, ui.action, (current) => {
    if (current.isWorkoutPaused || current.isPaused) return;
    if (current.phase === 'GET_READY') {
      workoutController.startTimedSet();
    }
    else {
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.SET_TAP);
      workoutController.stopTimedSide();
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.SET_SAVED);
      if (workoutDiagnostics.isEnabled()) memoryProbe.probe(`set${workoutController.getWorkoutSetWritesCount()}`);
      syncCompletedSets();
      if (workoutController.state() === SESSION_STATES.FINISHED) submitWorkout();
    }
  }, timer.phase === 'GET_READY' ? 'START_SET' : 'COMPLETE_SET');
}

function updateTimedSetScreen(view) {
  const timer = view.timedSet;
  if (!timer || timer.phase === 'READY' || timer.phase === 'REST') {
    if (renderedTimedPhase) { renderedTimedPhase = null; renderUI(); }
    return false;
  }
  const ui = timedSetPresentation(timer);
  const identity = timedSetIdentity(view);
  if (identity !== timedAlertIdentity) { timedTargetAlerted = false; timedAlertIdentity = identity; }
  if (timer.phase !== renderedTimedPhase && !isOverviewOpen) { renderUI(); return true; }
  if (timer.phase !== 'WORK' || timer.remaining > 0) timedTargetAlerted = false;
  if (timer.phase === 'WORK' && timer.remaining <= 0 && !timer.isPaused && !timer.isWorkoutPaused && !timedTargetAlerted) {
    timedTargetAlerted = true;
    triggerRestVibration();
  }
  updateLiveWidget('timedValue', { text: ui.value, color: ui.color, text_size: font(ui.valueFont) });
  updateLiveWidget('timedLabel', { text: ui.label, color: ui.color });
  updateLiveWidget('timedDetail', { text: ui.detail });
  for (let i = 0; i < TIMED_SET_LAYOUT.segments; i += 1) {
    updateLiveWidget(`timedSegment${i}`, { color: i / TIMED_SET_LAYOUT.segments < ui.progress ? ui.color : THEME.card });
  }
  return true;
}

function renderActiveSetScreen(view) {
  const isResting = view.state === SESSION_STATES.REST && view.rest;
  const pending = view.pending;
  const set = (isResting && pending ? pending.set : null) || view.currentSet;
  const exerciseName = isResting && pending ? pending.exerciseName : view.exerciseName;
  const exerciseDetails = isResting && pending ? pending.exerciseDetails : view.exerciseDetails;
  const supersetGroup = isResting && pending ? pending.supersetGroup : view.supersetGroup;
  const supersetContext = isResting && pending ? pending.supersetContext : view.supersetContext;
  const setIndex = isResting && pending ? pending.setIndex : view.currentSetIndex;
  const totalSets = isResting && pending ? pending.totalSets : view.totalSets;
  const loadingEquipment = isResting && pending ? pending.loadingEquipment : view.loadingEquipment;
  const canSkipWarmup = Boolean(set?.isWarmup && (!view.timedSet || view.timedSet.phase === 'READY'));
  const controls = extensionActiveSetLayout(set, hiddenSteppers);
  const rowYs = Object.fromEntries(controls.rows.map(({ key, y }) => [key, y]));

  if (isResting) {
    renderRestBezel(view.rest);
    renderPreparedTopBar(view);
  } else {
    renderTopBar(view, () => {
      isOverviewOpen = true;
      scheduleRenderUI();
    });
  }

  // During the set the image comes from the flash cache only; Prepare may still ask the phone for it.
  const showsImage = renderPreparationImage(isResting ? pending?.exerciseImageUrl : view.exerciseImageUrl,
    { fromFlashOnly: !isResting });
  // Info is drawn by renderExerciseInfo at x 356, w 62 with the y and height passed below.
  const header = activeSetHeaderLayout({ showsImage, canSkipWarmup, info: { x: 356, y: 88, w: 62, h: 38 } });
  const headerX = header.textX;
  const headerWidth = header.textWidth;
  const hasPurpleBezel = isPurpleRestRing({ isResting, rest: view.rest });

  addLiveLabel('exerciseTitle', {
    x: px(headerX),
    y: px(92),
    w: px(headerWidth),
    h: px(30),
    color: (hasPurpleBezel && pending?.changes.exercise) ? THEME.primaryLight : THEME.textPrimary,
    text_size: font('title'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: formatMarqueeText(exerciseName, 16),
  });

  renderExerciseInfo(exerciseName, exerciseDetails, 88, 38, isResting && pending ? pending.exerciseImageUrl : view.exerciseImageUrl,
    Boolean(isResting));

  if (header.skip) {
    addWidget(widget.BUTTON, {
      x: px(header.skip.x),
      y: px(header.skip.y),
      w: px(header.skip.w),
      h: px(header.skip.h),
      radius: px(header.skip.h / 2),
      normal_color: THEME.card,
      press_color: THEME.cardActive,
      color: 0xffb544,
      text: 'Skip',
      text_size: font('caption'),
      diagnosticAction: 'SKIP_WARMUP',
      click_func: () => {
        const skipped = workoutController.skipWarmup();
        controllerUiDirty = true;
        if (skipped && workoutController.state() === SESSION_STATES.FINISHED) submitWorkout();
      },
    });
  }

  const ssColor = supersetColor(supersetGroup);
  addWidget(widget.TEXT, {
    x: px(headerX),
    y: px(124),
    w: px(headerWidth),
    h: px(26),
    color: set?.isWarmup ? 0xffb544 : (supersetGroup ? ssColor : THEME.textSecondary),
    text_size: font('caption'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: formatActiveSetProgress(set, setIndex, totalSets),
  });

  if (supersetContext) {
    addWidget(widget.TEXT, {
      x: px(headerX),
      y: px(148),
      w: px(headerWidth),
      h: px(22),
      color: THEME.textSecondary,
      text_size: font('micro'),
      align_h: align.CENTER_H,
      align_v: align.CENTER_V,
      text_style: text_style.NONE,
      text: supersetContext.nextExerciseName
        ? `Next: ${truncate(supersetContext.nextExerciseName, 28)}`
        : 'Last set',
    });
  }

  // Steppers
  const weightDisplay = rowYs.weight === undefined ? null : weightStepperDisplay(set?.weight, set?.unit || view.unit,
    plateLabelForSet(view, set, loadingEquipment, isResting),
    normalizeWorkoutDisplaySettings(accountSettings).showPlateBreakdown);
  if (weightDisplay) renderStepper({
    key: 'weight',
    y: px(rowYs.weight),
    height: controls.rowHeight,
    label: weightDisplay.label,
    value: weightDisplay.value,
    valueColor: (hasPurpleBezel && pending?.changes.weight) ? THEME.primaryLight : THEME.textPrimary,
    onMinus: () => {
      adjustSet('adjustWeight', -1);
      refreshActiveSetControls();
    },
    onPlus: () => {
      adjustSet('adjustWeight', 1);
      refreshActiveSetControls();
    },
  });

  if (rowYs.reps !== undefined) renderStepper({
    key: 'reps',
    y: px(rowYs.reps),
    height: controls.rowHeight,
    label: 'REPS',
    value: formatEditableSetValue(set?.reps, set?.isAmrap),
    valueColor: (hasPurpleBezel && pending?.changes.reps) ? THEME.primaryLight : THEME.textPrimary,
    onMinus: () => {
      adjustSet('adjustReps', -1);
      refreshActiveSetControls();
    },
    onPlus: () => {
      adjustSet('adjustReps', 1);
      refreshActiveSetControls();
    },
  });

  if (rowYs.rpe !== undefined) {
    renderStepper({
      key: 'rpe',
      y: px(rowYs.rpe),
      height: controls.rowHeight,
      label: 'RPE',
      value: formatEditableSetValue(set?.rpe, set?.logRpe),
      valueColor: (hasPurpleBezel && pending?.changes.rpe) ? THEME.primaryLight : THEME.textPrimary,
      onMinus: () => {
        adjustSet('adjustRpe', -0.5);
        refreshActiveSetControls();
      },
      onPlus: () => {
        adjustSet('adjustRpe', 0.5);
        refreshActiveSetControls();
      },
    });
  }

  // Action button
  const actionText = view.timedSet?.phase === 'REST' ? 'Armed'
    : isResting ? (view.rest ? `> Start set ${formatSeconds(view.rest.remaining)}` : '> Start set')
    : view.timedSet ? (set.isUnilateral ? 'Start left' : 'Start set') : 'Done';

  addLiveButton('actionButton', {
    x: px(ACTIVE_SET_ACTION_LAYOUT.x),
    y: px(controls.actionY),
    w: px(ACTIVE_SET_ACTION_LAYOUT.width),
    h: px(controls.actionHeight),
    radius: px(controls.actionHeight / 2),
    normal_color: isResting ? restStatusColor(view.rest) : THEME.success,
    press_color: isResting ? darkenColor(restStatusColor(view.rest), 0.75) : 0x1c9c6d,
    color: isResting ? THEME.bg : 0x00281c,
    text: actionText,
    text_size: font('button'),
    diagnosticAction: isResting || view.timedSet ? 'START_SET' : 'COMPLETE_SET',
    click_func: () => {
      // The steppers change the set without a redraw: complete it with the values on screen now.
      const shown = workoutController.view();
      const set = (isResting && shown.pending ? shown.pending.set : null) || shown.currentSet;
      if (!isResting && shown.timedSet) {
        const reason = checkRequiredPhoneInput(set);
        if (reason) { phoneRequiredReason = reason; controllerUiDirty = true; return; }
        timedTargetAlerted = false;
        workoutController.startTimedSet();
        controllerUiDirty = true;
        return;
      }
      if (isResting) {
        const reason = shown.timedSet && checkRequiredPhoneInput(set);
        if (reason) { phoneRequiredReason = reason; controllerUiDirty = true; return; }
        restAlertTracker.reset();
        stopVibration();
        if (shown.timedSet) workoutController.startTimedSet();
        else workoutController.nextSet();
        memoryProbe.probe('rest-end');
        controllerUiDirty = true;
        return;
      }

      const phoneReason = checkRequiredPhoneInput(set);
      if (phoneReason) {
        phoneRequiredReason = phoneReason;
        controllerUiDirty = true;
        return;
      }

      phoneRequiredReason = null;
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.SET_TAP);
      workoutController.completeSet({
        repsLeft: set?.isUnilateral ? set.reps : null,
      });
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.SET_SAVED);
      if (workoutDiagnostics.isEnabled()) memoryProbe.probe(`set${workoutController.getWorkoutSetWrites().length}`);
      syncCompletedSets();
      if (workoutController.state() === SESSION_STATES.FINISHED) {
        submitWorkout();
      }
    },
  });
}

function renderPreparationImage(apiImageUrl, { fromFlashOnly = false } = {}) {
  // Returns whether the image owns the header corner. Prepare keeps it while the image loads, so Skip does
  // not jump; the set screen draws only an image already in flash and never asks the phone.
  if (!normalizeExerciseImages(accountSettings?.exerciseImages)) return false;
  if (!memoryGovernor.allowsImageDecode() || watchOptions.imagesInPrepare === 'false') return false;
  const imageUrl = exerciseDisplayImageUrl(apiImageUrl);
  if (!imageUrl) return false;
  if (!fromFlashOnly) {
    preparationImageUrl = imageUrl;
    exerciseImages?.load(imageUrl);
  }
  const image = exerciseImages?.get(imageUrl);
  if (image?.status === 'unavailable') return false;
  if (fromFlashOnly && image?.status !== 'ready') return false;
  if (image?.status === 'ready') {
    const tile = ACTIVE_SET_IMAGE_TILE;
    addWidget(widget.FILL_RECT, {
      x: px(tile.x),
      y: px(tile.y),
      w: px(tile.w),
      h: px(tile.h),
      radius: px(12),
      color: 0xffffff,
    });
    addWidget(widget.IMG, {
      x: px(tile.inner.x), y: px(tile.inner.y), w: px(tile.inner.w), h: px(tile.inner.h), src: image.src,
      auto_scale: true, auto_scale_obj_fit: false,
    });
  }
  return true;
}

function openWorkoutTimerControls() {
  isWorkoutTimerControlsOpen = true;
  controllerUiDirty = true;
  scheduleRenderUI();
}

function closeWorkoutTimerControls() {
  isWorkoutTimerControlsOpen = false;
  controllerUiDirty = true;
  scheduleRenderUI();
}

function renderWorkoutTimerControlsModal(view) {
  const layout = WORKOUT_TIMER_MODAL_LAYOUT;
  const isPaused = view.isWorkoutPaused;
  const stateText = view.isNativeWorkoutPaused && !view.isManualWorkoutPaused
    ? 'Zepp paused'
    : (isPaused ? 'Paused' : 'Running');

  addWidget(widget.FILL_RECT, {
    x: px(layout.panelX),
    y: px(layout.panelY),
    w: px(layout.panelWidth),
    h: px(layout.panelHeight),
    radius: px(layout.panelRadius),
    color: THEME.card,
  });
  addWidget(widget.TEXT, {
    x: px(layout.contentX),
    y: px(layout.titleY),
    w: px(layout.contentWidth),
    h: px(34),
    color: THEME.textPrimary,
    text_size: font('title'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: 'Workout timer',
  });
  addLiveLabel('workoutTimerModalState', {
    x: px(layout.contentX),
    y: px(layout.stateY),
    w: px(layout.contentWidth),
    h: px(28),
    color: isPaused ? THEME.yellow : THEME.textSecondary,
    text_size: font('body'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: stateText,
  });
  addLiveLabel('workoutTimerModalValue', {
    x: px(layout.contentX),
    y: px(layout.valueY),
    w: px(layout.contentWidth),
    h: px(layout.valueHeight),
    color: isPaused ? THEME.yellow : THEME.primaryPale,
    text_size: font('timer'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: formatSeconds(view.elapsedSeconds),
  });
  addLiveButton('workoutTimerModalPause', {
    x: px(layout.pauseX),
    y: px(layout.pauseY),
    w: px(layout.pauseWidth),
    h: px(layout.pauseHeight),
    radius: px(layout.pauseHeight / 2),
    normal_color: view.isWorkoutPaused ? THEME.yellow : THEME.primary,
    press_color: view.isWorkoutPaused ? THEME.yellow : THEME.primaryDark,
    color: view.isWorkoutPaused ? 0x000000 : THEME.textPrimary,
    text: view.isWorkoutPaused ? 'Resume' : 'Pause',
    text_size: font('button'),
    diagnosticAction: view.isWorkoutPaused ? 'RESUME' : 'PAUSE',
    click_func: () => {
      // Resume also clears an inferred Zepp pause so a missed native resume never traps the lifter.
      if (workoutController.isWorkoutPaused()) workoutController.forceResumeWorkout();
      else workoutController.pauseWorkout();
    },
  });
  addLiveButton('workoutTimerModalClose', {
    x: px(layout.closeX),
    y: px(layout.closeY),
    w: px(layout.closeWidth),
    h: px(layout.closeHeight),
    radius: px(layout.closeHeight / 2),
    normal_color: THEME.cardActive,
    press_color: THEME.card,
    color: THEME.textPrimary,
    text: 'Close',
    text_size: font('caption'),
    click_func: closeWorkoutTimerControls,
  });
}

function canOpenSyncDetails() {
  if (isEditLastSetOpen || isNotesModalOpen || isWorkoutTimerControlsOpen) return false;
  const state = workoutController?.state();
  return state === SESSION_STATES.ACTIVE_SET || state === SESSION_STATES.REST ||
    state === SESSION_STATES.FINISHED;
}

function openSyncDetailsModal() {
  if (isTearingDown || isPaused) return;
  if (!canOpenSyncDetails()) return;
  if (isSyncDetailsOpen) {
    closeSyncDetailsModal();
    return;
  }
  isSyncDetailsOpen = true;
  lastSetEditError = null;
  controllerUiDirty = true;
  scheduleRenderUI();
}

function closeSyncDetailsModal() {
  if (isTearingDown || isPaused) return;
  isSyncDetailsOpen = false;
  controllerUiDirty = true;
  scheduleRenderUI();
}

function startEditLastSet() {
  if (isTearingDown || isPaused) return;
  const draftResult = workoutController?.createLastSetDraft?.();
  if (!draftResult || !draftResult.success || !draftResult.draft) {
    lastSetEditError = draftResult?.reason || 'Cannot edit this set.';
    scheduleRenderUI();
    return;
  }
  lastSetEditError = null;
  lastSetDraft = draftResult.draft;
  isSyncDetailsOpen = false;
  isEditLastSetOpen = true;
  controllerUiDirty = true;
  scheduleRenderUI();
}

function cancelEditLastSet() {
  if (isTearingDown || isPaused) return;
  isEditLastSetOpen = false;
  lastSetDraft = null;
  lastSetEditError = null;
  controllerUiDirty = true;
  scheduleRenderUI();
}

function saveEditLastSet() {
  if (isTearingDown || isPaused) return;
  const result = workoutController?.saveLastSetCorrection?.(lastSetDraft);
  if (!result?.success) {
    lastSetEditError = result?.reason || 'Could not save. Try again.';
    controllerUiDirty = true;
    scheduleRenderUI();
    return;
  }
  lastSetEditError = null;
  isEditLastSetOpen = false;
  lastSetDraft = null;
  controllerUiDirty = true;
  scheduleRenderUI();
}

function renderSyncDetailsModal() {
  const layout = WORKOUT_TIMER_MODAL_LAYOUT;
  addWidget(widget.FILL_RECT, {
    x: px(layout.panelX),
    y: px(layout.panelY),
    w: px(layout.panelWidth),
    h: px(layout.panelHeight),
    radius: px(layout.panelRadius),
    color: THEME.card,
  });

  addWidget(widget.TEXT, {
    x: px(layout.contentX),
    y: px(layout.titleY),
    w: px(layout.contentWidth),
    h: px(34),
    color: THEME.textPrimary,
    text_size: font('title'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: 'Sync status',
  });

  const sync = workoutController?.sync() || {};
  const writes = workoutController?.getWorkoutSetWrites?.() || [];
  const pendingCount = workoutController?.getPendingSetCount?.();
  const details = recordingDetails(sync, {
    completedCount: writes.length,
    pendingCount,
    conflictCode: workoutController?.status?.().detail,
  });
  const needsPhoneUpdate = workoutController?.status?.().detail === PHONE_UPDATE_REQUIRED_CODE;

  const statusColor = (details.statusLabel === 'Conflict' || details.statusLabel === 'Recovery')
    ? THEME.yellow
    : (details.statusLabel === 'Synced' ? THEME.success : THEME.textPrimary);

  addWidget(widget.TEXT, {
    x: px(layout.contentX),
    y: px(layout.stateY),
    w: px(layout.contentWidth),
    h: px(28),
    color: statusColor,
    text_size: font('body'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: details.statusLabel || 'On watch',
  });

  addWidget(widget.TEXT, {
    x: px(layout.contentX),
    y: px(layout.valueY),
    w: px(layout.contentWidth),
    h: px(110),
    color: THEME.textSecondary,
    text_size: font('caption'),
    align_h: align.CENTER_H,
    align_v: align.TOP,
    text_style: text_style.WRAP,
    text: lastSetEditError || (needsPhoneUpdate ? `${PHONE_UPDATE_REQUIRED_MESSAGE}. Sets stay on watch.` : details.description),
  });

  const canEdit = workoutController?.canCorrectLastSet?.() || { allowed: false, reason: 'Unavailable' };
  if (canEdit.allowed) {
    addWidget(widget.BUTTON, {
      x: px(layout.pauseX),
      y: px(layout.pauseY),
      w: px(layout.pauseWidth),
      h: px(layout.pauseHeight),
      radius: px(layout.pauseHeight / 2),
      normal_color: THEME.primary,
      press_color: THEME.primaryDeep,
      color: THEME.textPrimary,
      text: 'Edit last set',
      text_size: font('button'),
      click_func: startEditLastSet,
    });
  } else {
    addWidget(widget.BUTTON, {
      x: px(layout.pauseX),
      y: px(layout.pauseY),
      w: px(layout.pauseWidth),
      h: px(layout.pauseHeight),
      radius: px(layout.pauseHeight / 2),
      normal_color: THEME.cardActive,
      press_color: THEME.cardActive,
      color: THEME.textSecondary,
      text: canEdit.reason ? `No edit: ${canEdit.reason}` : 'Cannot edit last set',
      text_size: font('micro'),
    });
  }

  addWidget(widget.BUTTON, {
    x: px(layout.closeX),
    y: px(layout.closeY),
    w: px(layout.closeWidth),
    h: px(layout.closeHeight),
    radius: px(layout.closeHeight / 2),
    normal_color: THEME.cardActive,
    press_color: THEME.card,
    color: THEME.textPrimary,
    text: 'Close',
    text_size: font('caption'),
    click_func: closeSyncDetailsModal,
  });
}

function renderEditLastSetScreen() {
  const draft = lastSetDraft;
  if (!draft) return;
  const layout = SET_CORRECTION_LAYOUT;

  addWidget(widget.BUTTON, {
    x: px(layout.titleX),
    y: px(layout.titleY),
    w: px(layout.titleWidth),
    h: px(layout.titleHeight),
    radius: px(1),
    normal_color: THEME.bg,
    press_color: THEME.bg,
    color: THEME.primaryLight,
    text_size: font('title'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: formatMarqueeText(draft.exerciseName || 'Last set', 16),
  });

  const setLabel = `Set ${draft.setIndex}${draft.isWarmup ? ' (Warmup)' : ''}`;
  addWidget(widget.TEXT, {
    x: px(layout.setX),
    y: px(layout.setY),
    w: px(layout.setWidth),
    h: px(layout.setHeight),
    color: THEME.textSecondary,
    text_size: font('body'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.NONE,
    text: setLabel,
  });

  const step = draft.step;
  renderStepper({
    key: 'edit-weight',
    y: px(layout.weightY),
    height: layout.rowHeight,
    label: draft.unit.toUpperCase(),
    value: draft.weight === null ? '-' : String(draft.weight),
    onMinus: () => {
      draft.weight = Math.max(draft.minWeight, Math.round((draft.weight - step) * 100) / 100);
      scheduleRenderUI();
    },
    onPlus: () => {
      draft.weight = Math.max(draft.minWeight, Math.round((draft.weight + step) * 100) / 100);
      scheduleRenderUI();
    },
  });

  renderStepper({
    key: 'edit-reps',
    y: px(layout.repsY),
    height: layout.rowHeight,
    label: 'REPS',
    value: String(draft.reps),
    onMinus: () => {
      draft.reps = Math.max(0, Math.round(draft.reps - 1));
      scheduleRenderUI();
    },
    onPlus: () => {
      draft.reps = Math.max(0, Math.round(draft.reps + 1));
      scheduleRenderUI();
    },
  });

  addWidget(widget.BUTTON, {
    x: px(layout.cancelX),
    y: px(layout.actionY),
    w: px(layout.actionWidth),
    h: px(layout.actionHeight),
    radius: px(layout.actionHeight / 2),
    normal_color: THEME.card,
    press_color: THEME.cardActive,
    color: THEME.textPrimary,
    text: 'Cancel',
    text_size: font('button'),
    click_func: cancelEditLastSet,
  });

  addWidget(widget.BUTTON, {
    x: px(layout.saveX),
    y: px(layout.actionY),
    w: px(layout.actionWidth),
    h: px(layout.actionHeight),
    radius: px(layout.actionHeight / 2),
    normal_color: THEME.primary,
    press_color: THEME.primaryDeep,
    color: THEME.textPrimary,
    text: 'Save',
    text_size: font('button'),
    click_func: saveEditLastSet,
  });
  if (lastSetEditError) {
    addWidget(widget.TEXT, {
      x: px(layout.errorX), y: px(layout.errorY),
      w: px(layout.errorWidth), h: px(layout.errorHeight),
      color: THEME.error, text_size: font('micro'),
      align_h: align.CENTER_H, align_v: align.TOP,
      text_style: text_style.WRAP, text: lastSetEditError,
    });
  }

}

function renderOverviewScreen(view) {
  renderTopBar(view, () => {
    isOverviewOpen = false;
    scheduleRenderUI();
  });

  const all = view.overviewExercises || [];
  const imagesEnabled = normalizeExerciseImages(accountSettings?.exerciseImages)
    && memoryGovernor.allowsImageDecode() && watchOptions.imagesInList !== 'false';
  const totalPages = Math.max(1, Math.ceil(all.length / OVERVIEW_PAGE_SIZE));
  if (overviewPage >= totalPages) overviewPage = totalPages - 1;
  if (overviewPage < 0) overviewPage = 0;

  const start = overviewPage * OVERVIEW_PAGE_SIZE;
  let rowY = 94;

  all.slice(start, start + OVERVIEW_PAGE_SIZE).forEach((ex, i) => {
    const idx = start + i;
    const currentTargetIndex = view.state === SESSION_STATES.REST
      ? (view.pending?.exerciseIndex ?? view.currentExerciseIndex)
      : view.currentExerciseIndex;
    const isCurrent = idx === currentTargetIndex;
    let showsImage = imagesEnabled && Boolean(ex.imageUrl);
    let image = null;
    const lines = formatOverviewExerciseLines(ex);
    const ssColor = ex.supersetGroup ? supersetColor(ex.supersetGroup) : null;

    if (showsImage) {
      exerciseImages?.load(ex.imageUrl);
      image = exerciseImages?.get(ex.imageUrl);
      if (image?.status === 'unavailable') showsImage = false;
    }
    if (showsImage) {
      addWidget(widget.FILL_RECT, {
        x: px(64), y: px(rowY), w: px(352), h: px(68), radius: px(14),
        color: isCurrent ? THEME.primaryDark : THEME.card,
      });
      if (image?.status === 'ready') {
        addWidget(widget.FILL_RECT, {
          x: px(70),
          y: px(rowY + 6),
          w: px(56),
          h: px(56),
          radius: px(10),
          color: 0xffffff,
        });
        addWidget(widget.IMG, {
          x: px(73), y: px(rowY + 9), w: px(50), h: px(50), src: image.src,
          auto_scale: true, auto_scale_obj_fit: false,
        });
      }
    }

    const buttonX = showsImage ? 132 : 64;
    const buttonW = showsImage ? 284 : 352;
    addWidget(widget.BUTTON, {
      x: px(buttonX),
      y: px(rowY),
      w: px(buttonW),
      h: px(68),
      radius: px(14),
      normal_color: isCurrent ? THEME.primaryDark : THEME.card,
      press_color: THEME.cardActive,
      text: '',
      diagnosticAction: 'SELECT_EXERCISE',
      click_func: () => {
        workoutController.selectExercise(idx);
        isOverviewOpen = false;
        scheduleRenderUI();
      },
    });
    for (const [text, offset, color] of [
      [lines.title, 3, ssColor || (isCurrent ? THEME.primaryPale : THEME.textPrimary)],
      [lines.prescription, 35, THEME.textSecondary],
    ]) {
      const label = addWidget(widget.TEXT, {
        x: px(buttonX + 12), y: px(rowY + offset), w: px(buttonW - 24), h: px(29),
        color, text_size: font('caption'), align_h: align.LEFT, align_v: align.CENTER_V,
        text_style: text_style.NONE, text,
      });
      label.setEnable(false);
    }
    rowY += 74;
  });

  const actionY = px(324);

  addWidget(widget.BUTTON, {
    x: px(64),
    y: actionY,
    w: px(108),
    h: px(60),
    radius: px(30),
    normal_color: THEME.card,
    press_color: THEME.cardActive,
    text: 'Sync',
    text_size: font('button'),
    click_func: () => {
      const previousWarning = syncWarning;
      lifterRequestedSync = true;
      const refresh = workoutController.requestRefresh();
      lifterRequestedSync = false;
      refresh
        .then((changed) => {
          updateSyncWarning();
          if (changed || previousWarning !== syncWarning) scheduleRenderUI();
        })
        .catch(handlePollFailure);
    },
  });

  addWidget(widget.BUTTON, {
    x: px(186),
    y: actionY,
    w: px(108),
    h: px(60),
    radius: px(30),
    normal_color: THEME.primary,
    press_color: THEME.primaryDeep,
    text: 'Finish',
    text_size: font('button'),
    diagnosticAction: 'FINISH_WORKOUT',
    click_func: () => {
      isOverviewOpen = false;
      workoutController.finishWorkout();
      submitWorkout();
    },
  });

  addWidget(widget.BUTTON, {
    x: px(308),
    y: actionY,
    w: px(108),
    h: px(60),
    radius: px(30),
    normal_color: 0x3a1a1a,
    press_color: 0x551111,
    color: THEME.error,
    text: 'Discard',
    text_size: font('button'),
    diagnosticAction: 'DISCARD_WORKOUT',
    click_func: () => {
      isOverviewOpen = false;
      handleDiscardWorkout();
    },
  });

  if (totalPages > 1) {
    addWidget(widget.BUTTON, {
      x: px(160),
      y: px(396),
      w: px(62),
      h: px(44),
      radius: px(22),
      normal_color: THEME.primaryDark,
      press_color: THEME.cardActive,
      text: '<',
      text_size: font('button'),
      click_func: () => {
        overviewPage = (overviewPage - 1 + totalPages) % totalPages;
        scheduleRenderUI();
      },
    });

    addWidget(widget.TEXT, {
      x: px(228),
      y: px(396),
      w: px(60),
      h: px(44),
      color: THEME.textSecondary,
      text_size: font('micro'),
      align_h: align.CENTER_H,
      align_v: align.CENTER_V,
      text_style: text_style.NONE,
      text: `${overviewPage + 1}/${totalPages}`,
    });

    addWidget(widget.BUTTON, {
      x: px(294),
      y: px(396),
      w: px(62),
      h: px(44),
      radius: px(22),
      normal_color: THEME.primaryDark,
      press_color: THEME.cardActive,
      text: '>',
      text_size: font('button'),
      click_func: () => {
        overviewPage = (overviewPage + 1) % totalPages;
        scheduleRenderUI();
      },
    });
  }
}

function updateNotesImage() {
  if (!isNotesModalOpen) return;
  const enabled = normalizeExerciseImages(accountSettings?.exerciseImages)
    && memoryGovernor.allowsImageDecode() && watchOptions.imagesInInfo !== 'false';
  const image = enabled ? exerciseImages?.get(activeNotesImageUrl) : null;
  const pages = exerciseInfoPages(activeNotesContent, enabled, activeNotesImageUrl, image?.status);
  const imagePage = Boolean(pages[notesPage]?.image && notesPage === 0 && image?.status === 'ready');
  notesImageWidget?.setProperty(prop.VISIBLE, false);
  updateLiveWidget('modal-subtitle', {
    y: px(imagePage ? -999 : INFO_TEXT_LAYOUT.subtitleY),
    h: px(imagePage ? 0 : INFO_TEXT_LAYOUT.subtitleH),
    text: pages[notesPage]?.subtitle && !imagePage ? pages[notesPage].subtitle : '',
  });
  updateLiveWidget('modal-content', {
    y: px(imagePage ? -999 : INFO_TEXT_LAYOUT.bodyY),
    h: px(imagePage ? 0 : INFO_TEXT_LAYOUT.bodyH),
    text: pages[notesPage]?.body && !imagePage ? pages[notesPage].body : '',
  });
  if (!imagePage) return;
  if (!notesImageWidget) notesImageWidget = addWidget(widget.IMG, {
    x: px(INFO_TEXT_LAYOUT.image.x), y: px(INFO_TEXT_LAYOUT.image.y),
    w: px(INFO_TEXT_LAYOUT.image.w), h: px(INFO_TEXT_LAYOUT.image.h),
    src: image.src, auto_scale: true, auto_scale_obj_fit: false,
  });
  notesImageWidget.setProperty(prop.VISIBLE, true);
}

function currentNotesPages() {
  const enabled = normalizeExerciseImages(accountSettings?.exerciseImages)
    && memoryGovernor.allowsImageDecode() && watchOptions.imagesInInfo !== 'false';
  return exerciseInfoPages(activeNotesContent, enabled,
    activeNotesImageUrl, enabled ? exerciseImages?.get(activeNotesImageUrl)?.status : 'unavailable');
}

function moveNotesPage(delta) {
  const pages = currentNotesPages();
  notesPage = (notesPage + delta + pages.length) % pages.length;
  updateLiveWidget('modal-subtitle', { text: pages[notesPage]?.subtitle || '' });
  updateLiveWidget('modal-content', { text: pages[notesPage]?.body || '' });
  updateLiveWidget('modal-page', { text: `${notesPage + 1}/${pages.length}` });
  updateNotesImage();
  redraw();
}

function renderNotesScreen() {
  notesImageWidget = null;
  const pages = currentNotesPages();
  const hasImage = Boolean(pages[0]?.image);
  // Reconcile during render so image arrivals while paused preserve the reading position.
  if (hasImage !== notesModalHasImage) {
    notesPage = Math.max(0, notesPage + (hasImage ? 1 : -1));
    notesModalHasImage = hasImage;
  }
  const totalPages = pages.length;
  if (notesPage >= totalPages) notesPage = totalPages - 1;
  if (notesPage < 0) notesPage = 0;

  renderTitle(activeNotesTitle || 'Notes');

  addWidget(widget.FILL_RECT, {
    x: px(WORKOUT_INFO_PANEL.x),
    y: px(WORKOUT_INFO_PANEL.y),
    w: px(WORKOUT_INFO_PANEL.w),
    h: px(WORKOUT_INFO_PANEL.h),
    radius: px(WORKOUT_INFO_PANEL.radius),
    color: THEME.card,
  });

  addLiveLabel('modal-subtitle', {
    x: px(66),
    y: px(INFO_TEXT_LAYOUT.subtitleY),
    w: px(348),
    h: px(INFO_TEXT_LAYOUT.subtitleH),
    normal_color: THEME.card,
    press_color: THEME.card,
    color: THEME.textPrimary,
    text_size: font('body'),
    align_h: align.CENTER_H,
    align_v: align.TOP,
    text_style: text_style.NONE,
    text: pages[notesPage]?.subtitle || '',
  });

  addLiveLabel('modal-content', {
    x: px(66),
    y: px(INFO_TEXT_LAYOUT.bodyY),
    w: px(348),
    h: px(INFO_TEXT_LAYOUT.bodyH),
    normal_color: THEME.card,
    press_color: THEME.card,
    color: THEME.textSecondary,
    text_size: font('caption'),
    align_h: align.CENTER_H,
    align_v: align.TOP,
    text_style: text_style.WRAP,
    text: pages[notesPage]?.body || '',
  });

  updateNotesImage();
  if (totalPages > 1) {
    addWidget(widget.BUTTON, {
      x: px(INFO_NAV.previous.x),
      y: px(348),
      w: px(INFO_NAV.previous.w),
      h: px(54),
      radius: px(27),
      normal_color: THEME.cardActive,
      press_color: THEME.card,
      text: '<',
      text_size: font('button'),
      click_func: () => moveNotesPage(-1),
    });

    addLiveLabel('modal-page', {
      x: px(INFO_NAV.page.x),
      y: px(348),
      w: px(INFO_NAV.page.w),
      h: px(54),
      color: THEME.textSecondary,
      text_size: font('micro'),
      align_h: align.CENTER_H,
      align_v: align.CENTER_V,
      text_style: text_style.NONE,
      text: `${notesPage + 1}/${totalPages}`,
    });

    addWidget(widget.BUTTON, {
      x: px(INFO_NAV.next.x),
      y: px(348),
      w: px(INFO_NAV.next.w),
      h: px(54),
      radius: px(27),
      normal_color: THEME.cardActive,
      press_color: THEME.card,
      text: '>',
      text_size: font('button'),
      click_func: () => moveNotesPage(1),
    });

    addWidget(widget.BUTTON, {
      x: px(INFO_NAV.close.x),
      y: px(348),
      w: px(INFO_NAV.close.w),
      h: px(54),
      radius: px(27),
      normal_color: THEME.primary,
      press_color: THEME.primaryDeep,
      text: 'Close',
      text_size: font('button'),
      click_func: closeNotes,
    });
  } else {
    addWidget(widget.BUTTON, {
      x: px(INFO_NAV.singleClose.x),
      y: px(348),
      w: px(INFO_NAV.singleClose.w),
      h: px(56),
      radius: px(28),
      normal_color: THEME.primary,
      press_color: THEME.primaryDeep,
      text: 'Close',
      text_size: font('button'),
      click_func: closeNotes,
    });
  }
}

function renderPhoneRequiredModal() {
  renderTitle('Phone input needed', THEME.orange);

  addWidget(widget.FILL_RECT, {
    x: px(50),
    y: px(100),
    w: px(380),
    h: px(210),
    radius: px(20),
    color: THEME.card,
  });

  addWidget(widget.TEXT, {
    x: px(68),
    y: px(120),
    w: px(344),
    h: px(170),
    color: THEME.textSecondary,
    text_size: font('body'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.WRAP,
    text: phoneRequiredReason || 'This set requires input in the Liftosaur app on your phone.',
  });

  addWidget(widget.BUTTON, {
    x: px(140),
    y: px(330),
    w: px(200),
    h: px(64),
    radius: px(32),
    normal_color: THEME.primary,
    press_color: THEME.primaryDeep,
    text: 'Dismiss',
    text_size: font('button'),
    click_func: () => {
      phoneRequiredReason = null;
      scheduleRenderUI();
    },
  });
}

function renderDiscardConfirmation() {
  renderTitle('Discard local workout?', THEME.error);
  renderSubtitle('Unsynced sets cannot be recovered.', { isError: true });

  addWidget(widget.BUTTON, {
    x: px(64),
    y: px(300),
    w: px(170),
    h: px(64),
    radius: px(32),
    normal_color: THEME.card,
    press_color: THEME.cardActive,
    text: 'Keep local',
    text_size: font('button'),
    click_func: () => {
      discardConfirmationRequested = false;
      scheduleRenderUI();
    },
  });

  addWidget(widget.BUTTON, {
    x: px(246),
    y: px(300),
    w: px(170),
    h: px(64),
    radius: px(32),
    normal_color: 0x3a1a1a,
    press_color: 0x551111,
    color: THEME.error,
    text: 'Discard',
    text_size: font('button'),
    diagnosticAction: 'DISCARD_WORKOUT',
    click_func: () => {
      discardConfirmationRequested = false;
      returnAfterDiscard();
    },
  });
}

function renderFinishSwipeHint() {
  // A text widget leaves the native Workout swipe entirely in Zepp's control.
  const props = LAYOUT.fit({
    x: px(-1), y: px(348), w: px(60), h: px(58),
    color: THEME.primaryPale, text_size: font('timer'),
    align_h: align.CENTER_H, align_v: align.CENTER_V,
    text_style: text_style.NONE, text: '>>',
  });
  liveWidgets.finishSwipe = { widget: addRawWidget(widget.TEXT, props), props };
  updateFinishSwipeHint();
}

function updateFinishSwipeHint(now = Date.now()) {
  if (!liveWidgets.finishSwipe) return;
  updateLiveWidget('finishSwipe', { x: LAYOUT.fit({ x: px(130 + (Math.floor(now / 1000) % 3) * 80) }).x });
}

function renderFinishedScreen(view) {
  renderTitle('Workout complete', THEME.success);
  renderSubtitle(truncate(view.dayName || '', 30));

  addWidget(widget.FILL_RECT, {
    x: px(62),
    y: px(104),
    w: px(356),
    h: px(140),
    radius: px(20),
    color: THEME.card,
  });

  addWidget(widget.TEXT, {
    x: px(78),
    y: px(116),
    w: px(324),
    h: px(116),
    color: THEME.textPrimary,
    text_size: font('title'),
    align_h: align.CENTER_H,
    align_v: align.TOP,
    text_style: text_style.WRAP,
    text: `${view.totalCompletedSetsCount} sets | ${formatSeconds(view.elapsedSeconds)}\nVolume ${Math.round(
      view.totalVolume
    )} ${view.unit}`,
  });

  const status = finishState || { status: 'IDLE', message: '' };
  const isSending = status.status === 'SENDING';
  const isSaved = status.status === 'SAVED';
  const isFailed = status.status === 'FAILED';

  const statusColor = isSaved
    ? THEME.success
    : isSending
      ? THEME.textSecondary
      : THEME.error;

  const displayMessage = isSaved
    ? 'Liftosaur saved.\nSwipe right, then finish\nthe native Zepp workout.'
    : (status.message || (isSending ? 'Saving to Liftosaur...' : ''));

  addWidget(widget.TEXT, {
    x: px(60),
    y: px(254),
    w: px(360),
    h: px(76),
    color: statusColor,
    text_size: font('caption'),
    align_h: align.CENTER_H,
    align_v: align.TOP,
    text_style: text_style.WRAP,
    text: displayMessage,
  });

  if (!isSending) {
    if (isSaved) {
      renderFinishSwipeHint();
    } else if (isFailed) {
      addWidget(widget.BUTTON, {
        x: px(78),
        y: px(340),
        w: px(150),
        h: px(66),
        radius: px(33),
        normal_color: THEME.card,
        press_color: THEME.cardActive,
        color: THEME.error,
        text: 'Discard',
        text_size: font('button'),
        diagnosticAction: 'DISCARD_WORKOUT',
        click_func: handleDiscardWorkout,
      });

      addWidget(widget.BUTTON, {
        x: px(240),
        y: px(340),
        w: px(162),
        h: px(66),
        radius: px(33),
        normal_color: THEME.primary,
        press_color: THEME.primaryDeep,
        text: 'Retry',
        text_size: font('button'),
        click_func: submitWorkout,
      });
    }
  }
}

function renderConflictScreen() {
  const sync = workoutController.sync();
  renderTitle('Sync conflict', THEME.orange);
  renderSubtitle(syncWarning || 'Another workout is active in Liftosaur', { isError: true });

  addWidget(widget.TEXT, {
    x: px(72),
    y: px(120),
    w: px(336),
    h: px(120),
    color: THEME.textSecondary,
    text_size: font('body'),
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.WRAP,
    text: sync.remoteMissing
      ? 'The shared workout is no longer active on phone. Return home or adopt remote workout.'
      : 'Continue phone workout here, or resolve conflict on phone and retry.',
  });

  addWidget(widget.BUTTON, {
    x: px(90),
    y: px(260),
    w: px(300),
    h: px(64),
    radius: px(32),
    normal_color: THEME.primary,
    press_color: THEME.primaryDeep,
    text: sync.remoteMissing ? 'Discard local' : 'Use phone workout',
    text_size: font('button'),
    click_func: sync.remoteMissing
      ? () => {
          discardConfirmationRequested = true;
          scheduleRenderUI();
        }
      : adoptCurrentWorkout,
  });

  addWidget(widget.BUTTON, {
    x: px(90),
    y: px(336),
    w: px(300),
    h: px(58),
    radius: px(29),
    normal_color: THEME.card,
    press_color: THEME.cardActive,
    text: 'Retry sync',
    text_size: font('button'),
    click_func: () => {
      workoutController.updateSync({ conflict: false });
      syncWarning = null;
      workoutController.ensureStarted().then(
        () => scheduleRenderUI(),
        () => scheduleRenderUI(),
      );
    },
  });
}

function handleExerciseImageChange(_imageUrl, status, failure, origin) {
  if (isTearingDown) return;
  if (status === 'ready' || status === 'unavailable') {
    if (status === 'ready') workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.IMAGE_READY);
    else workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.IMAGE_UNAVAILABLE, { image: failure?.reason, httpStatus: failure?.httpStatus });
  }
  // A preloaded image no screen asked for waits in flash for the screen that draws it: no redraw now.
  if (origin?.preload) return;
  if (isPaused || !hasBuilt) {
    controllerUiDirty = true;
    return;
  }
  if (isNotesModalOpen) {
    if (!_imageUrl || _imageUrl === activeNotesImageUrl) {
      const hasImageNow = Boolean(currentNotesPages()[0]?.image);
      if (hasImageNow !== notesModalHasImage) {
        renderUI();
        return;
      }
      if (status === 'unavailable') { renderUI(); return; }
    }
    updateNotesImage();
    redraw();
    return;
  }
  if ((status === 'ready' || status === 'unavailable') && (workoutController?.state() === SESSION_STATES.READY || isOverviewOpen)) {
    renderUI();
    return;
  }
  if (preparationImageUrl === _imageUrl && (status === 'ready' || status === 'unavailable')) {
    renderUI();
    return;
  }
  redraw();
}

function renderUI() {
  if (isTearingDown || !hasBuilt) return;
  if (isPaused) {
    controllerUiDirty = true;
    return;
  }
  if (isDispatchingClick) {
    scheduleRenderUI();
    return;
  }
  cancelScheduledRender();
  flushStepperSave();
  releaseHeldSteppers();
  if (clockTimer) startClock();
  workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.RENDER_START);
  consumeControllerUiChange();
  preparationImageUrl = null;
  updateSyncWarning();
  // No image request starts and no arrived image is shown while the screen is drawn, nor just after.
  holdExerciseImagesWhile(exerciseImages, () => {
    const plan = canPlanScreen() ? workoutDiagnostics.trace('SCREEN', planScreen) : null;
    if (plan && updateScreenInPlace(plan)) return;
    workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.CLEAR_START);
    workoutDiagnostics.trace('CLEAR', clearWidgets);
    workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.CLEAR_END);
    workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.SCREEN_START);
    if (plan) workoutDiagnostics.trace('SCREEN', () => buildPlannedScreen(plan));
    else workoutDiagnostics.trace('SCREEN', drawScreen);
    workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.SCREEN_END);
    workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.REDRAW_START);
    workoutDiagnostics.trace('REDRAW', redraw);
    workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.REDRAW_END);
  }, UI_WORK_QUIET_MS);
  workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.RENDER_END);
}

// The workout screens a set, a rest or a sync reply redraws; modals and menus always rebuild.
function canPlanScreen() {
  return screen === EXTENSION_SCREENS.SESSION && !isEditLastSetOpen && !isSyncDetailsOpen && !isWorkoutTimerControlsOpen
    && !discardConfirmationRequested && !phoneRequiredReason && !isNotesModalOpen && !isOverviewOpen;
}

function renderLowMemoryChip() {
  addWidget(widget.BUTTON, {
    x: px(170),
    y: px(16),
    w: px(140),
    h: px(22),
    radius: px(11),
    normal_color: 0x3a1a1a,
    press_color: 0x3a1a1a,
    color: THEME.orange,
    text_size: px(16),
    text: 'Low memory',
  });
}

function drawScreen() {
  // Full-screen background
  addRawWidget(widget.FILL_RECT, { x: 0, y: 0, w: W, h: H, color: THEME.bg });
  renderClockTarget();
  renderScreen();
  if (memoryGovernor.showsLowMemoryChip()) renderLowMemoryChip();
  // Keep the transparent footer above perimeter effects and outside action targets.
  renderClock();
}

function renderScreen() {
  if (isEditLastSetOpen) {
    if (lastSetDraft) return renderEditLastSetScreen();
    isEditLastSetOpen = false;
  }
  if (isSyncDetailsOpen) return renderSyncDetailsModal();
  if (isWorkoutTimerControlsOpen) {
    const timerView = workoutController.view();
    if (timerView.state === SESSION_STATES.ACTIVE_SET || timerView.state === SESSION_STATES.REST) {
      return renderWorkoutTimerControlsModal(timerView);
    }
    isWorkoutTimerControlsOpen = false;
  }
  if (discardConfirmationRequested) return renderDiscardConfirmation();
  if (phoneRequiredReason) return renderPhoneRequiredModal();
  if (isNotesModalOpen) return renderNotesScreen();
  if (screen === EXTENSION_SCREENS.CONNECTION) return renderConnectionScreen();
  if (screen === EXTENSION_SCREENS.SETUP) return renderSetupScreen();
  if (screen === EXTENSION_SCREENS.EMPTY) return renderEmptyScreen();
  if (screen === EXTENSION_SCREENS.LOADING) return renderLoadingScreen();
  if (screen === EXTENSION_SCREENS.HOME) {
    if (isBusy) return renderLoadingScreen();
    // The day Home offers is the likeliest pick: its images reach the flash cache while the lifter
    // decides, instead of 2 to 3 s after the day opens. The image client keeps one transfer at a time.
    if (defaultWorkoutPlan?.exercises && memoryGovernor.allowsImagePreload() && watchOptions.imagePreload !== 'false') {
      exerciseImages?.preload(defaultWorkoutPlan.exercises.map((exercise) => exercise?.imageUrl));
    }
    return renderHomeScreen();
  }
  if (screen === EXTENSION_SCREENS.PROGRAMS) return renderProgramsScreen();
  if (screen === EXTENSION_SCREENS.WEEKS) return renderWeeksScreen();
  if (screen === EXTENSION_SCREENS.DAYS) {
    if (isBusy) return renderLoadingScreen();
    return renderDaysScreen();
  }

  const view = workoutController.view();
  const sync = workoutController.sync();

  if (sync.conflict) {
    return renderConflictScreen();
  }

  lastRenderedState = view.state;
  lastRenderedSecond = view.rest ? view.rest.remaining : view.elapsedSeconds;
  // The day's images fill the flash cache while the lifter is idle; a set under way or Amber+ memory stops it.
  const imagePreload = exerciseImagePreloadFor(view);
  if (imagePreload?.pause || !memoryGovernor.allowsImagePreload() || watchOptions.imagePreload === 'false') {
    exerciseImages?.pausePreload();
  } else if (imagePreload) {
    exerciseImages?.preload(imagePreload.urls);
  }

  if (view.state === SESSION_STATES.NO_PLAN) {
    screen = EXTENSION_SCREENS.PROGRAMS;
    return renderProgramsScreen();
  }
  if (view.state === SESSION_STATES.READY) return renderReadyScreen(view);
  if (isOverviewOpen && view.state !== SESSION_STATES.FINISHED) return renderOverviewScreen(view);
  if (view.timedSet && view.timedSet.phase !== 'READY' && view.timedSet.phase !== 'REST') return renderTimedSetScreen(view);
  if (view.state === SESSION_STATES.ACTIVE_SET) return renderActiveSetScreen(view);
  if (view.state === SESSION_STATES.REST) return renderActiveSetScreen(view);
  return renderFinishedScreen(view);
}

function startInitialNetworkLoad() {
  beginRequest(PHONE_CONNECTING_MESSAGE);

  // The phone answers these in parallel: chained, they cost about 2.5 s of round trips on an Active 2.
  // Settings go last because they carry the diagnostics upload, the largest message of the launch.
  const currentRequest = send(MESSAGE_TYPES.GET_WORKOUT_CURRENT);
  const nextRequest = send(MESSAGE_TYPES.GET_WORKOUT_NEXT).catch((err) => {
    logRecoverableError('[lifto-ext] next workout unavailable', err);
    return null;
  });
  // The outline is the next slowest reply, so it is asked for as soon as the list names the program.
  let outlineReply = null;
  const listRequest = send(MESSAGE_TYPES.LIST_PROGRAMS).then((listRes) => {
    const listed = listRes?.payload?.programs || [];
    const program = listed[suggestedProgramIndex(listed)];
    if (program) {
      outlineReply = send(MESSAGE_TYPES.GET_PROGRAM_OUTLINE, { programId: program.id });
      // Unused when a running workout is found instead.
      outlineReply.catch(() => {});
    }
    return listRes;
  }, (listError) => ({ listError }));

  Promise.all([loadDisplaySettings(), currentRequest])
    .then(([, currentRes]) => {
      resetConnectionRetry();
      workoutController.markAuthoritativeResponse();
      const plan = planFromReply(currentRes.payload);
      if (plan) {
        if (!plan.unit) {
          throw new Error('Workout has no unit specified');
        }
        dayPlan = plan;
        clearBrowseState();
        workoutController.loadPlan(dayPlan, {
          sync: {
            mode: 'DIRECT',
            startConfirmed: true,
            acknowledgedSetCount: workoutController.getWorkoutSetWrites().length,
            finishRequestedAt: null,
            discardRequestedAt: null,
            conflict: false,
            remoteMissing: false,
            preservedIntervals: [],
            intervalsPreservedThrough: null,
          },
          persist: true,
          serverSignature: planAdapter.signature(currentRes.payload, currentRes.payload.plan),
        });
        memoryProbe.probe('plan');
        isBusy = false;
        statusMessage = '';
        screen = EXTENSION_SCREENS.SESSION;
        renderUI();
        return;
      }

      return Promise.all([nextRequest, listRequest]).then(([nextRes, listRes]) => {
        const nextPlan = nextRes?.payload ? planFromReply(nextRes.payload) : null;
        if (nextPlan) {
          defaultWorkoutPlan = nextPlan;
          defaultWorkoutFetchedAt = Date.now();
        } else {
          defaultWorkoutPlan = null;
        }

        if (listRes?.listError) {
          // A failed list is a phone problem, not an empty account. The next workout
          // still names its program, so the home screen survives; without it the
          // failure reaches the retry path below.
          const nextProgram = programForSavedPlan(null, [], defaultWorkoutPlan);
          if (!nextProgram) throw listRes.listError;
          logRecoverableError('[lifto-ext] program list unavailable', listRes.listError);
          programs = [nextProgram];
          loadOutline(nextProgram, { nextScreen: EXTENSION_SCREENS.HOME });
          return;
        }

        programs = listRes?.payload?.programs || [];
        if (programs.length === 0) {
          isBusy = false;
          statusMessage = '';
          screen = EXTENSION_SCREENS.EMPTY;
          renderUI();
          return;
        }

        const currentIndex = suggestedProgramIndex(programs);
        // With no program marked current, the lifter who asked for it lands on the next workout's program
        // instead of browsing the list.
        const nextProgram = currentIndex === -1 && watchOptions.startOnNextWorkout === 'true' && defaultWorkoutPlan
          ? programs.find((program) => program.id === defaultWorkoutPlan.programId)
          : null;
        if (currentIndex === -1 && !nextProgram) {
          isBusy = false;
          statusMessage = '';
          screen = EXTENSION_SCREENS.PROGRAMS;
          renderUI();
          return;
        }

        loadOutline(nextProgram || programs[currentIndex], { nextScreen: EXTENSION_SCREENS.HOME, reply: nextProgram ? null : outlineReply });
      });
    })
    .catch(handleInitialLoadFailure);
}

function handleInitialLoadFailure(err) {
  if (isTemporaryPhoneError(err)) {
    isBusy = false;
    statusMessage = '';
    errorMessage = '';
    screen = EXTENSION_SCREENS.CONNECTION;
    renderUI();
    scheduleConnectionRetry();
    return;
  }
  screen = EXTENSION_SCREENS.SETUP;
  failRequest(err);
}

function resetConnectionRetry() {
  if (connectionRetryTimer) clearTimeout(connectionRetryTimer);
  connectionRetryTimer = null;
  connectionRetryAttempt = 0;
}

function scheduleConnectionRetry() {
  if (isTearingDown || isPaused || !hasBuilt) return;
  const generation = lifecycleGeneration;
  const delay = nextPhoneRetryDelay(connectionRetryAttempt);
  if (delay === null || connectionRetryTimer) return;
  connectionRetryAttempt += 1;
  connectionRetryTimer = setTimeout(() => {
    if (isTearingDown || isPaused || generation !== lifecycleGeneration) return;
    connectionRetryTimer = null;
    if (!isTearingDown && screen === EXTENSION_SCREENS.CONNECTION && !isBusy) {
      startInitialNetworkLoad();
    }
  }, delay);
}

function retryConnection() {
  // A second load in flight could land on Home after the lifter has already started a workout.
  if (isBusy) return;
  resetConnectionRetry();
  startInitialNetworkLoad();
}

function cancelDiagnosticsUpload() {
  if (diagnosticsUploadTimer) clearTimeout(diagnosticsUploadTimer);
  diagnosticsUploadTimer = null;
}

function scheduleDiagnosticsUpload(delayMs = DIAGNOSTICS_UPLOAD_DELAY_MS) {
  if (!diagnosticsUploadPending || diagnosticsUploadTimer || isTearingDown || isPaused) return;
  const generation = lifecycleGeneration;
  diagnosticsUploadTimer = setTimeout(() => {
    diagnosticsUploadTimer = null;
    if (isTearingDown || isPaused || generation !== lifecycleGeneration) return;
    sendDiagnosticsUpload();
  }, delayMs);
}

function sendDiagnosticsUpload() {
  if (phoneRequestsInFlight > 0) {
    scheduleDiagnosticsUpload(DIAGNOSTICS_UPLOAD_RETRY_MS);
    return;
  }
  const upload = workoutDiagnostics.prepareUpload();
  if (!upload.payload.diagnostics) {
    diagnosticsUploadPending = false;
    return;
  }
  send(MESSAGE_TYPES.UPLOAD_DIAGNOSTICS, capDiagnosticsUpload(upload.payload)).then(() => {
    upload.commit();
    diagnosticsUploadPending = false;
  }).catch((err) => logRecoverableError('[lifto-ext] diagnostics upload unavailable', err));
}

function loadDisplaySettings() {
  // build() starts the launch load and onResume asks again after a pause: one request serves both.
  if (displaySettingsLoad) return displaySettingsLoad.promise;
  const promise = send(MESSAGE_TYPES.GET_SETTINGS).then((settingsRes) => {
    if (isTearingDown) return accountSettings;
    const diagnosticsWereEnabled = workoutDiagnostics.isEnabled();
    workoutDiagnostics.setEnabled(normalizeWorkoutDiagnosticsEnabled(settingsRes.payload?.workoutDiagnosticsEnabled));
    if (!diagnosticsWereEnabled && workoutDiagnostics.isEnabled()) {
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.DIAGNOSTICS_ON);
    }
    const imagesWereEnabled = normalizeExerciseImages(accountSettings?.exerciseImages);
    const previousDisplay = normalizeWorkoutDisplaySettings(accountSettings);
    accountSettings = settingsRes.payload || {};
    storeAccountSettings(accountSettings);
    const optionsChanged = applyWatchOptions(accountSettings);
    const currentDisplay = normalizeWorkoutDisplaySettings(accountSettings);
    const displayChanged = optionsChanged || Object.keys(previousDisplay).some((key) => previousDisplay[key] !== currentDisplay[key]);
    exerciseImages?.setEnabled(normalizeExerciseImages(accountSettings.exerciseImages));
    if (isNotesModalOpen && imagesWereEnabled !== normalizeExerciseImages(accountSettings.exerciseImages)) {
      notesPage = 0;
      exerciseImages?.load(activeNotesImageUrl, { retry: true, priority: true });
      renderUI();
    }
    workoutController.configureTimedSets({ getReadySeconds: normalizeGetReadySeconds(accountSettings.getReadySeconds) });
    applyDisplayHold();
    if (displayChanged && screen === EXTENSION_SCREENS.SESSION && !isNotesModalOpen) {
      controllerUiDirty = true;
    }
    return accountSettings;
  });
  const load = { promise };
  displaySettingsLoad = load;
  const release = () => {
    if (displaySettingsLoad === load) displaySettingsLoad = null;
  };
  promise.then(release, release);
  return promise;
}

function loadOutline(program, { nextScreen = EXTENSION_SCREENS.WEEKS, reply = null } = {}) {
  selectedProgram = program;
  beginRequest('Loading outline...');
  (reply || send(MESSAGE_TYPES.GET_PROGRAM_OUTLINE, { programId: program.id }))
    .then((res) => {
      isBusy = false;
      statusMessage = '';
      outline = res.payload;
      listPage = 0;
      screen = outline?.weeks && outline.weeks.length > 0 ? nextScreen : EXTENSION_SCREENS.PROGRAMS;
      if (screen === EXTENSION_SCREENS.PROGRAMS) {
        errorMessage = 'This program has no days';
      }
      renderUI();
    })
    .catch((err) => {
      // The loading screen has no Retry, so a first-load failure needs a screen that does.
      if (screen === EXTENSION_SCREENS.LOADING) handleInitialLoadFailure(err);
      else failRequest(err);
    });
}

function loadDayPlan(week, day) {
  selectedWeek = week;
  const pick = { programId: selectedProgram?.id || outline?.programId, week: week.number, dayInWeek: day.number };
  const launchPlan = launchPlanFor(defaultWorkoutPlan, defaultWorkoutFetchedAt, pick);
  if (launchPlan) {
    // One workout per launch answer: a later pick of this day asks the phone again.
    defaultWorkoutFetchedAt = null;
    openDayPlan(launchPlan);
    return;
  }
  beginRequest('Loading workout...');

  send(MESSAGE_TYPES.GET_WORKOUT_NEXT, pick)
    .then((res) => {
      const plan = planFromReply(res.payload);
      if (!plan) {
        throw new Error('No workout data returned');
      }
      if (!plan.unit) {
        throw new Error('Workout has no unit specified');
      }
      if (!plan.exercises || plan.exercises.length === 0) {
        throw new Error('This workout has no exercises');
      }
      openDayPlan(plan);
    })
    .catch(failRequest);
}

function openDayPlan(plan) {
  isBusy = false;
  statusMessage = '';
  dayPlan = plan;
  if (plan?.isCurrent) clearBrowseState();
  else {
    defaultWorkoutPlan = null;
    defaultWorkoutFetchedAt = null;
  }
  workoutController.loadPlan(dayPlan, {
    sync: defaultDirectSync('DIRECT'),
    clearStore: true,
  });
  memoryProbe.probe('plan');
  finishState = null;
  isOverviewOpen = false;
  overviewPage = 0;
  readyPage = 0;
  screen = EXTENSION_SCREENS.SESSION;
  renderUI();
}

function submitWorkout() {
  if (finishState?.status === 'SENDING') return;

  workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.FINISH_TAP);
  finishState = { status: 'SENDING', message: 'Saving to Liftosaur...' };
  controllerUiDirty = true;

  workoutController
    .finishWorkoutRemote()
    .then((result) => {
      if (isTearingDown) return;
      if (result.reason === 'SESSION_REPLACED') return;
      if (!result.success) throw new Error(result.reason || 'Save failed');
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.FINISH_SAVED);
      finishState = {
        status: 'SAVED',
        message: 'Saved to Liftosaur',
      };
      renderUI();
    })
    .catch((err) => {
      if (isTearingDown) return;
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.FINISH_FAILED);
      finishState = {
        status: 'FAILED',
        message: err?.message || 'Save failed - retry',
      };
      renderUI();
    });
}

function handleDiscardWorkout() {
  beginRequest('Discarding workout...');

  workoutController
    .discardWorkoutRemote()
    .then((result) => {
      if (isTearingDown) return;
      if (result.reason === 'SESSION_REPLACED') return;
      if (!result.success) throw new Error(result.reason || 'Discard pending');
      returnAfterDiscard();
    })
    .catch((err) => {
      failRequest(err);
    });
}

function returnAfterDiscard() {
  isBusy = false;
  statusMessage = '';
  errorMessage = '';
  workoutController.clear();
  dayPlan = null;
  listPage = 0;

  if (outline) {
    screen = EXTENSION_SCREENS.HOME;
    renderUI();
    return;
  }

  screen = EXTENSION_SCREENS.LOADING;
  startInitialNetworkLoad();
}

function adoptCurrentWorkout() {
  beginRequest('Loading phone workout...');
  workoutController
    .adoptCurrent({ preserveNavigation: false })
    .then(() => {
      dayPlan = workoutController.plan();
      clearBrowseState();
      isBusy = false;
      statusMessage = '';
      renderUI();
    })
    .catch(failRequest);
}

function handlePollResult(changed) {
  const previousWarning = syncWarning;
  updateSyncWarning();
  if (changed || previousWarning !== syncWarning) renderUI();
}

function tick() {
  if (isTearingDown || isPaused || !hasBuilt) return;
  const now = Date.now();
  memoryGovernor.sample();
  workoutDiagnostics.heartbeat();
  const clockSec = Math.floor(now / 1000);
  if (clockSec !== lastClockCheckSec) {
    lastClockCheckSec = clockSec;
    updateClock();
  }
  if (liveWidgets.finishSwipe) updateFinishSwipeHint(now);

  if (screen !== EXTENSION_SCREENS.SESSION) return;
  if (controllerUiDirty) {
    renderUI();
    return;
  }
  refreshSportMetrics();
  retryPendingWrites();

  if (memoryGovernor.allowsPolling() && now - lastPollTickAt >= 1000) {
    lastPollTickAt = now;
    workoutController
      .pollCurrent()
      .then(typeof handlePollResult === 'function' ? handlePollResult : () => {})
      .catch(handlePollFailure);
  }

  workoutController.advanceTimedSet();
  const view = workoutController.view();
  updateTimedSetScreen(view);

  if (view.state !== lastRenderedState) {
    renderUI();
    return;
  }

  if (view.state === SESSION_STATES.REST && view.rest) {
    const alertResult = restAlertTracker.checkTick({ rest: view.rest, now });
    if (alertResult.shouldAlert) {
      if (alertResult.reason === 'WARNING') {
        triggerLightVibration();
      } else {
        triggerRestVibration();
        memoryProbe.probe('rest-end');
      }
    }
    // One tick a second would sound the end up to a second late: the last second gets its own tick.
    const msLeft = view.rest.endsAt - now;
    if (restEndTimer === null && !view.rest.isPaused && msLeft > 0 && msLeft < TICK_SLOW_MS && clockInterval === TICK_SLOW_MS) {
      restEndTimer = setTimeout(() => {
        restEndTimer = null;
        tick();
      }, msLeft + 1);
    }
  }

  updatePreparedRestVisuals(view);

  const currentSecond = view.rest ? view.rest.remaining : view.elapsedSeconds;
  if (currentSecond !== lastRenderedSecond) {
    lastRenderedSecond = currentSecond;
    if (view.rest) {
      updateLiveWidget('actionButton', {
        text: view.timedSet?.phase === 'REST' ? 'Armed' : `> Start set ${formatSeconds(view.rest.remaining)}`,
      });
    }
    const elapsedText = formatSeconds(view.elapsedSeconds);
    updateLiveWidget('elapsed', {
      text: elapsedText,
      color: view.isWorkoutPaused ? THEME.yellow : THEME.primaryLight,
    });
    if (liveWidgets.workoutTimerModalState) {
      updateLiveWidget('workoutTimerModalState', {
        text: view.isNativeWorkoutPaused && !view.isManualWorkoutPaused
          ? 'Zepp paused'
          : (view.isWorkoutPaused ? 'Paused' : 'Running'),
        color: view.isWorkoutPaused ? THEME.yellow : THEME.textSecondary,
      });
    }
    if (liveWidgets.workoutTimerModalValue) {
      updateLiveWidget('workoutTimerModalValue', {
        text: elapsedText,
        color: view.isWorkoutPaused ? THEME.yellow : THEME.primaryPale,
      });
    }
  }
}

let restEndTimer = null;

function startClock() {
  const interval = screen === EXTENSION_SCREENS.SESSION && workoutController?.state() === SESSION_STATES.REST
    && watchOptions.smoothCountdown !== 'false'
    ? TICK_FAST_MS
    : TICK_SLOW_MS;
  if (clockTimer && clockInterval === interval) return;
  if (clockTimer) clearInterval(clockTimer);
  clockInterval = interval;
  clockTimer = setInterval(tick, interval);
}

function stopClock() {
  if (clockTimer) {
    clearInterval(clockTimer);
    clockTimer = null;
  }
  if (restEndTimer !== null) clearTimeout(restEndTimer);
  restEndTimer = null;
  clockInterval = null;
}

DataWidget(
  BasePage({
    onInit() {
      isSyncDetailsOpen = false;
      isEditLastSetOpen = false;
      lastSetDraft = null;
      lastSetEditError = null;
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.BOOT);
      exerciseImages = createWatchExerciseImages({
        request: (type, payload) => send(type, payload, { timeoutMs: 45000 }),
        onChange: handleExerciseImageChange,
        storage: deviceStorage,
        governor: memoryGovernor,
        // Cached images are files in watch flash and only drawn ones are decoded, so a whole day fits
        // without more RAM; each eviction cost a 40 KB BLE transfer again, the riskiest image step.
        // 12 converted 140 px images is about 480 KB of flash, enough for a long day's preload.
        maxCachedImages: 12,
      });
      widgetInstance = this;
      console.log('[lifto-ext] data-widget onInit');

      workoutController = createWorkoutController({
        store: holdExerciseImagesDuringSaves(sessionStore, () => exerciseImages),
        request: (type, payload) => holdExerciseImagesDuring(exerciseImages, type, () => send(type, payload)),
        onChange: markControllerUiDirty,
        onStatus: markControllerUiDirty,
        refreshPolicy: createGovernedRefreshPolicy(),
        planAdapter,
      });

      applyStoredAccountSettings();
      const restored = workoutController.restore();
      if (restored.success) {
        workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.RESTORED);
        memoryProbe.probe('plan');
        restoredDisplaySettingsPending = true;
        dayPlan = workoutController.plan();
        const sync = workoutController.sync();
        if (sync.finishRequestedAt) {
          screen = EXTENSION_SCREENS.SESSION;
          terminalActionPending = 'finish';
        } else if (sync.discardRequestedAt) {
          screen = EXTENSION_SCREENS.SESSION;
          terminalActionPending = 'discard';
        } else {
          screen = EXTENSION_SCREENS.SESSION;
        }
      } else {
        screen = EXTENSION_SCREENS.LOADING;
        initialLoadPending = true;
      }
    },

    build() {
      const firstBuild = !hasBuilt;
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.BUILD);
      console.log('[lifto-ext] data-widget build');
      hasBuilt = true;
      isTearingDown = false;
      applyDisplayHold();
      if (restoredDisplaySettingsPending) {
        restoredDisplaySettingsPending = false;
        loadDisplaySettings().catch((err) => {
          logRecoverableError('[lifto-ext] display settings unavailable', err);
        });
      }
      renderUI();
      refreshSportMetrics();
      startClock();
      if (terminalActionPending === 'finish') {
        terminalActionPending = null;
        submitWorkout();
      } else if (terminalActionPending === 'discard') {
        terminalActionPending = null;
        handleDiscardWorkout();
      } else if (initialLoadPending) {
        initialLoadPending = false;
        startInitialNetworkLoad();
      }
      scheduleDiagnosticsUpload();
      if (firstBuild) memoryProbe.probe('build');
    },

    onResume() {
      if (!hasBuilt || isTearingDown) return;
      isPaused = false;
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.RESUME);
      console.log('[lifto-ext] data-widget onResume');
      loadDisplaySettings().catch((err) => {
        logRecoverableError('[lifto-ext] display settings unavailable', err);
      });
      applyDisplayHold();
      refreshSportMetrics();
      startClock();
      lastPendingSyncRetryAt = 0;
      retryPendingWrites();

      if (workoutController) {
        const view = workoutController.view();
        if (view.state === SESSION_STATES.REST && view.rest) {
          const resumeAlert = restAlertTracker.checkResume({ rest: view.rest, now: Date.now() });
          if (resumeAlert.shouldAlert) {
            if (resumeAlert.reason === 'WARNING') {
              triggerLightVibration();
            } else {
              triggerRestVibration();
              memoryProbe.probe('rest-end');
            }
          }
        }
        workoutController
          .requestRefresh()
          .then((changed) => {
            if (changed) renderUI();
          })
          .catch(handlePollFailure);
      }
      renderUI();
      if (screen === EXTENSION_SCREENS.CONNECTION && !isBusy) scheduleConnectionRetry();
      scheduleDiagnosticsUpload();
    },

    onPause() {
      stopRestBezelAnimation();
      isPaused = true;
      lifecycleGeneration += 1;
      cancelScheduledRender();
      cancelStepperSave();
      resetConnectionRetry();
      cancelDiagnosticsUpload();
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.PAUSE);
      console.log('[lifto-ext] data-widget onPause');
      memoryProbe.probe('pause');
      nativePauseReconciler.loseFocus({ timestamp: Date.now() });
      resetDisplayHold();
      stopClock();
      stopVibration();
      if (workoutController) {
        holdExerciseImagesWhile(exerciseImages, () => workoutController.persist());
      }
    },

    onReceivedFile(file) {
      if (isTearingDown) return;
      exerciseImages?.receive(file);
    },

    onDestroy() {
      isTearingDown = true;
      hasBuilt = false;
      lifecycleGeneration += 1;
      cancelScheduledRender();
      cancelStepperSave();
      workoutDiagnostics.record(WORKOUT_DIAGNOSTIC_CODES.EXIT);
      workoutDiagnostics.cancel();
      resetConnectionRetry();
      cancelDiagnosticsUpload();
      workoutController?.dispose();
      stopClock();
      if (vibrationTimer) clearTimeout(vibrationTimer);
      vibrationTimer = null;
      exerciseImages?.abandon();
      exerciseImages = null;
      widgetInstance = null;
      restHaloWidgets = [];
      restPulseAnimHandles = [];
      restPulseAttempted = false;
      activeWidgets = [];
      liveWidgets = {};
      widgetSpecs.clear();
    },
  })
);
