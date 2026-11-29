export const WORKOUT_DIAGNOSTICS_KEY = 'liftosaur.workout.diagnostics.v1';
export const WORKOUT_DIAGNOSTICS_ENABLED_KEY = 'liftosaur.workout.diagnostics.enabled';
export const WORKOUT_HEALTH_KEY = 'liftosaur.workout.health.v1';
export const DIAGNOSTICS_VERSION = 1;

const DIAGNOSTICS_FILES = ['lifto-diagnostics-a.json', 'lifto-diagnostics-b.json'];
const DIAGNOSTICS_LOG = 'lifto-diagnostics.log';
const HEALTH_FILES = ['lifto-health-a.json', 'lifto-health-b.json'];
const UTF8 = { encoding: 'utf8' };
const isInt = Number.isSafeInteger;
const isFn = (value) => typeof value === 'function';

export const WORKOUT_DIAGNOSTIC_CODES = Object.freeze({
  BOOT: 'BOOT', ACTION_TAP: 'ACTION_TAP', RENDER_START: 'RENDER_START', RENDER_END: 'RENDER_END',
  PAUSE: 'PAUSE', RESUME: 'RESUME', BUILD: 'BUILD', DIAGNOSTICS_ON: 'DIAGNOSTICS_ON',
  RESTORED: 'RESTORED', SET_TAP: 'SET_TAP', SET_SAVED: 'SET_SAVED', SET_SYNCED: 'SET_SYNCED',
  SET_SYNC_FAILED: 'SET_SYNC_FAILED', FINISH_TAP: 'FINISH_TAP', FINISH_SAVED: 'FINISH_SAVED',
  FINISH_FAILED: 'FINISH_FAILED', PHONE_FAILED: 'PHONE_FAILED', CLEAR_START: 'CLEAR_START',
  CLEAR_END: 'CLEAR_END', SCREEN_START: 'SCREEN_START', SCREEN_END: 'SCREEN_END',
  REDRAW_START: 'REDRAW_START', REDRAW_END: 'REDRAW_END', ACTION_DONE: 'ACTION_DONE',
  JS_ERROR: 'JS_ERROR', HEARTBEAT: 'HEARTBEAT', VIBRATION_START: 'VIBRATION_START',
  VIBRATION_END: 'VIBRATION_END', IMAGE_READY: 'IMAGE_READY', IMAGE_UNAVAILABLE: 'IMAGE_UNAVAILABLE',
  PHONE_REQUEST: 'PHONE_REQUEST', PHONE_REPLY: 'PHONE_REPLY', EXIT: 'EXIT',
});

// Durations need a clock even while the opt-in report is off.
export const HEALTH_TIMED_CODES = new Set(['RENDER_START', 'RENDER_END', 'SET_TAP', 'SET_SAVED']);
// Intermediate drawing markers must not rebuild the full session view.
export const CONTEXT_FREE_CODES = new Set([
  'CLEAR_START', 'CLEAR_END', 'SCREEN_START', 'SCREEN_END',
  'REDRAW_START', 'REDRAW_END', 'ACTION_DONE', 'JS_ERROR',
]);
// A restart while a reply is arriving must still show which request was pending.
export const SYNCHRONOUS_WRITE_CODES = new Set(['ACTION_TAP', 'PHONE_REQUEST', 'JS_ERROR', 'BOOT', 'PAUSE', 'EXIT']);
export const MEMORY_INTERVAL_MS_BY_CODE = {
  BUILD: 30_000, RESTORED: 30_000, SET_TAP: 30_000, SET_SAVED: 30_000, HEARTBEAT: 30_000,
  RENDER_END: 30_000, ACTION_TAP: 250, ACTION_DONE: 250, PHONE_REQUEST: 0, PHONE_REPLY: 0,
};
export const ERROR_CLASSES = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError']);
export const IMAGE_REQUEST = 'GET_EXERCISE_IMAGE';
export const SET_SYNC = 'SYNC_WORKOUT_SETS';
export const HEARTBEAT_INTERVAL_MS = 30_000;

function readCopy(readFileSync, path) {
  try {
    const copy = JSON.parse(readFileSync({ path, options: UTF8 }));
    return isInt(copy?.sequence) && copy.values && typeof copy.values === 'object' && !Array.isArray(copy.values)
      ? copy : null;
  } catch {
    return null;
  }
}

function createCopyStorage({ readFileSync, writeFileSync }, paths) {
  let values = null;
  let sequence = 0;
  let target = 0;
  function load() {
    if (values) return values;
    const copies = paths.map((path) => readCopy(readFileSync, path));
    const newest = copies[1] && (!copies[0] || copies[1].sequence > copies[0].sequence) ? 1 : 0;
    values = copies[newest]?.values || {};
    sequence = copies[newest]?.sequence || 0;
    target = 1 - newest;
    return values;
  }
  function save() {
    writeFileSync({ path: paths[target], data: JSON.stringify({ sequence: sequence + 1, values }), options: UTF8 });
    // A failed write retries the same copy, so the last complete report is never overwritten.
    sequence += 1;
    target = 1 - target;
  }
  return {
    getItem: (key) => load()[key],
    setItem: (key, value) => { load()[key] = value; save(); },
    removeItem: (key) => { delete load()[key]; save(); save(); },
  };
}

function asciiBuffer(text) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes[i] = code < 0x80 ? code : 0x3f;
  }
  return bytes.buffer;
}

export function createFileDiagnosticsStorage(fs, paths = DIAGNOSTICS_FILES, logPath = DIAGNOSTICS_LOG) {
  return {
    ...createCopyStorage(fs, paths),
    health: createCopyStorage(fs, HEALTH_FILES),
    appendLines(lines) {
      const fd = fs.openSync({ path: logPath, flag: fs.O_WRONLY | fs.O_CREAT | fs.O_APPEND });
      try {
        fs.writeSync({ fd, buffer: asciiBuffer(`\n${lines.join('\n')}`) });
      } finally {
        fs.closeSync({ fd });
      }
    },
    readLines() {
      try {
        const text = fs.readFileSync({ path: logPath, options: UTF8 });
        return typeof text === 'string' ? text.split('\n').filter(Boolean) : [];
      } catch {
        return [];
      }
    },
    clearLines() {
      fs.writeFileSync({ path: logPath, data: '', options: UTF8 });
    },
  };
}

export function normalizeWorkoutDiagnosticsEnabled(value) {
  if (value && typeof value === 'object') return normalizeWorkoutDiagnosticsEnabled(value.value);
  return value === true || value === 'true';
}

export function phoneFailureReason(error) {
  if (error?.code === 'NETWORK') return 'TIMEOUT';
  return typeof error?.code === 'string' ? error.code : 'UNKNOWN';
}

export function pickMemory(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mem = {};
  let has = false;
  for (const k of ['appUsed', 'appPeak', 'systemUsed', 'systemTotal']) {
    if (isInt(raw[k]) && raw[k] >= 0) { mem[k] = raw[k]; has = true; }
  }
  return has ? mem : null;
}

export function readWorkoutMemory(getPackageInfo, getPerformance) {
  if (!isFn(getPackageInfo) || !isFn(getPerformance)) return null;
  try {
    const appId = getPackageInfo()?.appId;
    const profile = getPerformance('memory')?.memory;
    if (!isInt(appId) || !profile) return null;
    const app = profile.app?.find((entry) => entry.appid === appId);
    return pickMemory({
      appUsed: app?.used,
      appPeak: app?.peak,
      systemUsed: profile.system?.used,
      systemTotal: profile.system?.total,
    });
  } catch {
    return null;
  }
}

export function readWorkoutRuntimeInfo(product, getPackageInfo, deviceInfo, getSystemInfo) {
  const result = { product: product === 'companion' ? 'companion' : 'workout', revision: 'crash-trace-1' };
  try {
    // Zepp's QuickJS compiler rejects optional direct calls inside its with wrapper.
    const info = isFn(getPackageInfo) ? getPackageInfo() : null;
    if (typeof info?.version?.name === 'string') result.appVersion = info.version.name;
    else if (typeof info?.version === 'string') result.appVersion = info.version;
    if (isInt(info?.version?.code)) result.appCode = info.version.code;
  } catch {}
  if (deviceInfo && typeof deviceInfo === 'object') {
    for (const field of ['deviceSource', 'width', 'height', 'screenShape']) {
      if (isInt(deviceInfo[field]) && deviceInfo[field] >= 0) result[field] = deviceInfo[field];
    }
  }
  try {
    const info = isFn(getSystemInfo) ? getSystemInfo() : null;
    if (typeof info?.firmwareVersion === 'string') result.firmware = info.firmwareVersion;
    if (typeof info?.osVersion === 'string') result.os = info.osVersion;
    if (typeof info?.minAPI === 'string') result.api = info.minAPI;
  } catch {}
  return result;
}

export function replyKind(reply) {
  const payload = reply?.payload;
  if (reply?.type === 'ERROR') return payload?.code ? `ERROR_${payload.code}` : 'ERROR_UNKNOWN';
  if (!payload || typeof payload !== 'object' || Object.keys(payload).length === 0) return 'EMPTY';
  if (!('workout' in payload)) return 'DATA';
  const workout = payload.workout;
  if (!workout || typeof workout !== 'object') return 'NO_WORKOUT';
  const keys = Object.keys(workout);
  return keys.length === 1 && keys[0] === 'startTime' ? 'WORKOUT_REF' : 'WORKOUT';
}

export function createWatchDiagnostics(storage, now = () => Date.now(), sampleMemory = () => null, providers = {}) {
  let enabled = false;
  try {
    enabled = normalizeWorkoutDiagnosticsEnabled(storage?.getItem(WORKOUT_DIAGNOSTICS_ENABLED_KEY));
  } catch {}

  const flushDelayMs = isInt(providers?.flushDelayMs) && providers.flushDelayMs >= 0 ? providers.flushDelayMs : 0;
  const setTimer = isFn(providers?.setTimeout) ? providers.setTimeout : setTimeout;
  const clearTimer = isFn(providers?.clearTimeout) ? providers.clearTimeout : clearTimeout;
  const journal = isFn(storage?.appendLines) ? storage : null;
  const healthStore = providers?.persistHealth === true && isFn(storage?.health?.setItem) ? storage.health : null;

  let runtimeReadAttempted = false;
  let lastHeartbeatAt = -Infinity;
  let lastMemoryAttemptAt = -Infinity;
  let pendingLines = [];
  let flushTimer = null;
  let flushGeneration = 0;

  let healthLoaded = false;
  let healthSeq = 0;
  let unclean = 0;
  let previous = null;
  let run = {};
  let onScreen = false;
  let uploadedHealth = -1;
  let renderStartedAt = null;
  let saveStartedAt = null;
  let lastHealthMemoryAt = -Infinity;
  let healthTimer = null;
  const inFlight = new Map();

  function loadHealth() {
    if (healthLoaded) return;
    healthLoaded = true;
    let stored = null;
    try { stored = healthStore ? healthStore.getItem(WORKOUT_HEALTH_KEY) : null; } catch {}
    if (!stored || stored.version !== DIAGNOSTICS_VERSION || !stored.run || !isInt(stored.seq)) return;
    healthSeq = stored.seq + 1;
    if (isInt(stored.uploaded?.health)) uploadedHealth = stored.uploaded.health;
    unclean = (isInt(stored.unclean) ? stored.unclean : 0) + (stored.open === true ? 1 : 0);
    previous = { ...stored.run, clean: stored.open !== true };
  }

  function changeHealth(update) {
    try { update(); healthSeq += 1; } catch {}
  }

  function keepWorst(lastField, worstField, value) {
    if (!isInt(value) || value < 0) return;
    run[lastField] = value;
    run[worstField] = Math.max(run[worstField] || 0, value);
  }

  function noteHealthMemory(raw) {
    const sample = pickMemory(raw);
    if (!sample) return;
    changeHealth(() => {
      const peak = sample.appPeak ?? sample.appUsed;
      if (isInt(peak)) run.appPeak = Math.max(run.appPeak || 0, peak);
      if (isInt(sample.systemTotal) && isInt(sample.systemUsed) && sample.systemTotal >= sample.systemUsed) {
        const free = sample.systemTotal - sample.systemUsed;
        run.minFree = isInt(run.minFree) ? Math.min(run.minFree, free) : free;
      }
    });
  }

  // The installed build only, read once: it is no device detail and lets the phone name the version
  // while the opt-in report is off.
  let build;
  function healthSummary() {
    if (build === undefined) {
      build = null;
      try {
        const info = isFn(providers.build) ? providers.build() : null;
        if (info && typeof info.appVersion === 'string') build = { appVersion: info.appVersion, appCode: info.appCode };
      } catch {}
    }
    return { version: DIAGNOSTICS_VERSION, seq: healthSeq, unclean, run, ...(build ? { runtime: build } : {}), ...(previous ? { previous } : {}) };
  }

  function cancelHealthWrite() {
    if (healthTimer === null) return;
    try { clearTimer(healthTimer); } catch {}
    healthTimer = null;
  }

  function writeHealth() {
    if (!healthStore) return;
    cancelHealthWrite();
    loadHealth();
    try { noteHealthMemory(sampleMemory('HEALTH')); } catch {}
    try {
      const len = isFn(providers.journalLength) ? providers.journalLength() : undefined;
      if (isInt(len) && len >= 0) run.journal = len;
    } catch {}
    try {
      const at = Math.trunc(now());
      if (isInt(at) && at >= 0) run.at = at;
    } catch {}
    try {
      healthStore.setItem(WORKOUT_HEALTH_KEY, { ...healthSummary(), open: onScreen, uploaded: { report: null, health: uploadedHealth } });
    } catch {}
  }

  function scheduleHealthWrite() {
    if (!healthStore || healthTimer !== null) return;
    try {
      healthTimer = setTimer(() => { healthTimer = null; writeHealth(); }, flushDelayMs);
    } catch {
      healthTimer = null;
    }
  }

  function settle(request) {
    if (request && inFlight.get(request) > 0) inFlight.set(request, inFlight.get(request) - 1);
  }

  function observeHealth(code, context, reply, at) {
    const request = typeof context?.request === 'string' ? context.request : undefined;
    changeHealth(() => {
      run.step = code;
      if (code === 'RENDER_START') renderStartedAt = at;
      else if (code === 'RENDER_END' && renderStartedAt !== null) {
        keepWorst('renderMs', 'renderWorstMs', at - renderStartedAt);
        renderStartedAt = null;
      } else if (code === 'SET_TAP') saveStartedAt = at;
      else if (code === 'SET_SAVED' && saveStartedAt !== null) {
        keepWorst('saveMs', 'saveWorstMs', at - saveStartedAt);
        saveStartedAt = null;
      } else if (code === 'PHONE_REQUEST' && request) {
        const other = request === IMAGE_REQUEST ? SET_SYNC : (request === SET_SYNC ? IMAGE_REQUEST : null);
        if (other && inFlight.get(other) > 0) run.imageOverlaps = (run.imageOverlaps || 0) + 1;
        if (request === IMAGE_REQUEST) run.imageRequests = (run.imageRequests || 0) + 1;
        inFlight.set(request, (inFlight.get(request) || 0) + 1);
      } else if (code === 'PHONE_REPLY') {
        settle(request);
        run.replyRequest = request;
        run.replyType = typeof reply?.type === 'string' ? reply.type : undefined;
        run.replyKind = replyKind(reply);
        if (Number.isFinite(reply?.byteLength)) run.replyBytes = reply.byteLength;
        else if (Number.isFinite(reply?.bytes)) run.replyBytes = reply.bytes;
        else delete run.replyBytes;
      } else if (code === 'PHONE_FAILED') {
        settle(request);
        if (context?.failure === 'TIMEOUT') {
          Object.assign(run, { replyRequest: request, replyType: 'NONE', replyKind: 'TIMEOUT', replyBytes: 0 });
        }
      } else if (code === 'IMAGE_UNAVAILABLE') {
        const field = context?.image === 'LOW_MEMORY' ? 'imageRefusals' : 'imageFailures';
        run[field] = (run[field] || 0) + 1;
      }
    });
    if (code === 'RENDER_END' && !enabled && at - lastHealthMemoryAt >= HEARTBEAT_INTERVAL_MS) {
      lastHealthMemoryAt = at;
      try { noteHealthMemory(sampleMemory(code)); } catch {}
    }
    if (code === 'BUILD' || code === 'RESUME') {
      onScreen = true;
      scheduleHealthWrite();
    } else if (code === 'PAUSE') {
      onScreen = false;
      writeHealth();
    } else if (code === 'FINISH_SAVED') {
      writeHealth();
    } else if (code === 'EXIT') {
      // onDestroy must not touch files: an exit after onPause is already recorded as clean.
      cancelHealthWrite();
    }
  }

  function flushLines() {
    if (!journal || pendingLines.length === 0) return true;
    const lines = pendingLines;
    pendingLines = [];
    try { journal.appendLines(lines); return true; } catch { return false; }
  }

  function cancelFlush() {
    flushGeneration += 1;
    if (flushTimer !== null) { clearTimer(flushTimer); flushTimer = null; }
  }

  function scheduleFlush() {
    if (!enabled || flushTimer !== null) return;
    const generation = ++flushGeneration;
    flushTimer = setTimer(() => {
      if (generation !== flushGeneration || !enabled) return;
      flushTimer = null;
      flushLines();
    }, flushDelayMs);
  }

  function save(step, synchronous) {
    pendingLines.push(JSON.stringify(step));
    if (!journal) return true;
    if (synchronous) return flushLines();
    scheduleFlush();
    return true;
  }

  const recorder = {
    isEnabled: () => enabled,
    setEnabled(value) {
      const next = normalizeWorkoutDiagnosticsEnabled(value);
      const wasEnabled = enabled;
      enabled = next;
      if (!next) {
        cancelFlush();
        pendingLines = [];
      }
      if (next !== wasEnabled) {
        uploadedHealth = -1;
        runtimeReadAttempted = false;
        lastHeartbeatAt = -Infinity;
        lastMemoryAttemptAt = -Infinity;
      }
      try { storage?.setItem(WORKOUT_DIAGNOSTICS_ENABLED_KEY, String(next)); } catch {}
      if (!next) {
        try { storage?.removeItem?.(WORKOUT_DIAGNOSTICS_KEY); } catch {}
        try { journal?.clearLines(); } catch {}
      }
      return enabled;
    },
    record(code, rawContext, reply) {
      let at = null;
      if (enabled || HEALTH_TIMED_CODES.has(code)) {
        try { at = Math.trunc(now()); } catch { return false; }
        if (!isInt(at) || at < 0) return false;
      }
      try { observeHealth(code, rawContext, reply, at); } catch {}
      if (!enabled) return false;
      try {
        let baseContext = null;
        if (!CONTEXT_FREE_CODES.has(code)) {
          try { baseContext = isFn(providers.context) ? providers.context() : null; } catch {}
        }
        const merged = { ...(baseContext || {}), ...(rawContext || {}) };
        const step = { at, code, ...(Object.keys(merged).length ? { context: merged } : {}) };
        if (code === 'BOOT') runtimeReadAttempted = false;
        if (!runtimeReadAttempted && isFn(providers.runtime)) {
          runtimeReadAttempted = true;
          try {
            const runtime = providers.runtime();
            if (runtime && typeof runtime === 'object') step.runtime = runtime;
          } catch {}
        }
        const synchronous = SYNCHRONOUS_WRITE_CODES.has(code) || flushDelayMs === 0;
        save(step, synchronous);
        const interval = MEMORY_INTERVAL_MS_BY_CODE[code];
        if (interval !== undefined && at - lastMemoryAttemptAt >= interval) {
          lastMemoryAttemptAt = at;
          let sampled = null;
          try { sampled = pickMemory(sampleMemory(code)); } catch {}
          noteHealthMemory(sampled);
          if (sampled) save({ at, memory: sampled }, synchronous);
        }
        return true;
      } catch {
        return false;
      }
    },
    cancel() {
      cancelFlush();
      cancelHealthWrite();
    },
    notePersist(durationMs, bytes) {
      changeHealth(() => {
        keepWorst('persistMs', 'persistWorstMs', durationMs);
        keepWorst('persistBytes', 'persistWorstBytes', bytes);
      });
    },
    noteMemory(sample) {
      noteHealthMemory(sample);
      return sample;
    },
    noteSaveFailure(kind) {
      changeHealth(() => {
        run.saveFailures = (run.saveFailures || 0) + 1;
        run.saveFailure = kind;
      });
    },
    // The health summary always leaves; the steps only with the opt-in.
    prepareUpload() {
      const none = { payload: {}, commit() {} };
      try {
        loadHealth();
        let lines = [];
        if (enabled) {
          flushLines();
          lines = journal ? journal.readLines() : pendingLines.slice();
        }
        const health = healthSummary();
        const seq = healthSeq;
        if (lines.length > 0) {
          const sentCount = lines.length;
          return {
            payload: { diagnostics: { version: DIAGNOSTICS_VERSION, lines, health } },
            commit() {
              uploadedHealth = seq;
              if (journal) {
                try {
                  const current = journal.readLines();
                  journal.clearLines();
                  if (current.length > sentCount) journal.appendLines(current.slice(sentCount));
                } catch {}
              } else {
                pendingLines = pendingLines.slice(sentCount);
              }
            },
          };
        }
        if (seq !== uploadedHealth) {
          return {
            payload: { diagnostics: { version: DIAGNOSTICS_VERSION, health } },
            commit() { uploadedHealth = seq; },
          };
        }
      } catch {}
      return none;
    },
    heartbeat() {
      if (!enabled) return false;
      let at;
      try { at = Math.trunc(now()); } catch { return false; }
      if (!isInt(at) || at - lastHeartbeatAt < HEARTBEAT_INTERVAL_MS) return false;
      lastHeartbeatAt = at;
      return recorder.record('HEARTBEAT');
    },
    trace(phase, operation) {
      if (!isFn(operation)) return;
      if (!enabled) return operation();
      try {
        const result = operation();
        if (phase === 'ACTION') recorder.record('ACTION_DONE');
        return result;
      } catch (error) {
        let errorClass = 'UNKNOWN';
        try { if (ERROR_CLASSES.has(error?.constructor?.name)) errorClass = error.constructor.name; } catch {}
        recorder.record('JS_ERROR', { phase, errorClass });
        throw error;
      }
    },
  };
  return recorder;
}
