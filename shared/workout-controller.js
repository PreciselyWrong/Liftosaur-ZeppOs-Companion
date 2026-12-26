/**
 * Shared local workout controller.
 *
 * Authoritative owner of day plan, workout session state machine, direct-sync
 * metadata, network orchestration and persistent snapshot storage.
 *
 * Platform independent: runs under Node, Zepp OS companion app and workout
 * extension.
 */

import { EVENT_TYPES, SESSION_STATES, createWorkoutSession, weightStepFor } from './workout-session.js';
import { MESSAGE_TYPES, workoutSignature } from './protocol.js';
import { isExpectedReply } from './protocol-schema.js';
import { createWorkoutRefreshPolicy } from './workout-refresh-policy.js';
import { normalizeGetReadySeconds } from './timed-settings.js';

export { workoutSignature };

export const SYNC_STATUS_CODES = {
  IDLE: 'idle',
  PENDING: 'pending',
  CONFLICT: 'conflict',
  REMOTE_MISSING: 'remote-missing',
  SAVING: 'saving',
  SAVED: 'saved',
  ERROR: 'error',
};

export function defaultDirectSync(mode = 'LEGACY') {
  return {
    mode: mode === 'DIRECT' ? 'DIRECT' : 'LEGACY',
    startConfirmed: false,
    acknowledgedSetCount: 0,
    finishRequestedAt: null,
    discardRequestedAt: null,
    conflict: false,
    remoteMissing: false,
    preservedIntervals: [],
    intervalsPreservedThrough: null,
  };
}

export function normalizeDirectSync(sync, defaultMode = 'LEGACY') {
  const base = defaultDirectSync(sync?.mode || defaultMode);
  if (!sync) return base;

  const parsedAcknowledged = Number(sync.acknowledgedSetCount);
  const acknowledgedSetCount =
    Number.isFinite(parsedAcknowledged) && parsedAcknowledged >= 0
      ? Math.floor(parsedAcknowledged)
      : 0;

  const finishRequestedAt = Number.isFinite(sync.finishRequestedAt)
    ? sync.finishRequestedAt
    : null;
  const discardRequestedAt = Number.isFinite(sync.discardRequestedAt)
    ? sync.discardRequestedAt
    : null;

  const preservedIntervals = Array.isArray(sync.preservedIntervals)
    ? sync.preservedIntervals.filter(
        (i) => Array.isArray(i) && i.length === 2 && Number.isFinite(i[0]) && Number.isFinite(i[1])
      )
    : [];

  const intervalsPreservedThrough = Number.isFinite(sync.intervalsPreservedThrough)
    ? sync.intervalsPreservedThrough
    : null;

  return {
    mode: base.mode,
    startConfirmed: Boolean(sync.startConfirmed),
    acknowledgedSetCount,
    finishRequestedAt,
    discardRequestedAt,
    conflict: Boolean(sync.conflict),
    remoteMissing: Boolean(sync.remoteMissing),
    preservedIntervals,
    intervalsPreservedThrough,
  };
}

/**
 * Merge a list of [start, end] activity intervals into the minimal set of
 * non-overlapping spans, sorted by start. Adjacent or overlapping intervals are
 * fused. This keeps `preservedIntervals` bounded to the number of distinct
 * pauses in a session rather than growing on every poll/adopt.
 */
export function coalesceIntervals(intervals) {
  const valid = (Array.isArray(intervals) ? intervals : [])
    .filter((iv) => Array.isArray(iv) && iv.length === 2 && Number.isFinite(iv[0]) && Number.isFinite(iv[1]) && iv[1] > iv[0])
    .map(([start, end]) => [start, end])
    .sort((a, b) => a[0] - b[0]);

  const merged = [];
  for (const [start, end] of valid) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

const PHONE_UPDATE_REQUIRED_CODE = 'PHONE_UPDATE_REQUIRED';

function createRawPlanAdapter(mapWorkout) {
  return {
    // No optional chaining or nullish coalescing here: the Companion start response goes through
    // read, and QuickJS overflows its stack compiling them on that path.
    read(replyPayload) {
      return replyPayload && replyPayload.workout ? replyPayload.workout : null;
    },
    runnable(snapshot) {
      return Boolean(snapshot) && Array.isArray(snapshot.entries) && snapshot.entries.length > 0;
    },
    startTime(snapshot) {
      return snapshot.startTime;
    },
    programId(snapshot) {
      return snapshot.programId;
    },
    complete(snapshot) {
      if (!snapshot || !Array.isArray(snapshot.entries)) return false;
      if (snapshot.gymEquipment !== undefined) return true;
      return snapshot.entries.some((entry) => entry && (
        entry.description !== undefined
        || entry.exerciseNotes !== undefined
        || entry.historyNotes !== undefined
        || entry.imageUrl !== undefined
        || [...(entry.warmupSets || []), ...(entry.sets || [])].some((set) => set?.loading !== undefined)
      ));
    },
    signature(replyPayload, snapshot) {
      return typeof replyPayload?.signature === 'string' && replyPayload.signature
        ? replyPayload.signature
        : workoutSignature(snapshot);
    },
    dayPlan(snapshot, options) {
      return mapWorkout(snapshot, options);
    },
  };
}

export function createWorkoutController({
  store = null,
  now = () => Date.now(),
  onChange = null,
  logger = null,
  request = null,
  mapWorkout = null,
  planAdapter = null,
  refreshPolicy = null,
  onStatus = null,
  onViewBuild = null,
} = {}) {
  const adapter = planAdapter || createRawPlanAdapter(mapWorkout);
  let dayPlan = null;
  let session = createWorkoutSession({ plan: null, onViewBuild });
  let directSync = defaultDirectSync('LEGACY');
  let currentStatus = { code: SYNC_STATUS_CODES.IDLE, detail: null, error: null };
  const policy = refreshPolicy || createWorkoutRefreshPolicy({ now });

  let directSyncPromise = null;
  let directStartPromise = null;
  let directDiscardPromise = null;
  let isDirectWriteInFlight = false;
  let isPollingCurrent = false;
  let deferredServerWorkout = null;
  let deferredServerSignature = null;
  let lastServerWorkoutSignature = null;
  // Set writes known when that signature was applied: more writes since then mean "unchanged" no longer
  // describes this session, as when the lifter unticks a synced set on the phone.
  let writesAtAdoption = 0;
  let needsFullRefresh = false;
  let phoneUpdateError = null;
  let sessionGeneration = 0;
  let disposed = false;
  let saveFailing = false;
  // Set once Liftosaur saved the workout: a later tap or native pause must not write it back.
  let savedToCloud = false;
  let getReadySeconds = 5;

  function clearDeferredServerWorkout() {
    deferredServerWorkout = null;
    deferredServerSignature = null;
  }

  function hasActiveTimer() {
    return session.hasActiveTimer();
  }
  // External replacement invalidates terminal writes; same-workout adoption does not.
  let workoutGeneration = 0;

  function dispose() {
    disposed = true;
    clearDeferredServerWorkout();
  }

  function log(message, data = {}) {
    if (disposed || !logger) return;
    if (typeof logger.log === 'function') {
      logger.log(data, message);
    }
  }

  function logError(message, err = null) {
    if (disposed || !logger) return;
    if (typeof logger.error === 'function') {
      logger.error({ error: err?.message || String(err) }, message);
    } else if (typeof logger.log === 'function') {
      logger.log({ error: err?.message || String(err) }, message);
    }
  }

  function setStatus(patch = {}) {
    if (disposed) return;
    const code = patch.code || SYNC_STATUS_CODES.IDLE;
    // An old phone keeps answering raw workouts: the update message stays until a compact reply
    // arrives, whatever idle or pending status the retries report meanwhile.
    const sticky = phoneUpdateError !== null && code !== SYNC_STATUS_CODES.CONFLICT && code !== SYNC_STATUS_CODES.REMOTE_MISSING;
    const next = sticky
      ? { code: SYNC_STATUS_CODES.ERROR, detail: PHONE_UPDATE_REQUIRED_CODE, error: phoneUpdateError }
      : { code, detail: patch.detail ?? null, error: patch.error ?? null };
    // Every acknowledged set reports idle again; an unchanged status must not cost a redraw.
    if (currentStatus && next.code === currentStatus.code && next.detail === currentStatus.detail
      && next.error === currentStatus.error) return;
    currentStatus = next;
    if (typeof onStatus === 'function') {
      onStatus(currentStatus);
    }
  }

  function notifyChange() {
    if (disposed) return;
    if (typeof onChange === 'function') {
      onChange(session.view(now()));
    }
  }

  // What the last confirmed save wrote. The plan is replaced, never edited, and the session
  // counts its journal changes, so identity and a small sync string prove an unchanged snapshot.
  let savedSnapshot = null;

  function clearStoredSession() {
    savedSnapshot = null;
    store.clear();
  }

  function persist() {
    if (disposed || savedToCloud || !dayPlan || !store) return false;
    const sync = JSON.stringify(directSync);
    const revision = session.getJournalRevision();
    if (!saveFailing && savedSnapshot && savedSnapshot.plan === dayPlan && savedSnapshot.session === session
      && savedSnapshot.revision === revision && savedSnapshot.sync === sync) {
      return true;
    }
    const saved = store.save({
      plan: dayPlan,
      journal: session.getJournal(),
      startedAt: session.getStartedAt(),
      sync: directSync,
    });
    saveFailing = saved !== true;
    savedSnapshot = saveFailing ? null : { plan: dayPlan, session, revision, sync };
    return saved;
  }

  // `defer` leaves the write and the change callback to the caller (a stepper tap that repaints
  // itself and saves once the tapping stops); the next persist() writes the whole session anyway.
  function mutateSession(action, defer = false) {
    if (disposed) return;
    const writesBefore = session.getWorkoutSetWritesCount();
    action();
    // Logging a set after a failed discard means the lifter carried on: the next launch must not delete it.
    if (directSync.discardRequestedAt !== null && !directDiscardPromise && session.getWorkoutSetWritesCount() > writesBefore) {
      directSync.discardRequestedAt = null;
    }
    // A delayed snapshot cannot describe sets completed after it was received.
    if (deferredServerWorkout && session.getWorkoutSetWritesCount() !== writesBefore) {
      clearDeferredServerWorkout();
    }
    if (defer) return;
    persist();
    notifyChange();
  }

  function preserveIntervals(capturedAt = now()) {
    if (disposed || directSync.mode !== 'DIRECT') return;
    const through = directSync.intervalsPreservedThrough;
    const nextIntervals = session
      .getWorkoutIntervals(capturedAt)
      .map(([start, end]) => [through === null ? start : Math.max(start, through), end])
      .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start);

    // Every adoption preserves up to now, so appending alone added one fragment per synced set
    // for the whole session, each persisted again on every save. Merging keeps one span per
    // stretch between real pauses.
    directSync.preservedIntervals = coalesceIntervals([
      ...(Array.isArray(directSync.preservedIntervals) ? directSync.preservedIntervals : []),
      ...nextIntervals,
    ]);
    directSync.intervalsPreservedThrough = capturedAt;
    persist();
  }

  function getIntervals(endTime = null) {
    const effectiveEnd = Number.isFinite(endTime) ? endTime : now();
    const through = directSync.intervalsPreservedThrough;
    const currentIntervals = session
      .getWorkoutIntervals(effectiveEnd)
      .map(([start, end]) => [through === null ? start : Math.max(start, through), end])
      .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start);

    return coalesceIntervals([
      ...(Array.isArray(directSync.preservedIntervals) ? directSync.preservedIntervals : []),
      ...currentIntervals,
    ]);
  }

  function canPreserveLocalMetadata(localExercises, serverExercises) {
    if (!Array.isArray(localExercises) || !Array.isArray(serverExercises)) return false;
    if (localExercises.length !== serverExercises.length) return false;
    return !serverExercises.some((exercise, index) => {
      const local = localExercises[index];
      return !exercise.entryId
        || exercise.entryId !== local?.entryId
        || (local?.exerciseId != null && exercise.exerciseId !== local.exerciseId);
    });
  }

  // The one way to read a snapshot out of a reply, so every request notices an old phone.
  function readPlan(replyPayload) {
    let snapshot;
    try {
      snapshot = adapter.read(replyPayload);
    } catch (err) {
      if (err.code === PHONE_UPDATE_REQUIRED_CODE) {
        phoneUpdateError = err;
        setStatus({ code: SYNC_STATUS_CODES.ERROR, error: err });
      }
      throw err;
    }
    phoneIsCurrent();
    return snapshot;
  }

  function phoneIsCurrent() {
    if (phoneUpdateError === null) return;
    phoneUpdateError = null;
    setStatus({ code: SYNC_STATUS_CODES.IDLE });
  }

  function serverSignatureOf(replyPayload, snapshot) {
    return adapter.signature(replyPayload, snapshot) ?? workoutSignature(snapshot);
  }

  function preserveLocalExerciseMetadata(serverPlan) {
    const localExercises = dayPlan?.exercises;
    const serverExercises = serverPlan?.exercises;
    if (!canPreserveLocalMetadata(localExercises, serverExercises)) return serverPlan;

    return {
      ...serverPlan,
      exercises: serverExercises.map((exercise, index) => {
        const local = localExercises[index];
        return {
          ...exercise,
          description: exercise.description ?? local.description ?? null,
          imageUrl: exercise.imageUrl !== undefined ? exercise.imageUrl : local.imageUrl ?? null,
          notes: exercise.notes ?? local.notes ?? null,
          exerciseNotes: exercise.exerciseNotes ?? local.exerciseNotes ?? null,
          historyNotes: exercise.historyNotes ?? local.historyNotes ?? null,
          loadingEquipment: exercise.loadingEquipment ?? local.loadingEquipment ?? null,
        };
      }),
    };
  }

  function canCorrectLastSet() {
    if (disposed) return { allowed: false, reason: 'Session closed' };
    if (directSync.mode !== 'DIRECT') return { allowed: false, reason: 'Direct workout required' };
    if (directSync.conflict) return { allowed: false, reason: 'Resolve the sync conflict first' };
    if (directSync.remoteMissing) return { allowed: false, reason: 'Recover the workout first' };
    if (directSync.finishRequestedAt !== null || directSync.discardRequestedAt !== null) {
      return { allowed: false, reason: 'Workout is closing' };
    }
    return session.canCorrectLastSet();
  }

  function completionFingerprint(set) {
    return JSON.stringify([
      set.entryId, set.setId, set.weight, set.reps, set.unit, set.rpe,
      set.repsLeft, set.setTimer, set.setTimerLeft, set.userVars, set.isUnilateral,
    ]);
  }

  function localCompletionJournal(newPlan) {
    if (newPlan?.programId !== session.getProgramId() || newPlan?.startTime !== session.getStartedAt()) return [];
    const knownIds = new Set(session.getWorkoutSetWrites().map((write) => write.setId));
    const incoming = (newPlan.exercises || []).flatMap((exercise) =>
      [...(exercise.warmupSets || []), ...(exercise.sets || [])].filter((set) => set.completed)
    );
    if (incoming.some((set) => !knownIds.has(set.setId))) return [];
    const completions = session.getLocalCompletions();
    return completions.length ? [{
      type: EVENT_TYPES.LOCAL_COMPLETIONS, payload: { completions }, timestamp: now(),
    }] : [];
  }

  // The only way to a reply payload: a reply of another kind is a retryable error, never data.
  function expectReply(type, res) {
    const payload = res ? res.payload : null;
    if (isExpectedReply(type, payload)) return payload;
    const error = new Error(`Unexpected ${type} reply`);
    error.code = 'API_FAILED';
    throw error;
  }

  function applyAdoptedSnapshot(serverWorkout, { preserveNavigation = true, signature = null } = {}) {
    if (disposed) return;
    if (hasActiveTimer()) {
      deferredServerWorkout = serverWorkout;
      deferredServerSignature = signature;
      return;
    }
    // A workout without entries cannot be run: adopting it would end the workout on NO_PLAN.
    if (!adapter.runnable(serverWorkout)) return;
    const capturedAt = now();
    const localView = session.view(capturedAt);
    const mappedPlan = adapter.dayPlan(serverWorkout, {
      units: dayPlan?.unit || null,
      isCurrent: true,
    });
    if (!mappedPlan || !mappedPlan.unit) return;
    const isSameWorkout =
      mappedPlan.programId != null &&
      mappedPlan.programId === localView.programId &&
      Number.isFinite(mappedPlan.startTime) &&
      mappedPlan.startTime === localView.startedAt;
    const localState = isSameWorkout ? captureAdoptionState(capturedAt, localView) : null;
    const resumeFromEntryId = preserveNavigation && isSameWorkout
      ? (localView.pending?.set?.entryId || localView.entryId)
      : null;
    if (isSameWorkout) {
      preserveIntervals(capturedAt);
    } else {
      directSync.preservedIntervals = [];
      directSync.intervalsPreservedThrough = null;
    }
    const preserved = isSameWorkout && canPreserveLocalMetadata(dayPlan?.exercises, mappedPlan.exercises);
    const plan = preserved ? preserveLocalExerciseMetadata(mappedPlan) : mappedPlan;
    if (!plan || !plan.unit) return;
    const missingMetadataAfterMismatch = isSameWorkout && !preserved && !adapter.complete(serverWorkout);
    const completionJournal = localCompletionJournal(plan);
    dayPlan = plan;
    needsFullRefresh = missingMetadataAfterMismatch;
    lastServerWorkoutSignature = missingMetadataAfterMismatch
      ? null
      : (typeof signature === 'string' ? signature : serverSignatureOf(null, serverWorkout));
    session = createWorkoutSession({
      plan: dayPlan,
      resumeFromEntryId,
      initialJournal: [...(localState?.skippedWarmups || []), ...completionJournal],
      onViewBuild,
    });
    sessionGeneration += 1;
    restoreAdoptionState(localState, { preserveNavigation });
    directSync = normalizeDirectSync({
      ...directSync,
      acknowledgedSetCount: session.getWorkoutSetWritesCount(),
    });
    writesAtAdoption = session.getWorkoutSetWritesCount();
    clearDeferredServerWorkout();
    persist();
    notifyChange();
  }

  function captureAdoptionState(capturedAt, view = session.view(capturedAt)) {
    const pending = view.pending?.set;
    const pendingSet = pending?.entryId && pending?.setId
      ? {
          entryId: pending.entryId,
          setId: pending.setId,
          ...(Number.isFinite(pending.weight) && pending.weight !== pending.targetWeight
            ? { weight: pending.weight }
            : {}),
          ...(Number.isFinite(pending.reps) && pending.reps !== pending.targetReps
            ? { reps: pending.reps }
            : {}),
          ...(Number.isFinite(pending.rpe) && pending.rpe !== pending.targetRpe
            ? { rpe: pending.rpe }
            : {}),
        }
      : null;

    const openPauseSource = view.isManualWorkoutPaused
      ? 'manual'
      : (view.isNativeWorkoutPaused ? 'native' : null);

    return {
      pendingSet,
      skippedWarmups: session.getJournal()
        .filter((event) => event.type === EVENT_TYPES.SKIP_WARMUP)
        .map((event) => ({ ...event, payload: { ...event.payload } })),
      timingEvents: buildTimingEvents(
        view.startedAt,
        capturedAt,
        session.getWorkoutIntervals(capturedAt),
        openPauseSource
      ),
    };
  }

  // Rebuild pause gaps so snapshot adoption and journal replay retain the same elapsed time.
  function buildTimingEvents(startedAt, capturedAt, activeIntervals, openPauseSource) {
    if (!Number.isFinite(startedAt) || !Number.isFinite(capturedAt)) return [];
    const events = [];
    let cursor = startedAt;
    for (const [start, end] of activeIntervals) {
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
      if (start > cursor) {
        events.push({ type: EVENT_TYPES.PAUSE_WORKOUT, payload: { source: 'manual' }, timestamp: cursor });
        events.push({ type: EVENT_TYPES.RESUME_WORKOUT, payload: { source: 'manual' }, timestamp: start });
      }
      cursor = Math.max(cursor, end);
    }
    if (cursor < capturedAt) {
      events.push({
        type: EVENT_TYPES.PAUSE_WORKOUT,
        payload: { source: openPauseSource || 'manual' },
        timestamp: cursor,
      });
      if (!openPauseSource) {
        events.push({ type: EVENT_TYPES.RESUME_WORKOUT, payload: { source: 'manual' }, timestamp: capturedAt });
      }
    } else if (openPauseSource) {
      events.push({
        type: EVENT_TYPES.PAUSE_WORKOUT,
        payload: { source: openPauseSource },
        timestamp: capturedAt,
      });
    }
    return events;
  }

  function restoreAdoptionState(localState, { preserveNavigation = true } = {}) {
    if (!localState) return;
    for (const event of localState.timingEvents) {
      if (event.type === EVENT_TYPES.PAUSE_WORKOUT) {
        session.pauseWorkout({ timestamp: event.timestamp, source: event.payload?.source });
      } else {
        session.resumeWorkout({ timestamp: event.timestamp, source: event.payload?.source });
      }
    }

    const overrides = localState.pendingSet;
    if (preserveNavigation && overrides) {
      // Resume heuristics cannot replace a set the lifter already prepared.
      // Match the first unfinished server set so completed or removed sets stay closed.
      const candidates = dayPlan.exercises.map((exercise, index) => {
        const next = [...(exercise.warmupSets || []), ...(exercise.sets || [])]
          .find((set) => !set.completed);
        return exercise.entryId === overrides.entryId && next?.setId === overrides.setId
          ? index : -1;
      }).filter((index) => index !== -1);
      if (candidates.length === 1 && session.getCurrentExerciseIndex() !== candidates[0]) {
        session.selectExercise(candidates[0], { timestamp: now() });
      }
    }
    const current = session.view(now()).pending?.set;
    if (!overrides || !current) return;
    if (overrides.entryId !== current.entryId || overrides.setId !== current.setId) return;
    const timestamp = now();
    if (Number.isFinite(overrides.weight) && overrides.weight !== current.weight) {
      session.adjustWeight(
        (overrides.weight - (current.weight ?? 0)) / weightStepFor(dayPlan.unit),
        { timestamp }
      );
    }
    if (Number.isFinite(overrides.reps) && overrides.reps !== current.reps) {
      session.adjustReps(overrides.reps - (current.reps ?? 0), { timestamp });
    }
    if (Number.isFinite(overrides.rpe) && overrides.rpe !== current.rpe) {
      session.adjustRpe(overrides.rpe - (current.rpe ?? 8), { timestamp });
    }
  }

  function loadPlan(
    plan,
    {
      sync = null,
      resumeFromEntryId = null,
      clearStore = false,
      persist: shouldPersist = false,
      serverSignature = null,
    } = {}
  ) {
    if (disposed) return;
    dayPlan = plan;
    session = createWorkoutSession({ plan: dayPlan, resumeFromEntryId, onViewBuild });
    sessionGeneration += 1;
    workoutGeneration += 1;
    const defaultMode = plan?.source === 'WORKOUT_API' ? 'DIRECT' : 'LEGACY';
    directSync = normalizeDirectSync(sync, defaultMode);
    clearDeferredServerWorkout();
    lastServerWorkoutSignature = typeof serverSignature === 'string' && serverSignature ? serverSignature : null;
    writesAtAdoption = session.getWorkoutSetWritesCount();
    needsFullRefresh = false;
    savedToCloud = false;
    currentStatus = { code: SYNC_STATUS_CODES.IDLE, detail: null, error: null };

    if (clearStore && store) {
      clearStoredSession();
    } else if (shouldPersist) {
      persist();
    }
    notifyChange();
  }

  function restore() {
    if (disposed) return { success: false, reason: 'DISPOSED' };
    if (!store) {
      return { success: false, reason: 'NO_STORE' };
    }

    let snapshot;
    try {
      snapshot = store.load();
    } catch (err) {
      // A session file that did not read is kept as it is, and every save reports it is not
      // stored until a launch reads it, so a new workout carries the "Unsaved on watch" warning.
      logError('restore read failed', err);
      saveFailing = true;
      return { success: false, reason: 'UNREADABLE', error: err };
    }
    if (!snapshot || !snapshot.plan || !Array.isArray(snapshot.journal)) {
      return { success: false, reason: 'NO_SNAPSHOT' };
    }

    let restoredSession;
    try {
      restoredSession = createWorkoutSession({
        plan: snapshot.plan,
        initialJournal: snapshot.journal,
        onViewBuild,
      });
    } catch (err) {
      logError('restore session failed', err);
      return { success: false, reason: 'INVALID_SNAPSHOT', error: err };
    }

    const restoredState = restoredSession.state();
    if (restoredState === SESSION_STATES.NO_PLAN) {
      return { success: false, reason: 'NO_PLAN' };
    }

    dayPlan = snapshot.plan;
    session = restoredSession;
    sessionGeneration += 1;
    workoutGeneration += 1;
    const defaultMode = snapshot.plan?.source === 'WORKOUT_API' ? 'DIRECT' : 'LEGACY';
    directSync = normalizeDirectSync(snapshot.sync, defaultMode);
    clearDeferredServerWorkout();
    lastServerWorkoutSignature = null;
    needsFullRefresh = false;
    savedToCloud = false;
    currentStatus = {
      code: directSync.conflict
        ? SYNC_STATUS_CODES.CONFLICT
        : directSync.remoteMissing
          ? SYNC_STATUS_CODES.REMOTE_MISSING
          : SYNC_STATUS_CODES.IDLE,
      detail: null,
      error: null,
    };

    log('Session resumed');
    // A session read from an older format is stored again in the current one at once; an
    // unchanged one costs no write.
    persist();
    notifyChange();
    return {
      success: true,
      state: restoredState,
      plan: dayPlan,
      sync: directSync,
    };
  }

  function updateSync(patch = {}) {
    if (disposed) return directSync;
    directSync = normalizeDirectSync({
      ...directSync,
      ...patch,
    });
    persist();
    notifyChange();
    return directSync;
  }

  function replaceFromServer(
    newPlan,
    {
      resumeFromEntryId = null,
      preserveNavigation = true,
      acknowledgedSetCount = null,
    } = {}
  ) {
    if (disposed) return false;
    if (hasActiveTimer()) return false;
    if (directSync.mode === 'DIRECT') {
      preserveIntervals(now());
    }
    const resolvedResume = preserveNavigation
      ? (resumeFromEntryId ?? (session.getPendingEntryId() || session.getCurrentEntryId()))
      : resumeFromEntryId;

    const completionJournal = localCompletionJournal(newPlan);
    dayPlan = newPlan;
    clearDeferredServerWorkout();
    lastServerWorkoutSignature = null;
    needsFullRefresh = false;
    session = createWorkoutSession({
      plan: dayPlan,
      resumeFromEntryId: resolvedResume,
      initialJournal: completionJournal,
      onViewBuild,
    });
    sessionGeneration += 1;
    workoutGeneration += 1;
    directSync = normalizeDirectSync({
      ...directSync,
      acknowledgedSetCount:
        acknowledgedSetCount !== null && acknowledgedSetCount !== undefined
          ? acknowledgedSetCount
          : session.getWorkoutSetWritesCount(),
    });

    persist();
    notifyChange();
  }

  function clear() {
    if (disposed) return;
    if (store) {
      clearStoredSession();
    }
    saveFailing = false;
    session.cancelWorkout({ timestamp: now() });
    session = createWorkoutSession({ plan: null, onViewBuild });
    sessionGeneration += 1;
    workoutGeneration += 1;
    dayPlan = null;
    directSync = defaultDirectSync('LEGACY');
    clearDeferredServerWorkout();
    lastServerWorkoutSignature = null;
    needsFullRefresh = false;
    savedToCloud = false;
    setStatus({ code: SYNC_STATUS_CODES.IDLE });
    notifyChange();
  }

  function bindStartedWorkout(workout) {
    const fail = (code) => {
      const error = new Error('Started workout cannot be matched to the local plan');
      error.code = code;
      throw error;
    };
    const livePlan = adapter.dayPlan(workout, { units: dayPlan?.unit || null });
    if (!livePlan || !livePlan.unit) fail('INVALID_START_WORKOUT');
    if (livePlan.week !== dayPlan.week || livePlan.dayInWeek !== dayPlan.dayInWeek) {
      fail('DAY_MISMATCH');
    }
    if (livePlan.programId !== dayPlan.programId
      || livePlan.exercises.length !== dayPlan.exercises.length) fail('START_PLAN_MISMATCH');

    const setIds = new Set();
    const exercises = dayPlan.exercises.map((exercise, index) => {
      const live = livePlan.exercises[index];
      // Entry IDs may repeat; validate the ordered day structure before rebinding.
      if (!live.entryId || live.entryId !== exercise.entryId
        || (exercise.exerciseId != null && live.exerciseId !== exercise.exerciseId)
        || live.supersetGroup !== (exercise.supersetGroup ?? exercise.supersetTag ?? null)) {
        fail('START_PLAN_MISMATCH');
      }
      const bindSets = (sets, liveSets) => {
        if (sets.length !== liveSets.length) fail('START_PLAN_MISMATCH');
        return sets.map((set, setIndex) => {
          const liveSet = liveSets[setIndex];
          if (!liveSet.setId || setIds.has(liveSet.setId)
            || (set.serverIndex != null && set.serverIndex !== liveSet.serverIndex)) {
            fail('START_PLAN_MISMATCH');
          }
          setIds.add(liveSet.setId);
          return { ...set, setId: liveSet.setId, serverIndex: liveSet.serverIndex };
        });
      };
      return {
        ...exercise,
        entryId: live.entryId,
        imageUrl: live.imageUrl !== undefined ? live.imageUrl : exercise.imageUrl ?? null,
        warmupSets: bindSets(exercise.warmupSets || [], live.warmupSets),
        sets: bindSets(exercise.sets || [], live.sets),
      };
    });
    const reboundSets = exercises.map((exercise) => [...exercise.warmupSets, ...exercise.sets]);
    const journal = session.getJournal().map((event) => {
      if (event.type !== EVENT_TYPES.COMPLETE_SET && event.type !== EVENT_TYPES.SKIP_WARMUP && event.type !== EVENT_TYPES.CORRECT_SET) return event;
      const exerciseArrayIndex = exercises.findIndex((item) => item.index === event.payload.exerciseIndex);
      const exercise = exercises[exerciseArrayIndex];
      const sets = reboundSets[exerciseArrayIndex];
      const set = sets?.[event.payload.setIndex - 1];
      if (!set) fail('START_PLAN_MISMATCH');
      if (event.type === EVENT_TYPES.SKIP_WARMUP) sets.splice(event.payload.setIndex - 1, 1);
      return { ...event, payload: { ...event.payload, entryId: exercise.entryId, setId: set.setId } };
    });
    // Rebind only identity: replay against unchanged targets to preserve local edits,
    // navigation and absolute timers. The normal drain adopts targets after acknowledgement.
    const plan = { ...dayPlan, exercises };
    const reboundSession = createWorkoutSession({ plan, initialJournal: journal, onViewBuild });
    dayPlan = plan;
    session = reboundSession;
    sessionGeneration += 1;
  }

  // A start whose reply was lost leaves the phone running this very workout, so a retry is
  // refused; binding it keeps the sets logged meanwhile instead of forcing a conflict.
  // Resolves 'BOUND', 'OTHER' for a different or unusable workout, or 'UNREACHABLE'.
  async function bindOwnRunningWorkout(startedAt, startingSession) {
    let res;
    try {
      res = await request(MESSAGE_TYPES.GET_WORKOUT_CURRENT);
    } catch (err) {
      logError('running workout check failed', err);
      return 'UNREACHABLE';
    }
    if (disposed || session !== startingSession) return 'OTHER';
    if (!isExpectedReply(MESSAGE_TYPES.GET_WORKOUT_CURRENT, res ? res.payload : null)) return 'UNREACHABLE';
    let workout;
    try {
      workout = readPlan(res.payload);
    } catch (err) {
      logError('running workout check failed', err);
      return 'UNREACHABLE';
    }
    if (!workout || adapter.startTime(workout) !== startedAt || adapter.programId(workout) !== dayPlan?.programId) return 'OTHER';
    try {
      bindStartedWorkout(workout);
    } catch (err) {
      logError('running workout bind failed', err);
      return 'OTHER';
    }
    policy.markAuthoritativeResponse();
    directSync.startConfirmed = true;
    persist();
    setStatus({ code: SYNC_STATUS_CODES.IDLE });
    notifyChange();
    return 'BOUND';
  }

  function ensureDirectWorkoutStarted() {
    if (disposed) return Promise.resolve(false);
    if (directSync.mode !== 'DIRECT' || directSync.startConfirmed) {
      return Promise.resolve(false);
    }
    if (directSync.conflict) {
      const err = new Error('Workout sync conflict');
      err.code = 'SYNC_CONFLICT';
      return Promise.reject(err);
    }
    if (directStartPromise) {
      return directStartPromise;
    }
    if (!request) {
      return Promise.resolve(false);
    }

    const startedAt = session.getStartedAt();
    const startingSession = session;
    const payload = {
      ...(dayPlan?.programId ? { programId: dayPlan.programId } : {}),
      ...(dayPlan?.week !== null && dayPlan?.week !== undefined ? { week: dayPlan.week } : {}),
      ...(dayPlan?.dayInWeek !== null && dayPlan?.dayInWeek !== undefined ? { dayInWeek: dayPlan.dayInWeek } : {}),
      startTime: startedAt,
    };

    directStartPromise = (async () => {
      try {
        const res = await request(MESSAGE_TYPES.START_WORKOUT, payload).catch((err) => {
          if (disposed || session !== startingSession) return null;
          throw err;
        });
        if (disposed || session !== startingSession) return false;
        const payloadObj = expectReply(MESSAGE_TYPES.START_WORKOUT, res);
        const returnedWorkout = readPlan(payloadObj);
        policy.markAuthoritativeResponse();
        if (returnedWorkout) {
          const returnedStart = adapter.startTime(returnedWorkout);
          if (returnedStart && returnedStart !== startedAt) {
            directSync.conflict = true;
            persist();
            setStatus({ code: SYNC_STATUS_CODES.CONFLICT, detail: 'START_TIME_MISMATCH' });
            notifyChange();
            return false;
          }
        }
        bindStartedWorkout(returnedWorkout);
        directSync.startConfirmed = true;
        persist();
        setStatus({ code: SYNC_STATUS_CODES.IDLE });
        notifyChange();
        return true;
      } catch (err) {
        if (disposed || session !== startingSession) return false;
        if (err?.code === PHONE_UPDATE_REQUIRED_CODE) throw err;
        if (err?.code === 'workout_already_active' || err?.code === 'workout_start_time_taken') {
          const bound = await bindOwnRunningWorkout(startedAt, startingSession);
          if (bound === 'BOUND') return true;
          if (disposed || session !== startingSession) return false;
          if (bound === 'UNREACHABLE') {
            setStatus({ code: SYNC_STATUS_CODES.PENDING, detail: 'START_PENDING', error: err });
            const unreachable = new Error('Running workout check failed');
            unreachable.code = 'NETWORK';
            throw unreachable;
          }
          directSync.conflict = true;
          persist();
          setStatus({ code: SYNC_STATUS_CODES.CONFLICT, detail: err.code, error: err });
          notifyChange();
        } else {
          const retryable = !err?.code || err.code === 'NETWORK' || err.code === 'API_FAILED';
          if (!retryable) {
            directSync.conflict = true;
            persist();
            setStatus({ code: SYNC_STATUS_CODES.CONFLICT, detail: err?.code || 'START_FAILED', error: err });
            notifyChange();
          } else {
            setStatus({ code: SYNC_STATUS_CODES.PENDING, detail: 'START_PENDING', error: err });
          }
        }
        throw err;
      } finally {
        directStartPromise = null;
      }
    })();

    return directStartPromise;
  }

  function synchronizeDirectSets() {
    if (disposed) return Promise.resolve(false);
    if (directSync.mode !== 'DIRECT' || directSync.conflict) return Promise.resolve(false);
    if (directSyncPromise) {
      return directSyncPromise;
    }
    if (!request) {
      return Promise.resolve(false);
    }

    directSyncPromise = (async () => {
      let syncSession = null;
      let syncGeneration = null;
      try {
        await ensureDirectWorkoutStarted();
        if (disposed || directSync.conflict || !directSync.startConfirmed) return false;
        syncSession = session;
        syncGeneration = sessionGeneration;

        while (true) {
          if (disposed || session !== syncSession || sessionGeneration !== syncGeneration) return false;
          if (directSync.conflict) break;
          const allWrites = session.getWorkoutSetWrites();
          const batchStart = directSync.acknowledgedSetCount;
          const pendingWrites = allWrites.slice(batchStart);
          if (pendingWrites.length === 0) {
            setStatus({ code: SYNC_STATUS_CODES.IDLE });
            break;
          }

          const batch = pendingWrites;
          const batchLength = batch.length;

          const res = await request(MESSAGE_TYPES.SYNC_WORKOUT_SETS, { sets: batch });
          if (disposed || session !== syncSession || sessionGeneration !== syncGeneration) return false;
          const currentWrites = session.getWorkoutSetWrites();
          const prefixMatches = directSync.acknowledgedSetCount === batchStart && batch.every(
            (write, index) => JSON.stringify(currentWrites[batchStart + index]) === JSON.stringify(write)
          );
          if (!prefixMatches) return false;
          // An acknowledgement carries at most the start time: nothing in it can be adopted.
          const acknowledged = expectReply(MESSAGE_TYPES.SYNC_WORKOUT_SETS, res).workout;
          policy.markAuthoritativeResponse();
          if (acknowledged) {
            if (acknowledged.startTime !== session.getStartedAt()) {
              directSync.conflict = true;
              persist();
              setStatus({ code: SYNC_STATUS_CODES.CONFLICT, detail: 'START_TIME_MISMATCH' });
              notifyChange();
              break;
            }
          }

          // The session view is unchanged: the pending count on screen is refreshed in place by the UI tick,
          // so only the save is needed, not a full redraw.
          directSync.acknowledgedSetCount += batchLength;
          persist();
        }
        return true;
      } catch (err) {
        if (disposed || (syncSession && (session !== syncSession || sessionGeneration !== syncGeneration))) {
          return false;
        }
        logError('sync direct sets failed', err);
        const retryable = !err?.code || err.code === 'NETWORK' || err.code === 'API_FAILED' || err.code === PHONE_UPDATE_REQUIRED_CODE;
        if (!retryable) {
          directSync.conflict = true;
          persist();
          setStatus({ code: SYNC_STATUS_CODES.CONFLICT, detail: err?.code || 'SYNC_FAILED', error: err });
          notifyChange();
        } else {
          setStatus({ code: SYNC_STATUS_CODES.PENDING, detail: 'SYNC_PENDING', error: err });
        }
        throw err;
      } finally {
        directSyncPromise = null;
      }
    })();

    return directSyncPromise;
  }

  async function pollCurrentWorkout() {
    if (disposed) return false;
    if (hasActiveTimer()) return false;
    if (directSync.mode !== 'DIRECT' || directSync.conflict) return false;
    if (!request) return false;
    const currentState = session.state();
    if (currentState !== SESSION_STATES.ACTIVE_SET && currentState !== SESSION_STATES.REST) return false;
    const pendingCount = session.getWorkoutSetWritesCount() - directSync.acknowledgedSetCount;
    if (pendingCount > 0) return false;
    if (directSyncPromise || directStartPromise || isDirectWriteInFlight || isPollingCurrent) return false;
    if (!policy.beginPoll()) return false;

    const writeCountAtPollStart = session.getWorkoutSetWritesCount();
    const sessionAtPollStart = session;
    const localStartTimeAtPollStart = session.getStartedAt();
    // Send the deferred signature when one is pending so unchanged polls during rest
    // return { unchanged: true } while lastServerWorkoutSignature stays at the last applied one.
    const pollSignature = needsFullRefresh
      ? null
      : (deferredServerSignature ?? lastServerWorkoutSignature);
    isPollingCurrent = true;

    try {
      const res = await request(MESSAGE_TYPES.GET_WORKOUT_CURRENT, {
        signature: pollSignature,
        // startTime lets the phone leave the details out: not while a held-back snapshot replaces
        // the one the details were sent with, nor after a refresh that lost them.
        ...(!needsFullRefresh && !deferredServerWorkout && Number.isFinite(localStartTimeAtPollStart)
          ? { startTime: localStartTimeAtPollStart }
          : {}),
      });
      if (disposed) return false;
      const replyPayload = expectReply(MESSAGE_TYPES.GET_WORKOUT_CURRENT, res);
      const unchanged = replyPayload.unchanged === true;
      // An unchanged reply confirms the held-back plan, which is applied below like a new one.
      const serverWorkout = unchanged ? deferredServerWorkout : readPlan(replyPayload);
      policy.markSuccess();
      if (unchanged) phoneIsCurrent();
      if (unchanged && !serverWorkout) {
        if (session === sessionAtPollStart && writeCountAtPollStart !== writesAtAdoption) lastServerWorkoutSignature = null;
        return false;
      }
      const stateNow = session.state();
      if (
        session !== sessionAtPollStart ||
        (stateNow !== SESSION_STATES.ACTIVE_SET && stateNow !== SESSION_STATES.REST)
      ) return false;
      const currentWriteCount = session.getWorkoutSetWritesCount();
      const currentPending = currentWriteCount - directSync.acknowledgedSetCount;

      if (currentWriteCount !== writeCountAtPollStart) return false;

      if (!serverWorkout) {
        if (!directSync.startConfirmed) {
          ensureDirectWorkoutStarted().catch((err) => {
            logError('background workout start failed', err);
          });
          return false;
        }
        directSync.conflict = true;
        directSync.remoteMissing = true;
        persist();
        setStatus({ code: SYNC_STATUS_CODES.REMOTE_MISSING, detail: 'NO_REMOTE_WORKOUT' });
        notifyChange();
        return false;
      }

      const localStartTime = session.getStartedAt();
      const serverStartTime = adapter.startTime(serverWorkout);
      if (serverStartTime && serverStartTime !== localStartTime) {
        directSync.conflict = true;
        persist();
        setStatus({ code: SYNC_STATUS_CODES.CONFLICT, detail: 'START_TIME_MISMATCH' });
        notifyChange();
        return false;
      }

      if (currentPending === 0 && currentWriteCount === writeCountAtPollStart) {
        const serverSignature = unchanged ? deferredServerSignature : serverSignatureOf(replyPayload, serverWorkout);
        if (serverSignature === lastServerWorkoutSignature) {
          clearDeferredServerWorkout();
          if (currentWriteCount !== writesAtAdoption) lastServerWorkoutSignature = null;
          return false;
        }
        if (stateNow === SESSION_STATES.REST) {
          // Held back until the next set starts: a rest never repaints for a plan change.
          deferredServerWorkout = serverWorkout;
          deferredServerSignature = serverSignature;
          return false;
        }
        applyAdoptedSnapshot(serverWorkout, { signature: serverSignature });
        return true;
      }
      return false;
    } catch (err) {
      if (disposed) return false;
      policy.markFailure();
      logError('poll current workout failed', err);
      return false;
    } finally {
      isPollingCurrent = false;
    }
  }

  function retryPendingWrites() {
    if (disposed) return Promise.resolve(false);
    const pendingCount = session.getWorkoutSetWritesCount() - directSync.acknowledgedSetCount;
    if (directSync.mode !== 'DIRECT' || pendingCount <= 0 || !request || directSync.conflict) {
      return Promise.resolve(false);
    }
    return synchronizeDirectSets();
  }

  function requestWorkoutRefresh() {
    if (disposed || directSync.mode !== 'DIRECT') return Promise.resolve(false);
    policy.request();
    return pollCurrentWorkout().catch((err) => {
      logError('background workout refresh failed', err);
      return false;
    });
  }

  async function adoptCurrentWorkout({ preserveNavigation = false } = {}) {
    if (disposed) return { success: false, reason: 'DISPOSED' };
    if (!request) return { success: false, reason: 'NO_TRANSPORT' };
    setStatus({ code: SYNC_STATUS_CODES.PENDING, detail: 'ADOPTING' });
    try {
      const res = await request(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { signature: null });
      if (disposed) return { success: false, reason: 'DISPOSED' };
      const replyPayload = expectReply(MESSAGE_TYPES.GET_WORKOUT_CURRENT, res);
      const workout = readPlan(replyPayload);
      policy.markAuthoritativeResponse();
      if (!workout) {
        directSync.conflict = true;
        directSync.remoteMissing = true;
        persist();
        setStatus({ code: SYNC_STATUS_CODES.REMOTE_MISSING, detail: 'NO_REMOTE_WORKOUT' });
        notifyChange();
        return { success: false, reason: 'NO_REMOTE_WORKOUT' };
      }
      if (!adapter.runnable(workout)) {
        setStatus({ code: SYNC_STATUS_CODES.ERROR, detail: 'EMPTY_REMOTE_WORKOUT' });
        return { success: false, reason: 'EMPTY_REMOTE_WORKOUT' };
      }
      directSync.conflict = false;
      directSync.remoteMissing = false;
      directSync.startConfirmed = true;
      directSync.finishRequestedAt = null;
      directSync.discardRequestedAt = null;
      applyAdoptedSnapshot(workout, {
        preserveNavigation,
        signature: serverSignatureOf(replyPayload, workout),
      });
      setStatus({ code: SYNC_STATUS_CODES.IDLE });
      return { success: true, workout };
    } catch (err) {
      if (disposed) return { success: false, reason: 'DISPOSED' };
      logError('adopt current workout failed', err);
      setStatus({ code: SYNC_STATUS_CODES.ERROR, error: err });
      throw err;
    }
  }

  function captureTerminalWorkout() {
    const generation = workoutGeneration;
    const startTime = session.getStartedAt();
    const programId = dayPlan?.programId;
    // Internal snapshot adoption may replace the session object for this workout.
    return () => !disposed && workoutGeneration === generation
      && session.getStartedAt() === startTime
      && dayPlan?.programId === programId;
  }

  async function finishWorkoutRemote() {
    if (disposed) return { success: false, reason: 'DISPOSED' };
    if (hasActiveTimer()) return { success: false, reason: 'TIMED_SET_ACTIVE' };
    if (directSync.mode !== 'DIRECT' || !dayPlan) {
      return { success: false, reason: 'NOT_DIRECT' };
    }
    if (isDirectWriteInFlight) {
      return { success: false, reason: 'IN_FLIGHT' };
    }
    if (!request) {
      return { success: false, reason: 'NO_TRANSPORT' };
    }

    const isCurrentWorkout = captureTerminalWorkout();
    isDirectWriteInFlight = true;
    if (!directSync.finishRequestedAt) {
      directSync.finishRequestedAt = now();
      persist();
    }
    setStatus({ code: SYNC_STATUS_CODES.SAVING, detail: 'FINISHING' });

    try {
      await ensureDirectWorkoutStarted();
      if (!isCurrentWorkout()) return { success: false, reason: 'SESSION_REPLACED' };
      if (directSync.conflict) {
        throw new Error('Workout sync conflict');
      }
      const synchronized = await synchronizeDirectSets();
      if (!isCurrentWorkout()) return { success: false, reason: 'SESSION_REPLACED' };
      if (directSync.conflict) throw new Error('Workout sync conflict');
      if (!synchronized) throw new Error('Set sync is still pending');
      if (hasActiveTimer()) return { success: false, reason: 'TIMED_SET_ACTIVE' };
      const pendingSetCount =
        session.getWorkoutSetWritesCount() - directSync.acknowledgedSetCount;
      if (pendingSetCount > 0) {
        throw new Error('Set sync is still pending');
      }

      const startedAt = session.getStartedAt();
      const endTime = session.getEndedAt() || now();
      const intervals = getIntervals(endTime);
      const payload = {
        startTime: startedAt,
        endTime,
      };
      if (intervals && intervals.length > 0) {
        payload.intervals = intervals;
      }

      const res = await request(MESSAGE_TYPES.FINISH_WORKOUT, payload);
      if (!isCurrentWorkout()) return { success: false, reason: 'SESSION_REPLACED' };
      savedToCloud = true;
      if (store) {
        clearStoredSession();
      }
      setStatus({ code: SYNC_STATUS_CODES.SAVED, detail: 'FINISH_CONFIRMED' });
      return { success: true, response: res };
    } catch (err) {
      if (!isCurrentWorkout()) return { success: false, reason: 'SESSION_REPLACED' };
      logError('finish workout remote failed', err);
      if (err?.code === 'no_active_workout') {
        // A lost finish reply or a phone-side discard both end here: retrying cannot succeed,
        // and only the lifter can tell which, so keep the session and ask.
        directSync.conflict = true;
        directSync.remoteMissing = true;
        persist();
        setStatus({ code: SYNC_STATUS_CODES.REMOTE_MISSING, detail: 'NO_REMOTE_WORKOUT', error: err });
        notifyChange();
        throw err;
      }
      setStatus({ code: SYNC_STATUS_CODES.ERROR, detail: 'FINISH_FAILED', error: err });
      throw err;
    } finally {
      isDirectWriteInFlight = false;
    }
  }

  async function discardWorkoutRemote() {
    if (disposed) return { success: false, reason: 'DISPOSED' };
    if (directDiscardPromise) return directDiscardPromise;
    if (directSync.mode !== 'DIRECT') {
      clear();
      return { success: true };
    }

    const startedAt = session.getStartedAt();
    const isCurrentWorkout = captureTerminalWorkout();
    if (!Number.isFinite(startedAt)) {
      clear();
      return { success: true };
    }

    if (!directSync.discardRequestedAt) {
      directSync.discardRequestedAt = now();
      persist();
    }
    setStatus({ code: SYNC_STATUS_CODES.SAVING, detail: 'DISCARDING' });

    if (!request) {
      setStatus({ code: SYNC_STATUS_CODES.PENDING, detail: 'DISCARD_PENDING' });
      return { success: false, reason: 'NO_TRANSPORT' };
    }

    directDiscardPromise = (async () => {
      try {
        await request(MESSAGE_TYPES.DISCARD_WORKOUT, { startTime: startedAt });
        if (!isCurrentWorkout()) return { success: false, reason: 'SESSION_REPLACED' };
        clear();
        setStatus({ code: SYNC_STATUS_CODES.IDLE });
        return { success: true };
      } catch (err) {
        if (!isCurrentWorkout()) return { success: false, reason: 'SESSION_REPLACED' };
        if (err?.code === 'no_active_workout') {
          clear();
          setStatus({ code: SYNC_STATUS_CODES.IDLE });
          return { success: true };
        }
        logError('discard workout remote failed', err);
        setStatus({ code: SYNC_STATUS_CODES.ERROR, detail: 'DISCARD_FAILED', error: err });
        throw err;
      } finally {
        directDiscardPromise = null;
      }
    })();

    return directDiscardPromise;
  }

  // The session methods take the tap time (and `source`, for a pause) from the same options object.
  const adjuster = (method, fallback) => (arg = fallback, options = {}) =>
    mutateSession(() => session[method](arg, { timestamp: options.timestamp ?? now() }), options.defer);
  const stamped = (method) => (options = {}) =>
    mutateSession(() => session[method]({ timestamp: options.timestamp ?? now(), source: options.source }));

  return {
    configureTimedSets: (options = {}) => {
      if (disposed) return;
      getReadySeconds = normalizeGetReadySeconds(options.getReadySeconds);
    },
    startTimedSet: (options = {}) => mutateSession(() =>
      session.startTimedSet({ getReadySeconds, timestamp: now(), ...options })),
    stopTimedSide: (options = {}) => {
      const before = session.getWorkoutSetWritesCount();
      mutateSession(() => session.stopTimedSide({ getReadySeconds, timestamp: now(), ...options }));
      if (session.getWorkoutSetWritesCount() > before && directSync.mode === 'DIRECT' && request) {
        synchronizeDirectSets().catch((err) => logError('background set sync failed', err));
      }
    },
    pauseTimedSet: (options = {}) => mutateSession(() =>
      session.pauseTimedSet({ timestamp: now(), ...options })),
    resumeTimedSet: (options = {}) => mutateSession(() =>
      session.resumeTimedSet({ timestamp: now(), ...options })),
    advanceTimedSet: (options = {}) => {
      if (disposed) return false;
      if (!session.advanceTimedSet({ timestamp: now(), ...options })) return false;
      persist();
      notifyChange();
      return true;
    },
    loadPlan,
    restore,
    state: () => session.state(),
    getStartedAt: () => session.getStartedAt(),
    getEndedAt: () => session.getEndedAt(),
    getProgramId: () => session.getProgramId(),
    getCurrentExerciseIndex: () => session.getCurrentExerciseIndex(),
    getTotalExercises: () => session.getTotalExercises(),
    isWorkoutPaused: () => session.isWorkoutPaused(),
    hasActiveTimer,
    isTimedSet: () => session.isTimedSet(),
    hasPendingSet: () => session.hasPendingSet(),
    getElapsedSeconds: (nowTimestamp = now()) => session.getElapsedSeconds(nowTimestamp),
    getRestRemaining: (nowTimestamp = now()) => session.getRestRemaining(nowTimestamp),
    getRestTotal: () => session.getRestTotal(),
    isRestPaused: () => session.isRestPaused(),
    isRestOvertime: (nowTimestamp = now()) => session.isRestOvertime(nowTimestamp),
    getRestTiming: (nowTimestamp = now()) => session.getRestTiming(nowTimestamp),
    getJournalLength: () => session.getJournalLength(),
    getCompletedSetCount: () => session.getCompletedSetCount(),
    getWorkoutSetWritesCount: () => session.getWorkoutSetWritesCount(),
    view: (nowTimestamp = now()) => session.view(nowTimestamp),
    plan: () => dayPlan,
    sync: () => ({
      ...directSync,
      preservedIntervals: directSync.preservedIntervals.map((interval) => [...interval]),
    }),
    status: () => ({ ...currentStatus }),
    isSaveFailing: () => saveFailing,
    getStatus: () => ({ ...currentStatus }),

    startWorkout: (options = {}) => {
      if (disposed) return;
      mutateSession(() => session.startWorkout({ timestamp: options.timestamp ?? now() }));
      if (directSync.mode === 'DIRECT' && request) {
        ensureDirectWorkoutStarted().catch((err) => {
          logError('background workout start failed', err);
        });
      }
    },
    selectExercise: adjuster('selectExercise'),
    adjustWeight: adjuster('adjustWeight', 1),
    adjustReps: adjuster('adjustReps'),
    adjustRpe: adjuster('adjustRpe'),
    completeSet: (options = {}) => {
      mutateSession(() => session.completeSet({ timestamp: now(), ...options }));
      if (directSync.mode === 'DIRECT' && request) {
        synchronizeDirectSets().catch((err) => {
          logError('background set sync failed', err);
        });
      }
    },
    canAddSet: (exerciseIndex) => !disposed && session.canAddSet(exerciseIndex),
    // Returns the new set's id, or null when the workout cannot take another set.
    addSet: (exerciseIndex, options = {}) => {
      let setId = null;
      mutateSession(() => {
        setId = session.addSet({ exerciseIndex, setId: options.setId, timestamp: options.timestamp ?? now() });
      });
      return setId;
    },
    skipWarmup: (options = {}) => {
      if (disposed) return false;
      let skipped = false;
      mutateSession(() => {
        skipped = session.skipWarmup({ timestamp: options.timestamp ?? now() });
      });
      return skipped;
    },
    pauseRest: stamped('pauseRest'),
    resumeRest: stamped('resumeRest'),
    pauseWorkout: stamped('pauseWorkout'),
    resumeWorkout: stamped('resumeWorkout'),
    forceResumeWorkout: stamped('forceResumeWorkout'),
    toggleRestPause: stamped('toggleRestPause'),
    adjustRest: adjuster('adjustRest'),
    nextSet: (options = {}) => {
      if (disposed) return;
      mutateSession(() => session.nextSet({ timestamp: options.timestamp ?? now() }));
      if (directSync.mode === 'DIRECT') {
        requestWorkoutRefresh();
      }
    },
    finishWorkout: stamped('finishWorkout'),
    cancelWorkout: stamped('cancelWorkout'),

    getPendingSetCount: () => {
      if (session.getWorkoutSetWritesCount() <= directSync.acknowledgedSetCount) return 0;
      const allWrites = session.getWorkoutSetWrites();
      const pendingWrites = allWrites.slice(directSync.acknowledgedSetCount);
      return new Set(pendingWrites.map((w) => w.setId)).size;
    },

    canCorrectLastSet,

    createLastSetDraft: () => {
      const check = canCorrectLastSet();
      if (!check.allowed) return { success: false, reason: check.reason };
      const set = check.set;
      return {
        success: true,
        draft: {
          workoutStartedAt: session.getStartedAt(),
          programId: session.getProgramId(),
          originalCompletion: completionFingerprint(set),
          setId: set.setId,
          entryId: set.entryId,
          exerciseName: set.exerciseName,
          exerciseIndex: set.exerciseIndex,
          setIndex: set.setIndex,
          isWarmup: set.isWarmup,
          weight: set.weight,
          reps: set.reps,
          unit: set.unit,
          step: weightStepFor(set.unit),
          minWeight: check.minWeight,
        },
      };
    },

    saveLastSetCorrection: (draft) => {
      const check = canCorrectLastSet();
      if (!check.allowed) return { success: false, reason: check.reason };
      if (!draft?.setId) return { success: false, reason: 'Missing draft' };
      if (draft.workoutStartedAt !== session.getStartedAt() || draft.programId !== session.getProgramId()) {
        return { success: false, reason: 'Workout changed. Reopen the editor.' };
      }
      if (check.set.setId !== draft.setId) {
        return { success: false, reason: 'Latest set changed. Reopen the editor.' };
      }
      if (completionFingerprint(check.set) !== draft.originalCompletion) {
        return { success: false, reason: 'Set changed. Reopen the editor.' };
      }
      if (deferredServerWorkout) {
        const remotePlan = adapter.dayPlan(deferredServerWorkout, { units: dayPlan.unit, isCurrent: true });
        const remoteSession = createWorkoutSession({ plan: remotePlan });
        const remoteSet = remoteSession.getCompletedSet(draft.setId);
        const knownIds = new Set(session.getWorkoutSetWrites().map((write) => write.setId));
        const hasNewCompletion = remoteSession.getWorkoutSetWrites().some((write) => !knownIds.has(write.setId));
        if (remotePlan?.startTime !== draft.workoutStartedAt || remotePlan?.programId !== draft.programId ||
            hasNewCompletion || !remoteSet || completionFingerprint(remoteSet) !== draft.originalCompletion) {
          return { success: false, reason: 'Cloud set changed. Reopen the editor after rest.' };
        }
      }
      if (!Number.isFinite(draft.weight) || draft.weight < check.minWeight || !Number.isSafeInteger(draft.reps) || draft.reps < 0) {
        return { success: false, reason: 'Enter a valid weight and whole repetitions.' };
      }
      if (check.set.weight === draft.weight && check.set.reps === draft.reps) return { success: true };
      if (!session.correctSet({ setId: draft.setId, weight: draft.weight, reps: draft.reps, timestamp: now() })) {
        return { success: false, reason: 'Cannot edit this set.' };
      }
      // No callback or network request can observe an unpersisted correction.
      try {
        if (store && persist() !== true) throw new Error('Storage did not confirm the save');
      } catch (error) {
        session.rollbackLastCorrection();
        logError('set correction persistence failed', error);
        return { success: false, reason: 'Could not save on watch. Try again.' };
      }
      clearDeferredServerWorkout();
      notifyChange();
      if (request) synchronizeDirectSets().catch((error) => logError('set correction sync failed', error));
      return { success: true };
    },

    updateSync,
    replaceFromServer,
    preserveIntervals,
    getIntervals,
    persist,
    clear,
    dispose,

    ensureStarted: ensureDirectWorkoutStarted,
    ensureDirectWorkoutStarted,
    syncSets: synchronizeDirectSets,
    synchronizeDirectSets,
    retryPendingWrites,
    pollCurrent: pollCurrentWorkout,
    pollCurrentWorkout,
    requestRefresh: requestWorkoutRefresh,
    requestWorkoutRefresh,
    adoptCurrent: adoptCurrentWorkout,
    adoptCurrentWorkout,
    applyAdoptedSnapshot,
    finishWorkoutRemote,
    discardWorkoutRemote,
    hasDeferredServerWorkout: () => deferredServerWorkout !== null,
    getDeferredServerWorkout: () => deferredServerWorkout,
    markAuthoritativeResponse: () => !disposed && policy.markAuthoritativeResponse(),
    applyDeferredServerWorkout: () => {
      if (disposed) return;
      if (deferredServerWorkout) {
        const sw = deferredServerWorkout;
        const sig = deferredServerSignature;
        clearDeferredServerWorkout();
        applyAdoptedSnapshot(sw, { signature: sig });
      }
    },

    getCompletedSets: () => session.getCompletedSets(),
    getWorkoutSetWrites: () => session.getWorkoutSetWrites(),
    getLastWorkoutSetWrite: () => session.getLastWorkoutSetWrite(),
    getJournal: () => session.getJournal(),
    getWorkoutIntervals: (endTime) => session.getWorkoutIntervals(endTime),
    // Only called once a legacy finish was saved.
    clearPersisted: () => {
      if (disposed) return false;
      savedToCloud = true;
      return store?.clear();
    },
    isAllCompleted: () => session.isAllCompleted(),
  };
}
