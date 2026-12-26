/**
 * Workout session state machine and event journal.
 *
 * The session is driven entirely by a day plan the API produced. It records
 * what the user did - weight, reps, RPE, in which order - and nothing else. It
 * computes no progression and rewrites no prescription: those belong to
 * `POST /playground`, which replays this journal when the workout ends.
 *
 * Platform independent: runs under plain Node, on the device and in the Side
 * Service.
 */

import { formatExerciseDetails } from './exercise-notes.js';

export const SESSION_STATES = {
  NO_PLAN: 'NO_PLAN',
  READY: 'READY',
  ACTIVE_SET: 'ACTIVE_SET',
  REST: 'REST',
  FINISHED: 'FINISHED',
};

export const EVENT_TYPES = {
  START_WORKOUT: 'START_WORKOUT',
  ADJUST_WEIGHT: 'ADJUST_WEIGHT',
  ADJUST_REPS: 'ADJUST_REPS',
  ADJUST_RPE: 'ADJUST_RPE',
  COMPLETE_SET: 'COMPLETE_SET',
  SKIP_WARMUP: 'SKIP_WARMUP',
  NEXT_SET: 'NEXT_SET',
  PAUSE_REST: 'PAUSE_REST',
  RESUME_REST: 'RESUME_REST',
  PAUSE_WORKOUT: 'PAUSE_WORKOUT',
  RESUME_WORKOUT: 'RESUME_WORKOUT',
  ADJUST_REST: 'ADJUST_REST',
  SELECT_EXERCISE: 'SELECT_EXERCISE',
  FINISH_WORKOUT: 'FINISH_WORKOUT',
  CANCEL_WORKOUT: 'CANCEL_WORKOUT',
  TIMED_SET: 'TIMED_SET',
  CORRECT_SET: 'CORRECT_SET',
  LOCAL_COMPLETIONS: 'LOCAL_COMPLETIONS',
  ADD_SET: 'ADD_SET',
};

export function weightStepFor(unit) {
  return unit === 'lb' ? 5 : 2.5;
}

/** Assisted sets (bands, machines) are prescribed below zero; every other weight stops at zero. */
function weightFloorFor(targetWeight) {
  return targetWeight < 0 ? -Infinity : 0;
}

function initialWeightFor(set) {
  return set?.targetWeight ?? (set?.askWeight ? 0 : null);
}

const SET_ADJUSTMENTS = {
  [EVENT_TYPES.ADJUST_WEIGHT]: 'currentWeight',
  [EVENT_TYPES.ADJUST_REPS]: 'currentReps',
  [EVENT_TYPES.ADJUST_RPE]: 'currentRpe',
};

function adjustSetValue(type, value, delta, weightFloor) {
  if (type === EVENT_TYPES.ADJUST_WEIGHT) {
    return Math.max(weightFloor, Math.round(((value ?? 0) + delta) * 100) / 100);
  }
  if (type === EVENT_TYPES.ADJUST_REPS) return Math.max(0, (value ?? 0) + delta);
  return Math.min(10, Math.max(1, Math.round(((value ?? 8) + delta) * 2) / 2));
}

function adjustRest(rest, delta, isWorkoutPaused) {
  if (rest.isPaused) {
    rest.pausedRemaining = Math.max(0, (rest.pausedRemaining ?? 0) + delta);
  } else if (isWorkoutPaused) {
    rest.nativePausedRemainingMs = Math.max(0, (rest.nativePausedRemainingMs ?? 0) + delta * 1000);
    rest.duration = Math.max(0, rest.duration + delta);
  } else {
    rest.endsAt = rest.endsAt + delta * 1000;
    rest.duration = Math.max(0, rest.duration + delta);
  }
}

const REST_ADJUSTED_FIELDS = ['isPaused', 'pausedRemaining', 'nativePausedRemainingMs', 'duration', 'endsAt'];

function combineExerciseDetails(exercise) {
  return formatExerciseDetails(exercise);
}

function setIsWarmup(exercise, setIdx) {
  return setIdx < exercise.warmupSetsCount;
}

function setServerIndex(set) {
  return set.serverIndex !== undefined ? set.serverIndex : (set.index !== undefined ? set.index : null);
}

function setWorkSetIndex(exercise, setIdx, set) {
  if (setIdx < exercise.warmupSetsCount) return null;
  if (set.isAppended) return set.workSetIndex;
  return set.index ?? (setIdx - exercise.warmupSetsCount + 1);
}

function setTargetRpe(set) {
  return set?.targetRpe ?? set?.rpe ?? null;
}

function setRestSeconds(set) {
  if (!set) return null;
  return Number.isFinite(set.restSeconds) ? set.restSeconds : (Number.isFinite(set.timer) ? set.timer : null);
}

export function createWorkoutSession({
  plan = null,
  initialJournal = [],
  resumeFromEntryId = null,
  onViewBuild = null,
} = {}) {
  const unit = plan?.unit || 'kg';
  const step = weightStepFor(unit);
  const planProgramId = plan?.programId ?? null;
  const planProgramName = plan?.programName ?? null;
  const planDayName = plan?.dayName ?? null;
  const planWeek = plan?.week ?? null;
  const planDayInWeek = plan?.dayInWeek ?? null;
  const planProgramVersion = plan?.programVersion ?? null;
  const planIsCurrent = Boolean(plan?.isCurrent);
  const planStartTime = plan?.startTime;

  // Read-only overlay over plan exercises and sets: never clone every set object.
  const exercises = (plan?.exercises || []).map((exercise, index) => {
    const warmups = exercise.warmupSets || [];
    const workSets = exercise.sets || [];
    return {
      raw: exercise,
      index: exercise.index ?? index + 1,
      id: exercise.id || exercise.entryId || `ex-${index + 1}`,
      entryId: exercise.entryId ?? (exercise.id && !exercise.id.startsWith('ex-') ? exercise.id : null),
      exerciseId: exercise.exerciseId ?? null,
      name: exercise.name || `Exercise ${index + 1}`,
      supersetGroup: exercise.supersetGroup || exercise.supersetTag || null,
      warmupSetsCount: warmups.length,
      workSetsCount: workSets.length,
      sets: [...warmups, ...workSets],
    };
  });
  const exerciseDetailsCache = new Array(exercises.length);

  function getExerciseDetails(exerciseIdx) {
    if (exerciseDetailsCache[exerciseIdx] === undefined) {
      exerciseDetailsCache[exerciseIdx] = combineExerciseDetails(exercises[exerciseIdx]?.raw);
    }
    return exerciseDetailsCache[exerciseIdx];
  }

  let state = exercises.length === 0 ? SESSION_STATES.NO_PLAN : SESSION_STATES.READY;
  let currentExerciseIndex = 0;
  let workoutStartTime = null;
  let workoutEndTime = null;
  let totalPausedWorkoutDurationMs = 0;
  let pauseStartedAt = null;
  const activePauseReasons = new Set();
  const hasWorkoutPause = () =>
    activePauseReasons.has('manual-workout') || activePauseReasons.has('native-workout');
  const pauseSourceForEvent = (event) =>
    event.payload?.source === 'manual' ? 'manual-workout' : 'native-workout';
  let restInfo = null;
  let selectedPendingExerciseIndex = null;
  let activeTimer = null;
  let journal = [];
  // Changes whenever the journal does, so a caller can tell an unchanged journal without reading it.
  let journalRevision = 0;
  // The newest journal event while it is a live adjustment the next tap may fold into.
  let openAdjustment = null;
  const intervals = [];
  const setWrites = [];
  let intervalStart = null;

  const progress = exercises.map((exercise) => ({
    currentSetIndex: 0,
    currentWeight: initialWeightFor(exercise.sets[0]),
    currentReps: exercise.sets[0]?.targetReps ?? null,
    currentRpe: setTargetRpe(exercise.sets[0]),
    completedSets: [],
  }));

  if (planIsCurrent && exercises.length > 0) {
    let completionOrder = 0;
    for (let exerciseIdx = 0; exerciseIdx < exercises.length; exerciseIdx++) {
      const exercise = exercises[exerciseIdx];
      const prog = progress[exerciseIdx];
      // A skipped warmup stays open on the server while later sets complete; it would end the
      // completed prefix below and drop every set logged after it.
      let lastCompleted = -1;
      for (let i = exercise.sets.length - 1; i >= 0; i--) {
        if (exercise.sets[i].completed) {
          lastCompleted = i;
          break;
        }
      }
      if (lastCompleted > 0) {
        let hasSkippedWarmup = false;
        const limit = Math.min(lastCompleted, exercise.warmupSetsCount);
        for (let i = 0; i < limit; i++) {
          if (!exercise.sets[i].completed) {
            hasSkippedWarmup = true;
            break;
          }
        }
        if (hasSkippedWarmup) {
          let keptWarmups = 0;
          exercise.sets = exercise.sets.filter((set, index) => {
            const isWarmup = index < exercise.warmupSetsCount;
            const keep = !isWarmup || Boolean(set.completed) || index > lastCompleted;
            if (keep && isWarmup) keptWarmups += 1;
            return keep;
          });
          exercise.warmupSetsCount = keptWarmups;
        }
      }
      for (let setIdx = 0; setIdx < exercise.sets.length; setIdx++) {
        const target = exercise.sets[setIdx];
        if (!target.completed) break;
        const completed = target.completed;
        const isWarmup = setIsWarmup(exercise, setIdx);
        const importedRecord = {
          exerciseIndex: exercise.index,
          exerciseArrayIndex: exerciseIdx,
          exerciseName: exercise.name,
          entryId: exercise.entryId ?? null,
          exerciseId: exercise.exerciseId ?? null,
          setId: target.setId ?? null,
          setIndex: setIdx + 1,
          isWarmup,
          workSetIndex: setWorkSetIndex(exercise, setIdx, target),
          warmupIndex: isWarmup ? setIdx + 1 : null,
          weight: completed.weight ?? null,
          reps: completed.reps ?? null,
          rpe: completed.rpe ?? null,
          repsLeft: completed.repsLeft ?? null,
          setTimer: completed.setTimer ?? null,
          setTimerLeft: completed.setTimerLeft ?? null,
          userVars: completed.userVars ?? null,
          unit: completed.unit || target.unit || unit,
          completedAt: completionOrder++,
          isImported: true,
          isUnilateral: Boolean(target.isUnilateral),
        };
        prog.completedSets.push(importedRecord);
        const initialWrite = formatSetWrite(importedRecord);
        if (initialWrite) setWrites.push(initialWrite);
      }
      const nextSetIdx = prog.completedSets.length;
      prog.currentSetIndex = nextSetIdx;
      if (nextSetIdx < exercise.sets.length) {
        const next = exercise.sets[nextSetIdx];
        prog.currentWeight = initialWeightFor(next);
        prog.currentReps = next.targetReps ?? null;
        prog.currentRpe = setTargetRpe(next);
      }
    }

    workoutStartTime = Number.isFinite(planStartTime) ? planStartTime : null;
    intervalStart = workoutStartTime;
    const anchorIndex = resumeFromEntryId === null
      ? -1
      : exercises.findIndex((exercise) => exercise.entryId === resumeFromEntryId);
    const resumeIndex = anchorIndex === -1
      ? 0
      : progress[anchorIndex].completedSets.length < exercises[anchorIndex].sets.length
        ? anchorIndex
        : (anchorIndex + 1) % exercises.length;
    const firstPending = findServerResumeExerciseIndex(resumeIndex);
    if (firstPending === -1) {
      state = SESSION_STATES.FINISHED;
      currentExerciseIndex = Math.max(0, exercises.length - 1);
    } else {
      state = SESSION_STATES.ACTIVE_SET;
      currentExerciseIndex = firstPending;
    }
  }

  function currentExercise() {
    return exercises[currentExerciseIndex] || null;
  }

  function findServerResumeExerciseIndex(from = 0) {
    const visitedGroups = new Set();
    for (let offset = 0; offset < exercises.length; offset++) {
      const index = (from + offset) % exercises.length;
      const exercise = exercises[index];
      if (progress[index].completedSets.length >= exercise.sets.length) continue;
      if (!exercise.supersetGroup) return index;
      if (visitedGroups.has(exercise.supersetGroup)) continue;
      visitedGroups.add(exercise.supersetGroup);

      const candidates = exercises
        .map((candidate, candidateIndex) => ({ candidate, candidateIndex }))
        .filter(({ candidate, candidateIndex }) =>
          candidate.supersetGroup === exercise.supersetGroup &&
          progress[candidateIndex].completedSets.length < candidate.sets.length
        );
      const fewestCompleted = Math.min(
        ...candidates.map(({ candidateIndex }) => progress[candidateIndex].completedSets.length)
      );
      const next = candidates.find(
        ({ candidateIndex }) => progress[candidateIndex].completedSets.length === fewestCompleted
      );
      if (next) return next.candidateIndex;
    }
    return -1;
  }

  function currentProgress() {
    return progress[currentExerciseIndex] || null;
  }

  /**
   * The set the lifter is about to perform: the active one normally, and during
   * rest the one the "Prepare" screen shows. Adjustments made while resting
   * belong to that upcoming set, not to the one already logged.
   */
  function pendingIndex() {
    if (state !== SESSION_STATES.REST) return currentExerciseIndex;
    if (selectedPendingExerciseIndex !== null) {
      if (hasUnfinishedSets(selectedPendingExerciseIndex)) {
        return selectedPendingExerciseIndex;
      }
      selectedPendingExerciseIndex = null;
    }
    const nextIdx = findNextExerciseIndex(currentExerciseIndex);
    return nextIdx === -1 ? currentExerciseIndex : nextIdx;
  }

  function pendingProgress() {
    return progress[pendingIndex()] || null;
  }

  function pendingWeightFloor() {
    const index = pendingIndex();
    return weightFloorFor(exercises[index]?.sets[progress[index]?.currentSetIndex]?.targetWeight);
  }

  function loadSetTargets(exerciseIdx, setIdx) {
    const exercise = exercises[exerciseIdx];
    const prog = progress[exerciseIdx];
    if (!exercise || !prog) return;
    const target = exercise.sets[setIdx];
    prog.currentSetIndex = setIdx;
    if (target) {
      prog.currentWeight = initialWeightFor(target);
      prog.currentReps = target.targetReps ?? null;
      prog.currentRpe = setTargetRpe(target);
    }
  }

  function allSetsDone() {
    return exercises.every((exercise, i) => progress[i].completedSets.length >= exercise.sets.length);
  }

  function firstUnfinishedExercise(from = 0, completedCount = index => progress[index].completedSets.length) {
    for (let i = from; i < exercises.length; i++) {
      if (completedCount(i) < exercises[i].sets.length) return i;
    }
    for (let i = 0; i < from; i++) {
      if (completedCount(i) < exercises[i].sets.length) return i;
    }
    return -1;
  }

  function findNextExerciseIndex(currentIdx, completedCount = index => progress[index].completedSets.length) {
    const curEx = exercises[currentIdx];
    const curProg = progress[currentIdx];

    // If current exercise still has warmups to do, finish warmups first
    if (curEx && curProg && completedCount(currentIdx) < curEx.sets.length) {
      const isWarmup = completedCount(currentIdx) < curEx.warmupSetsCount;
      if (isWarmup) return currentIdx;
    }

    // If current exercise is in a superset group:
    if (curEx && curEx.supersetGroup) {
      const group = curEx.supersetGroup;
      const groupIndices = [];
      for (let i = 0; i < exercises.length; i++) {
        if (exercises[i].supersetGroup === group) groupIndices.push(i);
      }

      const curWorkSets = Math.max(0, completedCount(currentIdx) - curEx.warmupSetsCount);

      // If current exercise just finished warmups and has not completed Work Set 1 yet
      if (curProg && completedCount(currentIdx) < curEx.sets.length && curWorkSets === 0) {
        return currentIdx;
      }

      // 1. Look for any partner in group with FEWER completed work sets than current
      for (let offset = 1; offset <= groupIndices.length; offset++) {
        const idx = groupIndices[(groupIndices.indexOf(currentIdx) + offset) % groupIndices.length];
        const ex = exercises[idx];
        const pWorkSets = Math.max(0, completedCount(idx) - ex.warmupSetsCount);
        if (completedCount(idx) < ex.sets.length && pWorkSets < curWorkSets) {
          return idx;
        }
      }

      // 2. If all partners have reached this level, start next round at the first unfinished in group
      for (const idx of groupIndices) {
        const ex = exercises[idx];
        if (completedCount(idx) < ex.sets.length) {
          return idx;
        }
      }
    }

    // If not in a superset, or superset is completely done:
    if (curProg && completedCount(currentIdx) < curEx.sets.length) {
      return currentIdx;
    }

    return firstUnfinishedExercise(currentIdx + 1, completedCount);
  }

  function describeSuperset(exerciseIndex, setIndex) {
    const exercise = exercises[exerciseIndex];
    if (state === SESSION_STATES.FINISHED || !exercise?.supersetGroup || !exercise.sets[setIndex]) return null;
    const members = exercises.filter(candidate => candidate.supersetGroup === exercise.supersetGroup);
    if (members.length < 2) return null;
    const nextIndex = findNextExerciseIndex(exerciseIndex, index =>
      index === exerciseIndex
        ? Math.max(progress[index].completedSets.length, setIndex + 1)
        : progress[index].completedSets.length
    );
    return {
      group: exercise.supersetGroup,
      position: members.indexOf(exercise) + 1,
      size: members.length,
      round: setIndex < exercise.warmupSetsCount ? null : setIndex - exercise.warmupSetsCount + 1,
      totalRounds: Math.max(...members.map(member => member.workSetsCount)),
      nextExerciseName: exercises[nextIndex]?.name ?? null,
    };
  }

  function hasUnfinishedSets(index) {
    if (!Number.isInteger(index)) return false;
    const exercise = exercises[index];
    return Boolean(exercise && progress[index].completedSets.length < exercise.sets.length);
  }

  function canSelectExercise(index) {
    if (activeTimer) return false;
    if (state === SESSION_STATES.FINISHED || state === SESSION_STATES.NO_PLAN) return false;
    return hasUnfinishedSets(index);
  }

  function applyEvent(event) {
    openAdjustment = null;
    journalRevision += 1;
    journal.push(event);

    switch (event.type) {
      case EVENT_TYPES.TIMED_SET: {
        activeTimer = event.payload ? { ...event.payload } : null;
        break;
      }
      case EVENT_TYPES.START_WORKOUT: {
        state = SESSION_STATES.ACTIVE_SET;
        workoutStartTime = event.timestamp;
        intervalStart = event.timestamp;
        intervals.length = 0;
        activePauseReasons.clear();
        pauseStartedAt = null;
        selectedPendingExerciseIndex = null;
        loadSetTargets(currentExerciseIndex, 0);
        break;
      }

      case EVENT_TYPES.SELECT_EXERCISE: {
        const target = event.payload?.exerciseIndex;
        if (!canSelectExercise(target)) break;
        const targetProg = progress[target];
        const nextSetIdx = targetProg.completedSets.length;
        if (targetProg.currentSetIndex !== nextSetIdx) {
          loadSetTargets(target, nextSetIdx);
        }
        // Older journals used selection to end rest; retain that replay meaning.
        if (state === SESSION_STATES.REST && event.payload?.preserveRest === true) {
          selectedPendingExerciseIndex = target;
          break;
        }
        currentExerciseIndex = target;
        loadSetTargets(target, nextSetIdx);
        state = SESSION_STATES.ACTIVE_SET;
        restInfo = null;
        selectedPendingExerciseIndex = null;
        endPause('rest', event.timestamp);
        break;
      }

      case EVENT_TYPES.ADJUST_WEIGHT:
      case EVENT_TYPES.ADJUST_REPS:
      case EVENT_TYPES.ADJUST_RPE: {
        const prog = pendingProgress();
        if (!prog) break;
        const field = SET_ADJUSTMENTS[event.type];
        prog[field] = adjustSetValue(event.type, prog[field], event.payload.delta, pendingWeightFloor());
        break;
      }

      case EVENT_TYPES.COMPLETE_SET: {
        const prog = currentProgress();
        const exercise = currentExercise();
        if (!prog || !exercise) break;

        const setIndex = prog.currentSetIndex;
        const target = exercise.sets[setIndex];
        if (!target || prog.completedSets.length >= exercise.sets.length) break;

        if (workoutStartTime === null) {
          workoutStartTime = event.timestamp;
          if (intervalStart === null) intervalStart = event.timestamp;
        }

        const payload = event.payload;
        const completedWeight = payload?.weight !== undefined ? payload.weight : prog.currentWeight;
        const completedReps = payload?.reps !== undefined ? payload.reps : prog.currentReps;
        const completedRpe = payload?.rpe !== undefined ? payload.rpe : prog.currentRpe;
        const entryId = payload?.entryId !== undefined ? payload.entryId : (exercise.entryId ?? null);
        const setId = payload?.setId !== undefined ? payload.setId : (target?.setId ?? null);
        const repsLeft = payload?.repsLeft !== undefined ? payload.repsLeft : null;
        const setTimer = payload?.setTimer !== undefined ? payload.setTimer : null;
        const setTimerLeft = payload?.setTimerLeft ?? null;
        const userVars = payload?.userVars !== undefined ? payload.userVars : null;
        const setUnit = payload?.unit || target?.unit || unit;

        const isWarmup = setIsWarmup(exercise, setIndex);
        const completedRecord = {
          exerciseIndex: exercise.index,
          exerciseArrayIndex: currentExerciseIndex,
          exerciseName: exercise.name,
          entryId,
          exerciseId: exercise.exerciseId ?? null,
          setId,
          setIndex: setIndex + 1,
          isWarmup,
          workSetIndex: setWorkSetIndex(exercise, setIndex, target),
          warmupIndex: isWarmup ? setIndex + 1 : null,
          weight: completedWeight,
          reps: completedReps,
          rpe: completedRpe,
          repsLeft,
          setTimer,
          setTimerLeft,
          userVars,
          unit: setUnit,
          completedAt: event.timestamp,
          isImported: false,
          isUnilateral: Boolean(target?.isUnilateral),
          isAppended: Boolean(target?.isAppended),
        };
        prog.completedSets.push(completedRecord);
        const write = formatSetWrite(completedRecord);
        if (write) setWrites.push(write);
        activeTimer = null;
        selectedPendingExerciseIndex = null;

        if (allSetsDone()) {
          clearPauses(event.timestamp);
          state = SESSION_STATES.FINISHED;
          workoutEndTime = event.timestamp;
          restInfo = null;
          break;
        }

        const restDuration = setRestSeconds(target);
        if (restDuration && restDuration > 0) {
          state = SESSION_STATES.REST;
          // The upcoming set's targets are loaded now rather than when rest
          // ends, so the "Prepare" screen has real numbers to edit and what the
          // lifter changes there survives into the set itself.
          const upcomingIdx = findNextExerciseIndex(currentExerciseIndex);
          if (upcomingIdx !== -1) {
            loadSetTargets(upcomingIdx, progress[upcomingIdx].completedSets.length);
          }
          restInfo = {
            identity: `rest:${event.timestamp}`,
            startedAt: event.timestamp,
            duration: restDuration,
            endsAt: event.timestamp + restDuration * 1000,
            isPaused: false,
            pausedRemaining: null,
            nativePausedRemainingMs: hasWorkoutPause()
              ? restDuration * 1000
              : null,
          };
        } else {
          restInfo = null;
          advanceToNextSet({ timestamp: event.timestamp });
        }
        break;
      }

      case EVENT_TYPES.SKIP_WARMUP: {
        const payload = event.payload || {};
        const exerciseIndex = exercises.findIndex((exercise) =>
          exercise.index === payload.exerciseIndex &&
          (payload.entryId == null || exercise.entryId === payload.entryId)
        );
        const exercise = exercises[exerciseIndex];
        const prog = progress[exerciseIndex];
        if (!exercise || !prog) break;

        const setIndex = payload.setId != null
          ? exercise.sets.findIndex((set) => set.setId === payload.setId)
          : payload.setIndex - 1;
        const target = exercise.sets[setIndex];
        // An adoption replays the skip: a warmup the phone completed meanwhile stays, or later indexes shift.
        if (!target || !setIsWarmup(exercise, setIndex) || setIndex < prog.completedSets.length) break;

        const pendingExerciseIndex = pendingIndex();
        const pendingProg = progress[pendingExerciseIndex];
        const pendingSetIndex = state === SESSION_STATES.REST
          ? pendingProg?.completedSets.length
          : pendingProg?.currentSetIndex;
        const removesPending = pendingExerciseIndex === exerciseIndex && pendingSetIndex === setIndex;

        exercise.sets.splice(setIndex, 1);
        exercise.warmupSetsCount -= 1;
        if (setIndex < prog.currentSetIndex) prog.currentSetIndex -= 1;

        if (!removesPending) break;
        if (allSetsDone()) {
          clearPauses(event.timestamp);
          state = SESSION_STATES.FINISHED;
          workoutEndTime = event.timestamp;
          restInfo = null;
          selectedPendingExerciseIndex = null;
          break;
        }
        if (state === SESSION_STATES.REST) {
          if (selectedPendingExerciseIndex !== null && !hasUnfinishedSets(selectedPendingExerciseIndex)) {
            selectedPendingExerciseIndex = null;
          }
          const nextIndex = pendingIndex();
          if (nextIndex !== -1) {
            loadSetTargets(nextIndex, progress[nextIndex].completedSets.length);
          }
          break;
        }
        advanceToNextSet({ timestamp: event.timestamp });
        break;
      }

      case EVENT_TYPES.PAUSE_REST: {
        if (state === SESSION_STATES.REST && restInfo && !restInfo.isPaused) {
          const remainingMs = hasWorkoutPause()
            ? (restInfo.nativePausedRemainingMs ?? restInfo.endsAt - event.timestamp)
            : restInfo.endsAt - event.timestamp;
          restInfo.isPaused = true;
          restInfo.pausedRemaining = Math.ceil(remainingMs / 1000);
          beginPause('rest', event.timestamp);
        }
        break;
      }

      case EVENT_TYPES.RESUME_REST: {
        if (state === SESSION_STATES.REST && restInfo && restInfo.isPaused) {
          const remaining = restInfo.pausedRemaining ?? restInfo.duration;
          restInfo.isPaused = false;
          restInfo.endsAt = event.timestamp + remaining * 1000;
          restInfo.startedAt = event.timestamp - (restInfo.duration - remaining) * 1000;
          restInfo.pausedRemaining = null;
          if (hasWorkoutPause()) {
            restInfo.nativePausedRemainingMs = remaining * 1000;
          }
          endPause('rest', event.timestamp);
        }
        break;
      }

      case EVENT_TYPES.PAUSE_WORKOUT: {
        const reason = pauseSourceForEvent(event);
        if (
          (state === SESSION_STATES.ACTIVE_SET || state === SESSION_STATES.REST) &&
          !activePauseReasons.has(reason)
        ) {
          if (!hasWorkoutPause() && restInfo && !restInfo.isPaused) {
            // A native pause found late is dated before the rest it must not lengthen.
            restInfo.nativePausedRemainingMs = restInfo.endsAt - Math.max(event.timestamp, restInfo.startedAt);
          }
          beginPause(reason, event.timestamp);
        }
        break;
      }

      case EVENT_TYPES.RESUME_WORKOUT: {
        const reason = pauseSourceForEvent(event);
        if (activePauseReasons.has(reason)) {
          if (
            activePauseReasons.size === 1 &&
            restInfo &&
            !restInfo.isPaused &&
            Number.isFinite(restInfo.nativePausedRemainingMs)
          ) {
            restInfo.endsAt = event.timestamp + restInfo.nativePausedRemainingMs;
          }
          endPause(reason, event.timestamp);
          if (!hasWorkoutPause() && restInfo) restInfo.nativePausedRemainingMs = null;
        }
        break;
      }

      case EVENT_TYPES.ADJUST_REST: {
        if (state === SESSION_STATES.REST && restInfo) {
          adjustRest(restInfo, event.payload?.delta || 0, hasWorkoutPause());
        }
        break;
      }

      case EVENT_TYPES.NEXT_SET: {
        endPause('rest', event.timestamp);
        restInfo = null;
        advanceToNextSet({ keepAdjustments: true, timestamp: event.timestamp });
        break;
      }

      case EVENT_TYPES.FINISH_WORKOUT: {
        clearPauses(event.timestamp);
        state = SESSION_STATES.FINISHED;
        if (workoutEndTime === null) {
          workoutEndTime = event.timestamp;
        }
        restInfo = null;
        selectedPendingExerciseIndex = null;
        break;
      }

      case EVENT_TYPES.CANCEL_WORKOUT: {
        state = exercises.length === 0 ? SESSION_STATES.NO_PLAN : SESSION_STATES.READY;
        workoutStartTime = null;
        workoutEndTime = null;
        totalPausedWorkoutDurationMs = 0;
        pauseStartedAt = null;
        activePauseReasons.clear();
        restInfo = null;
        selectedPendingExerciseIndex = null;
        intervals.length = 0;
        activeTimer = null;
        intervalStart = null;
        currentExerciseIndex = 0;
        progress.forEach((prog, i) => {
          prog.completedSets = [];
          prog.currentSetIndex = 0;
          prog.currentWeight = initialWeightFor(exercises[i].sets[0]);
          prog.currentReps = exercises[i].sets[0]?.targetReps ?? null;
          prog.currentRpe = setTargetRpe(exercises[i].sets[0]);
        });
        setWrites.length = 0;
        journal = [];
        break;
      }

      case EVENT_TYPES.CORRECT_SET: {
        const { setId, weight, reps } = event.payload || {};
        if (setId) {
          for (const prog of progress) {
            const idx = prog.completedSets.findIndex((s) => s.setId === setId);
            if (idx !== -1) {
              const prev = prog.completedSets[idx];
              const updated = {
                ...prev,
                ...(weight !== undefined && weight !== null ? { weight } : {}),
                ...(reps !== undefined && reps !== null ? { reps } : {}),
              };
              prog.completedSets[idx] = updated;
              const write = formatSetWrite(updated);
              if (write) setWrites.push(write);
              break;
            }
          }
        }
        break;
      }

      case EVENT_TYPES.ADD_SET: {
        const { exerciseIndex, setId } = event.payload || {};
        const exercise = exercises[exerciseIndex];
        const prog = progress[exerciseIndex];
        if (!exercise || !prog || !setId) break;
        const before = exercise.sets.length;
        let templateIdx = -1;
        for (let i = before - 1; i >= 0; i--) {
          if (!setIsWarmup(exercise, i)) {
            templateIdx = i;
            break;
          }
        }
        if (templateIdx === -1 && before > 0) templateIdx = before - 1;
        const template = templateIdx >= 0 ? exercise.sets[templateIdx] : {};
        const templateWasWarmup = templateIdx >= 0 && setIsWarmup(exercise, templateIdx);
        exercise.workSetsCount += 1;
        exercise.sets.push({
          ...template,
          index: undefined,
          setId,
          serverIndex: null,
          targetWeightPercent: templateWasWarmup ? (template.targetWeightPercent ?? null) : null,
          workSetIndex: exercise.workSetsCount,
          completed: null,
          isAppended: true,
        });
        if (state === SESSION_STATES.FINISHED) {
          state = SESSION_STATES.ACTIVE_SET;
          workoutEndTime = null;
          restInfo = null;
          selectedPendingExerciseIndex = null;
          currentExerciseIndex = exerciseIndex;
          loadSetTargets(exerciseIndex, prog.completedSets.length);
        } else if (prog.completedSets.length === before) {
          loadSetTargets(exerciseIndex, before);
        }
        break;
      }

      case EVENT_TYPES.LOCAL_COMPLETIONS: {
        const completions = event.payload?.completions || [];
        for (const record of completions) {
          if (!record.setId) continue;
          for (const prog of progress) {
            const idx = prog.completedSets.findIndex((s) => s.setId === record.setId);
            if (idx !== -1) {
              const prev = prog.completedSets[idx];
              prog.completedSets[idx] = {
                ...prev,
                isImported: false,
                ...(Number.isFinite(record.completedAt) ? { completedAt: record.completedAt } : {}),
              };
              break;
            }
          }
        }
        break;
      }
    }
  }

  /** What an adjustment of `type` changes right now, or null when it would change nothing. */
  function adjustmentState(type) {
    if (type === EVENT_TYPES.ADJUST_REST) {
      if (state !== SESSION_STATES.REST || !restInfo) return null;
      const workoutPaused = hasWorkoutPause();
      return {
        target: [restInfo, workoutPaused],
        workoutPaused,
        value: REST_ADJUSTED_FIELDS.map((field) => restInfo[field]),
      };
    }
    const prog = pendingProgress();
    if (!prog) return null;
    return {
      target: [state, prog, prog.currentSetIndex],
      value: [prog[SET_ADJUSTMENTS[type]]],
      weightFloor: pendingWeightFloor(),
    };
  }

  function projectAdjustment(type, start, delta) {
    if (type !== EVENT_TYPES.ADJUST_REST) return [adjustSetValue(type, start.value[0], delta, start.weightFloor)];
    const rest = {};
    REST_ADJUSTED_FIELDS.forEach((field, index) => { rest[field] = start.value[index]; });
    adjustRest(rest, delta, start.workoutPaused);
    return REST_ADJUSTED_FIELDS.map((field) => rest[field]);
  }

  const sameItems = (a, b) => a.length === b.length && a.every((item, index) => item === b[index]);

  /**
   * Applies a live adjustment, folding it into the previous journal event when that event
   * adjusted the same value of the same set and one event with the summed delta, replayed
   * from the state before the first tap, lands exactly where the taps did. Clamping can
   * break that (a weight held at zero), and then the tap keeps its own event.
   */
  function applyAdjustment(event) {
    const run = openAdjustment;
    const start = adjustmentState(event.type);
    const mergeable = Boolean(run && start && run.event.type === event.type
      && journal[journal.length - 1] === run.event && sameItems(run.start.target, start.target));
    applyEvent(event);
    if (!start) return;
    if (mergeable) {
      const delta = run.event.payload.delta + event.payload.delta;
      if (sameItems(projectAdjustment(event.type, run.start, delta), adjustmentState(event.type).value)) {
        const merged = { ...event, payload: { ...event.payload, delta } };
        journal[journal.length - 2] = merged;
        journal.pop();
        openAdjustment = { start: run.start, event: merged };
        return;
      }
    }
    openAdjustment = { start, event };
  }

  function beginPause(reason, timestamp) {
    if (activePauseReasons.has(reason)) return;
    if (activePauseReasons.size === 0) {
      if (activeTimer && activeTimer.pausedAt === null) activeTimer.pausedAt = timestamp;
      pauseStartedAt = timestamp;
      if (intervalStart !== null) {
        intervals.push([intervalStart, timestamp]);
        intervalStart = null;
      }
    }
    activePauseReasons.add(reason);
  }

  function endPause(reason, timestamp) {
    if (!activePauseReasons.delete(reason)) return;
    if (activePauseReasons.size === 0) {
      resumeTimerClock(timestamp);
      if (pauseStartedAt !== null) {
        totalPausedWorkoutDurationMs += Math.max(0, timestamp - pauseStartedAt);
        pauseStartedAt = null;
      }
      if (intervalStart === null && (state === SESSION_STATES.ACTIVE_SET || state === SESSION_STATES.REST)) {
        intervalStart = timestamp;
      }
    }
  }

  function clearPauses(timestamp) {
    if (pauseStartedAt !== null) {
      totalPausedWorkoutDurationMs += Math.max(0, timestamp - pauseStartedAt);
    }
    pauseStartedAt = null;
    activePauseReasons.clear();
  }

  function resumeTimerClock(timestamp) {
    if (!activeTimer || activeTimer.manualPaused || activeTimer.pausedAt === null) return;
    activeTimer.startedAt += Math.max(0, timestamp - activeTimer.pausedAt);
    activeTimer.pausedAt = null;
  }

  function getPendingTargetSet() {
    const idx = pendingIndex();
    const exercise = exercises[idx];
    const prog = progress[idx];
    if (!exercise || !prog) return null;
    const setIdx = state === SESSION_STATES.REST ? prog.completedSets.length : prog.currentSetIndex;
    return exercise.sets[setIdx] || null;
  }

  function isTimedSet() {
    if (state !== SESSION_STATES.ACTIVE_SET && state !== SESSION_STATES.REST) return false;
    const target = getPendingTargetSet();
    return Boolean(target && Number.isFinite(target.setTimer) && target.setTimer > 0);
  }

  function hasActiveTimer() {
    if (!activeTimer || activeTimer.phase === 'READY') return false;
    return isTimedSet();
  }

  function timedView(timestamp) {
    if (state !== SESSION_STATES.ACTIVE_SET && state !== SESSION_STATES.REST) return null;
    const target = getPendingTargetSet();
    if (!Number.isFinite(target?.setTimer) || target.setTimer <= 0) return null;
    const timer = activeTimer;
    const elapsed = timer ? Math.max(0, Math.floor(((timer.pausedAt ?? timestamp) - timer.startedAt) / 1000)) : 0;
    return {
      phase: timer?.phase || 'READY', side: timer?.side ?? (target.isUnilateral ? 'LEFT' : null),
      remaining: timer?.phase === 'REST' ? restRemaining(timestamp)
        : timer ? (timer.phase === 'GET_READY' ? timer.readySeconds : timer.targetSeconds) - elapsed : target.setTimer,
      elapsedSeconds: timer?.phase === 'WORK' ? elapsed : 0,
      targetSeconds: timer?.targetSeconds ?? target.setTimer,
      preparationSeconds: timer?.readySeconds ?? 0,
      isPaused: Boolean(timer?.manualPaused || activePauseReasons.size),
      isWorkoutPaused: hasWorkoutPause(),
      completedLeftSeconds: timer?.completedLeftSeconds ?? null,
    };
  }

  function restRemaining(timestamp) {
    if (!restInfo) return 0;
    if (restInfo.isPaused) return restInfo.pausedRemaining ?? 0;
    if (hasWorkoutPause() && Number.isFinite(restInfo.nativePausedRemainingMs)) {
      return Math.ceil(restInfo.nativePausedRemainingMs / 1000);
    }
    return Math.ceil((restInfo.endsAt - timestamp) / 1000);
  }

  function writeTimer(timer, timestamp) {
    applyEvent({ type: EVENT_TYPES.TIMED_SET, payload: timer, timestamp });
  }

  function startTimerSide(side, target, timestamp, readySeconds, completedLeftSeconds = null) {
    writeTimer({
      phase: readySeconds > 0 ? 'GET_READY' : 'WORK', side,
      startedAt: timestamp, targetSeconds: target.setTimer, readySeconds,
      completedLeftSeconds, manualPaused: false,
      pausedAt: activePauseReasons.size ? timestamp : null,
    }, timestamp);
  }

  function advanceToNextSet({ keepAdjustments = false, timestamp = null } = {}) {
    const nextIdx = (selectedPendingExerciseIndex !== null && hasUnfinishedSets(selectedPendingExerciseIndex))
      ? selectedPendingExerciseIndex
      : findNextExerciseIndex(currentExerciseIndex);
    selectedPendingExerciseIndex = null;
    if (nextIdx === -1) {
      state = SESSION_STATES.FINISHED;
      if (Number.isFinite(timestamp)) {
        clearPauses(timestamp);
        workoutEndTime = timestamp;
      }
      return;
    }

    currentExerciseIndex = nextIdx;
    const nextSetIdx = progress[nextIdx].completedSets.length;
    // Coming out of rest the targets are already loaded, and reloading them
    // would silently undo whatever was set on the "Prepare" screen.
    if (!keepAdjustments || progress[nextIdx].currentSetIndex !== nextSetIdx) {
      loadSetTargets(nextIdx, nextSetIdx);
    }
    state = SESSION_STATES.ACTIVE_SET;
  }

  for (const event of initialJournal) {
    applyEvent(event);
  }

  function findLatestCompletedSet() {
    let latest = null;
    for (let i = 0; i < progress.length; i++) {
      const list = progress[i].completedSets;
      for (let j = 0; j < list.length; j++) {
        const item = list[j];
        if (latest === null || item.completedAt >= latest.completedAt) {
          latest = item;
        }
      }
    }
    return latest;
  }

  function findCompletedSetById(setId) {
    for (let i = 0; i < progress.length; i++) {
      const list = progress[i].completedSets;
      for (let j = 0; j < list.length; j++) {
        if (list[j].setId === setId) return list[j];
      }
    }
    return null;
  }

  function getEffectiveStartTime() {
    if (workoutStartTime !== null) return workoutStartTime;
    let earliest = null;
    for (let i = 0; i < progress.length; i++) {
      const list = progress[i].completedSets;
      for (let j = 0; j < list.length; j++) {
        const t = list[j].completedAt;
        if (earliest === null || t < earliest) earliest = t;
      }
    }
    return earliest;
  }

  function computeElapsedSeconds(effectiveStartTime, now) {
    if (effectiveStartTime === null) return 0;
    const endOrNow = workoutEndTime ?? now;
    const currentPauseMs = pauseStartedAt !== null ? Math.max(0, endOrNow - pauseStartedAt) : 0;
    const activeElapsedMs = Math.max(
      0,
      endOrNow - effectiveStartTime - totalPausedWorkoutDurationMs - currentPauseMs
    );
    return Math.floor(activeElapsedMs / 1000);
  }

  /**
   * The upcoming set as the "Prepare" screen needs it: which exercise, which
   * set of it, and the editable weight / reps / RPE. During an active set this
   * is simply the current set, so one screen can render either state.
   */
  function describePendingSet(previous = undefined) {
    const idx = pendingIndex();
    const exercise = exercises[idx];
    const prog = progress[idx];
    if (!exercise || !prog) return null;

    const setIdx = state === SESSION_STATES.REST ? prog.completedSets.length : prog.currentSetIndex;
    const prev = previous === undefined ? findLatestCompletedSet() : previous;
    // Superset partners have independent numeric targets.
    const previousForExercise = prog.completedSets[prog.completedSets.length - 1];
    const set = describeSet(exercise, prog, setIdx);
    const raw = exercise.raw;
    return {
      exerciseIndex: idx,
      exerciseName: exercise.name,
      get exerciseDetails() {
        return getExerciseDetails(idx);
      },
      exerciseImageUrl: raw.imageUrl ?? null,
      equipment: raw.equipment || null,
      loadingEquipment: raw.loadingEquipment || null,
      supersetGroup: exercise.supersetGroup ?? null,
      supersetContext: describeSuperset(idx, setIdx),
      setIndex: setIdx,
      totalSets: exercise.sets.length,
      setsDots: exercise.sets.map((_, i) =>
        i < prog.completedSets.length ? 'completed' : i === setIdx ? 'active' : 'pending'
      ),
      set,
      changes: prev ? {
        exercise: prev.exerciseArrayIndex !== idx,
        weight: Boolean(previousForExercise && previousForExercise.weight !== set.weight),
        reps: Boolean(previousForExercise && previousForExercise.reps !== set.reps),
        rpe: Boolean(previousForExercise && previousForExercise.rpe !== set.rpe),
      } : {
        exercise: false,
        weight: false,
        reps: false,
        rpe: false,
      },
    };
  }

  function isAdjustable() {
    return state === SESSION_STATES.ACTIVE_SET || state === SESSION_STATES.REST;
  }

  function allCompletedSets() {
    return progress
      .flatMap((prog) => prog.completedSets)
      .sort((a, b) => a.completedAt - b.completedAt);
  }

  function canAddSet(exerciseIndex) {
    if (!Number.isInteger(exerciseIndex) || !exercises[exerciseIndex]) return false;
    if (workoutStartTime === null) return false;
    if (journal.some((event) => event.type === EVENT_TYPES.FINISH_WORKOUT)) return false;
    return state === SESSION_STATES.ACTIVE_SET || state === SESSION_STATES.REST || state === SESSION_STATES.FINISHED;
  }

  function usedSetIds() {
    return new Set(exercises.flatMap((exercise) => exercise.sets.map((set) => set.setId)).filter(Boolean));
  }

  // Liftosaur's own ids are six lowercase letters; the account only needs this one not to repeat.
  function newSetId() {
    const used = usedSetIds();
    for (let attempt = 0; attempt < 20; attempt++) {
      let id = '';
      for (let i = 0; i < 6; i++) id += String.fromCharCode(97 + Math.floor(Math.random() * 26));
      if (!used.has(id)) return id;
    }
    return null;
  }

  function getLatestCompletedSet() {
    const completed = allCompletedSets();
    if (completed.length === 0) return null;
    const localSets = completed.filter((s) => !s.isImported);
    // Any local completion happened after the imported baseline. Adoption only
    // carries this provenance when the server has no newly completed set.
    if (localSets.length > 0) return localSets[localSets.length - 1];
    return completed.length === 1
      ? completed[0]
      : { isAmbiguous: true, reason: 'Imported order unknown' };
  }

  function canCorrectLastSet() {
    if (state === SESSION_STATES.FINISHED || state === SESSION_STATES.NO_PLAN) {
      return { allowed: false, reason: state === SESSION_STATES.FINISHED ? 'Session finished' : 'No plan' };
    }
    const latest = getLatestCompletedSet();
    if (!latest) {
      return { allowed: false, reason: 'No completed sets' };
    }
    if (latest.isAmbiguous) {
      return { allowed: false, reason: latest.reason };
    }
    if (latest.isUnilateral || latest.repsLeft !== null) {
      return { allowed: false, reason: 'Unilateral repetitions unsupported' };
    }
    if (
      !latest.setId ||
      latest.weight === null ||
      latest.weight === undefined ||
      !Number.isFinite(latest.weight) ||
      latest.reps === null ||
      latest.reps === undefined ||
      !Number.isInteger(latest.reps) ||
      latest.reps < 0
    ) {
      return { allowed: false, reason: 'Missing required values' };
    }
    const target = exercises.flatMap((exercise) => exercise.sets).find((set) => set.setId === latest.setId);
    return {
      allowed: true,
      set: { ...latest },
      minWeight: Math.min(weightFloorFor(target?.targetWeight), weightFloorFor(latest.weight)),
    };
  }

  function correctSet({ setId, weight, reps, timestamp = Date.now() } = {}) {
    if (state === SESSION_STATES.FINISHED || state === SESSION_STATES.NO_PLAN) return false;
    const check = canCorrectLastSet();
    if (!check.allowed || !check.set || check.set.setId !== setId) return false;
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < check.minWeight) return false;
    if (typeof reps !== 'number' || !Number.isInteger(reps) || reps < 0) return false;

    const target = findCompletedSetById(setId);
    if (!target) return false;
    if (target.weight === weight && target.reps === reps) return true;
    applyEvent({
      type: EVENT_TYPES.CORRECT_SET,
      payload: {
        setId,
        entryId: target.entryId,
        exerciseIndex: target.exerciseIndex,
        setIndex: target.setIndex,
        prevWeight: target.weight,
        prevReps: target.reps,
        weight,
        reps,
      },
      timestamp,
    });
    return true;
  }

  function rollbackLastCorrection() {
    const lastEvent = journal[journal.length - 1];
    if (!lastEvent || lastEvent.type !== EVENT_TYPES.CORRECT_SET) return false;
    openAdjustment = null;
    journalRevision += 1;
    journal.pop();
    setWrites.pop();
    const { setId, prevWeight, prevReps } = lastEvent.payload || {};
    for (const prog of progress) {
      const idx = prog.completedSets.findIndex((s) => s.setId === setId);
      if (idx !== -1) {
        const prev = prog.completedSets[idx];
        prog.completedSets[idx] = {
          ...prev,
          ...(prevWeight !== undefined ? { weight: prevWeight } : {}),
          ...(prevReps !== undefined ? { reps: prevReps } : {}),
        };
        break;
      }
    }
    return true;
  }

  function getLocalCompletions() {
    return allCompletedSets()
      .filter((s) => !s.isImported && s.setId)
      .map((s) => ({
        setId: s.setId,
        completedAt: s.completedAt,
      }));
  }

  function describeSet(exercise, prog, setIdx) {
    const raw = exercise?.raw || null;
    const target = exercise?.sets[setIdx] || null;
    const isWarmup = Boolean(target && setIsWarmup(exercise, setIdx));
    return {
      entryId: exercise?.entryId ?? null,
      exerciseId: exercise?.exerciseId ?? null,
      hasUpdateScript: Boolean(raw?.hasUpdateScript),
      promptedVars: raw?.promptedVars ?? null,
      setId: target?.setId ?? null,
      serverIndex: target ? setServerIndex(target) : null,
      isWarmup,
      warmupIndex: isWarmup ? setIdx + 1 : null,
      totalWarmups: target ? exercise.warmupSetsCount : 0,
      workSetIndex: target ? setWorkSetIndex(exercise, setIdx, target) : null,
      totalWorkSets: exercise?.workSetsCount ?? 0,
      targetWeightPercent: target && (isWarmup || target.isAppended) ? (target.targetWeightPercent ?? null) : null,
      originalWeight: target?.originalWeight ?? null,
      plates: target?.plates ?? null,
      logRpe: Boolean(target?.logRpe),
      askWeight: Boolean(target?.askWeight),
      isUnilateral: Boolean(target?.isUnilateral),
      setTimer: target?.setTimer ?? null,
      completed: target?.completed ?? null,
      supersetGroup: exercise?.supersetGroup ?? null,
      weight: prog?.currentWeight ?? null,
      reps: prog?.currentReps ?? null,
      rpe: prog?.currentRpe ?? null,
      targetWeight: target?.targetWeight ?? null,
      targetReps: target?.targetReps ?? null,
      targetRepsMax: target?.targetRepsMax ?? null,
      targetRpe: target ? setTargetRpe(target) : null,
      isAmrap: Boolean(target?.isAmrap),
      restSeconds: setRestSeconds(target),
      unit: target?.unit || unit,
    };
  }

  function buildOverviewExercises(sc) {
    const snap = sc.overviewSnapshot;
    return exercises.map((ex, idx) => {
      const s = snap[idx];
      const setsDots = new Array(s.totalSets);
      for (let setIdx = 0; setIdx < s.totalSets; setIdx++) {
        if (setIdx < s.completedSetsCount) {
          setsDots[setIdx] = 'completed';
        } else if (idx === sc.currentExerciseIndex && setIdx === s.currentSetIndex && sc.state === SESSION_STATES.ACTIVE_SET) {
          setsDots[setIdx] = 'active';
        } else {
          setsDots[setIdx] = 'pending';
        }
      }
      return {
        index: idx,
        id: ex.id,
        entryId: ex.entryId ?? null,
        exerciseId: ex.exerciseId ?? null,
        name: ex.name,
        imageUrl: ex.raw.imageUrl ?? null,
        supersetGroup: ex.supersetGroup,
        warmupSetsCount: s.warmupSetsCount,
        workSetsCount: s.workSetsCount,
        totalSets: s.totalSets,
        completedSetsCount: s.completedSetsCount,
        setsDots,
        prescriptionSummary: summarizeSets(s.warmupSetsCount, s.workSetsCount, s.firstWorkSet, unit),
      };
    });
  }

  let cachedStatic = null;
  let cachedStaticRev = -1;
  let cachedView = null;
  let cachedViewRev = -1;
  let cachedViewElapsed = -1;
  let cachedViewRestRem = null;
  let cachedViewTimedElap = null;

  function buildStaticView() {
    let totalVolume = 0;
    let totalCompletedSetsCount = 0;
    let earliestCompletedAt = null;
    let latestCompleted = null;
    const overviewSnapshot = new Array(progress.length);
    const completedSnapshot = [];
    for (let i = 0; i < progress.length; i++) {
      const ex = exercises[i];
      const list = progress[i].completedSets;
      overviewSnapshot[i] = {
        completedSetsCount: list.length,
        currentSetIndex: progress[i].currentSetIndex,
        warmupSetsCount: ex.warmupSetsCount,
        workSetsCount: ex.workSetsCount,
        totalSets: ex.sets.length,
        firstWorkSet: ex.sets[ex.warmupSetsCount] || null,
      };
      totalCompletedSetsCount += list.length;
      for (let j = 0; j < list.length; j++) {
        const set = list[j];
        completedSnapshot.push(set);
        totalVolume += (set.weight || 0) * (set.reps || 0);
        if (earliestCompletedAt === null || set.completedAt < earliestCompletedAt) {
          earliestCompletedAt = set.completedAt;
        }
        if (latestCompleted === null || set.completedAt >= latestCompleted.completedAt) {
          latestCompleted = set;
        }
      }
    }

    const effectiveStartTime = workoutStartTime ?? earliestCompletedAt;
    const exercise = currentExercise();
    const prog = currentProgress();
    const hasExercise = Boolean(exercise && prog);
    const pending = hasExercise ? describePendingSet(latestCompleted) : null;
    const pendingSet = pending?.set || null;
    const workoutPaused = hasWorkoutPause();

    const hasTimedSet =
      (state === SESSION_STATES.ACTIVE_SET || state === SESSION_STATES.REST) &&
      Number.isFinite(pendingSet?.setTimer) &&
      pendingSet.setTimer > 0;
    const readyTimedSet = hasTimedSet && !activeTimer
      ? {
          phase: 'READY',
          side: pendingSet.isUnilateral ? 'LEFT' : null,
          remaining: pendingSet.setTimer,
          elapsedSeconds: 0,
          targetSeconds: pendingSet.setTimer,
          preparationSeconds: 0,
          isPaused: Boolean(activePauseReasons.size),
          isWorkoutPaused: workoutPaused,
          completedLeftSeconds: null,
        }
      : null;

    let restStatic = null;
    if (restInfo) {
      restStatic = {
        identity: restInfo.identity,
        duration: restInfo.duration,
        isManuallyPaused: Boolean(restInfo.isPaused),
        isPaused: Boolean(restInfo.isPaused || workoutPaused),
        isWorkoutPaused: workoutPaused,
        pausedRemaining: restInfo.pausedRemaining ?? null,
        startedAt: restInfo.startedAt,
        endsAt: restInfo.endsAt,
        isTransitionToNextExercise: pending ? pending.exerciseIndex !== currentExerciseIndex : false,
        pendingExerciseIndex: pending ? pending.exerciseIndex : null,
        nextExerciseName: pending?.exerciseName ?? null,
        nextExerciseImageUrl: pending?.exerciseImageUrl ?? null,
        nextEquipment: pending?.equipment ?? null,
        nextSetIndex: pending?.setIndex ?? null,
        nextTotalSets: pending?.totalSets ?? null,
        nextIsWarmup: Boolean(pendingSet?.isWarmup),
        nextWarmupIndex: pendingSet?.warmupIndex ?? null,
        nextTotalWarmups: pendingSet?.totalWarmups ?? 0,
        nextWorkSetIndex: pendingSet?.workSetIndex ?? null,
        nextTotalWorkSets: pendingSet?.totalWorkSets ?? 0,
        nextTargetWeight: pendingSet?.weight ?? null,
        nextTargetReps: pendingSet?.reps ?? null,
        nextTargetRepsMax: pendingSet?.targetRepsMax ?? null,
        nextTargetRpe: pendingSet?.targetRpe ?? null,
        nextIsAmrap: Boolean(pendingSet?.isAmrap),
        nextLogRpe: Boolean(pendingSet?.logRpe),
        nextTargetWeightPercent: pendingSet?.targetWeightPercent ?? null,
        nextPlates: pendingSet?.plates ?? null,
        nextUnit: pendingSet?.unit ?? unit,
        nextSupersetGroup: pending?.supersetGroup ?? null,
        nextSupersetContext: pending?.supersetContext ?? null,
      };
    }

    return {
      state,
      effectiveStartTime,
      endedAt: workoutEndTime,
      isWorkoutPaused: workoutPaused,
      isManualWorkoutPaused: activePauseReasons.has('manual-workout'),
      isNativeWorkoutPaused: activePauseReasons.has('native-workout'),
      totalVolume,
      totalCompletedSetsCount,
      hasExercise,
      currentExerciseIndex: hasExercise ? currentExerciseIndex : 0,
      exerciseId: hasExercise ? (exercise.exerciseId || exercise.id) : null,
      entryId: hasExercise ? (exercise.entryId ?? exercise.id) : null,
      exerciseName: hasExercise ? exercise.name : null,
      exerciseImageUrl: hasExercise ? (exercise.raw.imageUrl ?? null) : null,
      loadingEquipment: hasExercise ? (exercise.raw.loadingEquipment || null) : null,
      supersetGroup: hasExercise ? exercise.supersetGroup : null,
      supersetContext: hasExercise ? describeSuperset(currentExerciseIndex, prog.currentSetIndex) : null,
      totalSets: hasExercise ? exercise.sets.length : 0,
      currentSetIndex: hasExercise ? prog.currentSetIndex : 0,
      exerciseSetsDots: hasExercise
        ? exercise.sets.map((_, setIdx) => {
            if (setIdx < prog.completedSets.length) return 'completed';
            if (setIdx === prog.currentSetIndex && state === SESSION_STATES.ACTIVE_SET) return 'active';
            return 'pending';
          })
        : [],
      currentSet: hasExercise ? describeSet(exercise, prog, prog.currentSetIndex) : null,
      completedSets: hasExercise ? [...prog.completedSets] : [],
      pending,
      pendingSet,
      hasTimedSet,
      readyTimedSet,
      restStatic,
      overviewSnapshot,
      completedSnapshot,
      overviewExercises: undefined,
      allCompletedSets: undefined,
    };
  }

  function buildRestForTime(rs, remaining) {
    const nextIdx = rs.pendingExerciseIndex;
    return {
      identity: rs.identity,
      duration: rs.duration,
      remaining,
      isPaused: rs.isPaused,
      isWorkoutPaused: rs.isWorkoutPaused,
      pausedRemaining: rs.pausedRemaining,
      isOvertime: !rs.isManuallyPaused && remaining <= 0,
      startedAt: rs.startedAt,
      endsAt: rs.endsAt,
      isTransitionToNextExercise: rs.isTransitionToNextExercise,
      nextExerciseName: rs.nextExerciseName,
      get nextExerciseDetails() {
        return nextIdx === null ? null : getExerciseDetails(nextIdx);
      },
      nextExerciseImageUrl: rs.nextExerciseImageUrl,
      nextEquipment: rs.nextEquipment,
      nextSetIndex: rs.nextSetIndex,
      nextTotalSets: rs.nextTotalSets,
      nextIsWarmup: rs.nextIsWarmup,
      nextWarmupIndex: rs.nextWarmupIndex,
      nextTotalWarmups: rs.nextTotalWarmups,
      nextWorkSetIndex: rs.nextWorkSetIndex,
      nextTotalWorkSets: rs.nextTotalWorkSets,
      nextTargetWeight: rs.nextTargetWeight,
      nextTargetReps: rs.nextTargetReps,
      nextTargetRepsMax: rs.nextTargetRepsMax,
      nextTargetRpe: rs.nextTargetRpe,
      nextIsAmrap: rs.nextIsAmrap,
      nextLogRpe: rs.nextLogRpe,
      nextTargetWeightPercent: rs.nextTargetWeightPercent,
      nextPlates: rs.nextPlates,
      nextUnit: rs.nextUnit,
      nextSupersetGroup: rs.nextSupersetGroup,
      nextSupersetContext: rs.nextSupersetContext,
    };
  }

  function buildTimedForTime(sc, restRem, timedElap) {
    if (!sc.hasTimedSet) return null;
    if (!activeTimer) return sc.readyTimedSet;
    const timer = activeTimer;
    return {
      phase: timer.phase || 'READY',
      side: timer.side ?? (sc.pendingSet.isUnilateral ? 'LEFT' : null),
      remaining: timer.phase === 'REST'
        ? (restRem ?? 0)
        : (timer.phase === 'GET_READY' ? timer.readySeconds : timer.targetSeconds) - timedElap,
      elapsedSeconds: timer.phase === 'WORK' ? timedElap : 0,
      targetSeconds: timer.targetSeconds ?? sc.pendingSet.setTimer,
      preparationSeconds: timer.readySeconds ?? 0,
      isPaused: Boolean(timer.manualPaused || activePauseReasons.size),
      isWorkoutPaused: sc.isWorkoutPaused,
      completedLeftSeconds: timer.completedLeftSeconds ?? null,
    };
  }

  function readOverviewExercises(sc) {
    if (sc.overviewExercises === undefined) {
      sc.overviewExercises = buildOverviewExercises(sc);
      sc.overviewSnapshot = null;
    }
    return sc.overviewExercises;
  }

  function readAllCompletedSets(sc) {
    if (sc.allCompletedSets === undefined) {
      sc.allCompletedSets = sc.completedSnapshot.sort((a, b) => a.completedAt - b.completedAt);
      sc.completedSnapshot = null;
    }
    return sc.allCompletedSets;
  }

  function buildViewObject(sc, elapsedSeconds, restRem, timedElap) {
    const timedSet = buildTimedForTime(sc, restRem, timedElap);
    const rest = sc.restStatic ? buildRestForTime(sc.restStatic, restRem) : null;
    if (sc.hasExercise) {
      const exIdx = sc.currentExerciseIndex;
      return {
        timedSet,
        state: sc.state,
        unit,
        programId: planProgramId,
        programName: planProgramName,
        dayName: planDayName,
        week: planWeek,
        dayInWeek: planDayInWeek,
        programVersion: planProgramVersion,
        elapsedSeconds,
        startedAt: sc.effectiveStartTime,
        endedAt: sc.endedAt,
        isWorkoutPaused: sc.isWorkoutPaused,
        isManualWorkoutPaused: sc.isManualWorkoutPaused,
        isNativeWorkoutPaused: sc.isNativeWorkoutPaused,
        totalVolume: sc.totalVolume,
        totalCompletedSetsCount: sc.totalCompletedSetsCount,
        totalExercises: exercises.length,
        get overviewExercises() {
          return readOverviewExercises(sc);
        },
        get allCompletedSets() {
          return readAllCompletedSets(sc);
        },
        currentExerciseIndex: sc.currentExerciseIndex,
        exerciseId: sc.exerciseId,
        entryId: sc.entryId,
        exerciseName: sc.exerciseName,
        get exerciseDetails() {
          return getExerciseDetails(exIdx);
        },
        exerciseImageUrl: sc.exerciseImageUrl,
        loadingEquipment: sc.loadingEquipment,
        supersetGroup: sc.supersetGroup,
        supersetContext: sc.supersetContext,
        totalSets: sc.totalSets,
        currentSetIndex: sc.currentSetIndex,
        exerciseSetsDots: sc.exerciseSetsDots,
        currentSet: sc.currentSet,
        completedSets: sc.completedSets,
        pending: sc.pending,
        rest,
      };
    }
    return {
      timedSet,
      state: sc.state,
      unit,
      programId: planProgramId,
      programName: planProgramName,
      dayName: planDayName,
      week: planWeek,
      dayInWeek: planDayInWeek,
      programVersion: planProgramVersion,
      elapsedSeconds,
      startedAt: sc.effectiveStartTime,
      endedAt: sc.endedAt,
      isWorkoutPaused: sc.isWorkoutPaused,
      isManualWorkoutPaused: sc.isManualWorkoutPaused,
      isNativeWorkoutPaused: sc.isNativeWorkoutPaused,
      totalVolume: sc.totalVolume,
      totalCompletedSetsCount: sc.totalCompletedSetsCount,
      totalExercises: exercises.length,
      get overviewExercises() {
        return readOverviewExercises(sc);
      },
      get allCompletedSets() {
        return readAllCompletedSets(sc);
      },
      currentExerciseIndex: 0,
      exerciseId: null,
      entryId: null,
      exerciseName: null,
      supersetGroup: null,
      supersetContext: null,
      totalSets: 0,
      currentSetIndex: 0,
      exerciseSetsDots: [],
      currentSet: null,
      completedSets: [],
      rest: null,
    };
  }

  return {
    state: () => state,
    getStartedAt: () => getEffectiveStartTime(),
    getEndedAt: () => workoutEndTime,
    getProgramId: () => planProgramId,
    getCurrentExerciseIndex: () => currentExerciseIndex,
    getTotalExercises: () => exercises.length,
    isWorkoutPaused: () => hasWorkoutPause(),
    hasActiveTimer: () => hasActiveTimer(),
    isTimedSet: () => isTimedSet(),
    hasPendingSet: () => getPendingTargetSet() !== null,
    getPendingEntryId: () => {
      const ex = exercises[pendingIndex()];
      return ex ? (ex.entryId ?? null) : null;
    },
    getCurrentEntryId: () => {
      const ex = currentExercise();
      return ex ? (ex.entryId ?? ex.id) : null;
    },
    getElapsedSeconds: (now = Date.now()) => computeElapsedSeconds(getEffectiveStartTime(), now),
    getRestRemaining: (now = Date.now()) => (restInfo ? restRemaining(now) : null),
    getRestTotal: () => (restInfo ? restInfo.duration : null),
    isRestPaused: () => Boolean(restInfo && (restInfo.isPaused || hasWorkoutPause())),
    isRestOvertime: (now = Date.now()) => Boolean(restInfo && !restInfo.isPaused && restRemaining(now) <= 0),
    getRestTiming: (now = Date.now()) => {
      if (!restInfo) return null;
      const remaining = restRemaining(now);
      return {
        remaining,
        total: restInfo.duration,
        paused: Boolean(restInfo.isPaused || hasWorkoutPause()),
        overtime: !restInfo.isPaused && remaining <= 0,
      };
    },
    getJournalLength: () => journal.length,
    getCompletedSetCount: () => {
      let total = 0;
      for (let i = 0; i < progress.length; i++) total += progress[i].completedSets.length;
      return total;
    },
    getWorkoutSetWritesCount: () => setWrites.length,

    view(now = Date.now()) {
      let didFullBuild = false;
      if (cachedStatic === null || cachedStaticRev !== journalRevision) {
        cachedStatic = buildStaticView();
        cachedStaticRev = journalRevision;
        cachedView = null;
        didFullBuild = true;
      }

      const elapsedSeconds = computeElapsedSeconds(cachedStatic.effectiveStartTime, now);
      const restRem = restInfo ? restRemaining(now) : null;
      const timedElap = cachedStatic.hasTimedSet && activeTimer
        ? Math.max(0, Math.floor(((activeTimer.pausedAt ?? now) - activeTimer.startedAt) / 1000))
        : null;

      if (
        cachedView !== null &&
        cachedViewRev === journalRevision &&
        cachedViewElapsed === elapsedSeconds &&
        cachedViewRestRem === restRem &&
        cachedViewTimedElap === timedElap
      ) {
        return cachedView;
      }

      cachedView = buildViewObject(cachedStatic, elapsedSeconds, restRem, timedElap);
      cachedViewRev = journalRevision;
      cachedViewElapsed = elapsedSeconds;
      cachedViewRestRem = restRem;
      cachedViewTimedElap = timedElap;
      if (onViewBuild) onViewBuild({ full: didFullBuild });
      return cachedView;
    },

    startWorkout({ timestamp = Date.now() } = {}) {
      if (state !== SESSION_STATES.READY) return;
      applyEvent({ type: EVENT_TYPES.START_WORKOUT, timestamp });
    },

    startTimedSet({ timestamp = Date.now(), getReadySeconds = 5 } = {}) {
      if (activePauseReasons.size || activeTimer?.manualPaused) return;
      if (activeTimer) {
        if (activeTimer.phase === 'GET_READY') {
          writeTimer({ ...activeTimer, phase: 'WORK', startedAt: timestamp }, timestamp);
        }
        return;
      }
      if (!isTimedSet()) return;
      let readySeconds = Math.max(0, Number.isFinite(getReadySeconds) ? getReadySeconds : 5);
      const target = getPendingTargetSet();
      if (!target?.setTimer) return;
      const hadRest = Boolean(restInfo);
      if (restInfo) {
        const remaining = Math.max(0, restRemaining(timestamp));
        readySeconds = Math.min(readySeconds, remaining);
        if (remaining > readySeconds) {
          startTimerSide(target.isUnilateral ? 'LEFT' : null, target, timestamp, readySeconds);
          writeTimer({ ...activeTimer, phase: 'REST' }, timestamp);
          return;
        }
        applyEvent({ type: EVENT_TYPES.NEXT_SET, timestamp });
      }
      // Existing rest belongs to the previous set; the next set's rest cannot shorten it.
      if (!hadRest && setRestSeconds(target) === 0) readySeconds = 0;
      startTimerSide(target.isUnilateral ? 'LEFT' : null, target, timestamp, readySeconds);
    },

    advanceTimedSet({ timestamp = Date.now() } = {}) {
      const timer = timedView(timestamp);
      if (timer?.phase === 'REST') {
        if (timer.isPaused || timer.remaining > timer.preparationSeconds) return false;
        const remaining = Math.max(0, timer.remaining);
        applyEvent({ type: EVENT_TYPES.NEXT_SET, timestamp });
        writeTimer({ ...activeTimer, phase: remaining > 0 ? 'GET_READY' : 'WORK',
          startedAt: timestamp, readySeconds: remaining }, timestamp);
        return true;
      }
      if (timer?.phase !== 'GET_READY' || timer.isPaused || timer.remaining > 0) return false;
      // A sleeping watch cannot assume the lifter began exercising at the old deadline.
      writeTimer({ ...activeTimer, phase: 'WORK', startedAt: timestamp }, timestamp);
      return true;
    },

    pauseTimedSet({ timestamp = Date.now() } = {}) {
      if (!activeTimer || activeTimer.manualPaused) return;
      writeTimer({ ...activeTimer, manualPaused: true, pausedAt: activeTimer.pausedAt ?? timestamp }, timestamp);
    },

    resumeTimedSet({ timestamp = Date.now() } = {}) {
      if (!activeTimer?.manualPaused) return;
      const timer = { ...activeTimer, manualPaused: false };
      if (!activePauseReasons.size) {
        timer.startedAt += Math.max(0, timestamp - timer.pausedAt);
        timer.pausedAt = null;
      }
      writeTimer(timer, timestamp);
    },

    stopTimedSide({ timestamp = Date.now(), getReadySeconds = 5 } = {}) {
      const timer = timedView(timestamp);
      if (timer?.phase !== 'WORK' || timer.isWorkoutPaused) return;
      // Repeated native clicks must not complete a side that has only just started.
      if (timer.elapsedSeconds === 0) return;
      const target = getPendingTargetSet();
      if (timer.side === 'LEFT') {
        const ready = setRestSeconds(target) === 0 ? 0 : Math.max(0, getReadySeconds);
        startTimerSide('RIGHT', target, timestamp, ready, timer.elapsedSeconds);
        return;
      }
      const prog = currentProgress();
      const exercise = currentExercise();
      applyEvent({ type: EVENT_TYPES.COMPLETE_SET, timestamp, payload: {
        exerciseIndex: exercise.index, setIndex: prog.currentSetIndex + 1,
        entryId: exercise.entryId, setId: target.setId ?? null,
        weight: prog.currentWeight, reps: prog.currentReps, rpe: prog.currentRpe,
        setTimer: timer.elapsedSeconds, setTimerLeft: timer.completedLeftSeconds,
        unit: target.unit || unit,
      } });
    },

    selectExercise(exerciseIndex, { timestamp = Date.now() } = {}) {
      if (!canSelectExercise(exerciseIndex)) return;
      applyEvent({ type: EVENT_TYPES.SELECT_EXERCISE, payload: { exerciseIndex, preserveRest: true }, timestamp });
    },

    // Adjusting is allowed during rest too: that is what the "Prepare" screen is
    // for, and the change lands on the set about to be performed.
    adjustWeight(steps = 1, { timestamp = Date.now() } = {}) {
      if (!isAdjustable()) return;
      applyAdjustment({ type: EVENT_TYPES.ADJUST_WEIGHT, payload: { delta: steps * step }, timestamp });
    },

    adjustReps(delta, { timestamp = Date.now() } = {}) {
      if (!isAdjustable()) return;
      applyAdjustment({ type: EVENT_TYPES.ADJUST_REPS, payload: { delta }, timestamp });
    },

    adjustRpe(delta, { timestamp = Date.now() } = {}) {
      if (!isAdjustable()) return;
      applyAdjustment({ type: EVENT_TYPES.ADJUST_RPE, payload: { delta }, timestamp });
    },

    completeSet({
      timestamp = Date.now(),
      repsLeft = null,
      setTimer = null,
      setTimerLeft = null,
      userVars = null,
    } = {}) {
      if (state !== SESSION_STATES.ACTIVE_SET) return;
      const exercise = currentExercise();
      const prog = currentProgress();
      const setIndex = prog ? prog.currentSetIndex : 0;
      const target = exercise?.sets[setIndex] || null;
      if (!exercise || !prog || !target || prog.completedSets.length >= exercise.sets.length) return;
      if (activeTimer) return;

      const payload = {
        exerciseIndex: exercise?.index ?? currentExerciseIndex + 1,
        setIndex: setIndex + 1,
        entryId: exercise?.entryId ?? null,
        setId: target?.setId ?? null,
        weight: prog?.currentWeight ?? null,
        reps: prog?.currentReps ?? null,
        rpe: prog?.currentRpe ?? null,
        repsLeft,
        setTimer,
        ...(setTimerLeft !== null ? { setTimerLeft } : {}),
        userVars,
        unit: target?.unit || unit,
      };

      applyEvent({ type: EVENT_TYPES.COMPLETE_SET, payload, timestamp });
    },

    skipWarmup({ timestamp = Date.now() } = {}) {
      if (state !== SESSION_STATES.ACTIVE_SET && state !== SESSION_STATES.REST) return false;
      if (activeTimer) return false;
      const idx = pendingIndex();
      const exercise = exercises[idx];
      const prog = progress[idx];
      if (!exercise || !prog) return false;
      const setIdx = state === SESSION_STATES.REST ? prog.completedSets.length : prog.currentSetIndex;
      const target = exercise.sets[setIdx];
      if (!target || !setIsWarmup(exercise, setIdx)) return false;
      applyEvent({
        type: EVENT_TYPES.SKIP_WARMUP,
        timestamp,
        payload: {
          exerciseIndex: exercise.index,
          setIndex: setIdx + 1,
          entryId: exercise.entryId,
          setId: target.setId ?? null,
        },
      });
      return true;
    },

    pauseRest({ timestamp = Date.now() } = {}) {
      if (state !== SESSION_STATES.REST) return;
      applyEvent({ type: EVENT_TYPES.PAUSE_REST, timestamp });
    },

    resumeRest({ timestamp = Date.now() } = {}) {
      if (state !== SESSION_STATES.REST) return;
      applyEvent({ type: EVENT_TYPES.RESUME_REST, timestamp });
    },

    pauseWorkout({ timestamp = Date.now(), source = 'manual' } = {}) {
      if (state !== SESSION_STATES.ACTIVE_SET && state !== SESSION_STATES.REST) return;
      const reason = source === 'native' ? 'native-workout' : 'manual-workout';
      if (activePauseReasons.has(reason)) return;
      applyEvent({ type: EVENT_TYPES.PAUSE_WORKOUT, payload: { source }, timestamp });
    },

    resumeWorkout({ timestamp = Date.now(), source = 'manual' } = {}) {
      const reason = source === 'native' ? 'native-workout' : 'manual-workout';
      if (!activePauseReasons.has(reason)) return;
      applyEvent({ type: EVENT_TYPES.RESUME_WORKOUT, payload: { source }, timestamp });
    },

    // The lifter overrides an inferred native pause that Zepp data never shows ending (#106).
    forceResumeWorkout({ timestamp = Date.now() } = {}) {
      for (const source of ['native', 'manual']) {
        if (activePauseReasons.has(source === 'native' ? 'native-workout' : 'manual-workout')) {
          applyEvent({ type: EVENT_TYPES.RESUME_WORKOUT, payload: { source }, timestamp });
        }
      }
    },

    toggleRestPause({ timestamp = Date.now() } = {}) {
      if (state !== SESSION_STATES.REST || !restInfo) return;
      if (restInfo.isPaused) {
        applyEvent({ type: EVENT_TYPES.RESUME_REST, timestamp });
      } else {
        applyEvent({ type: EVENT_TYPES.PAUSE_REST, timestamp });
      }
    },

    adjustRest(deltaSeconds, { timestamp = Date.now() } = {}) {
      if (state !== SESSION_STATES.REST) return;
      applyAdjustment({ type: EVENT_TYPES.ADJUST_REST, payload: { delta: deltaSeconds }, timestamp });
    },

    nextSet({ timestamp = Date.now() } = {}) {
      if (state !== SESSION_STATES.REST) return;
      applyEvent({ type: EVENT_TYPES.NEXT_SET, timestamp });
    },

    finishWorkout({ timestamp = Date.now() } = {}) {
      if (activeTimer) return;
      if (state === SESSION_STATES.FINISHED || state === SESSION_STATES.NO_PLAN) return;
      applyEvent({ type: EVENT_TYPES.FINISH_WORKOUT, timestamp });
    },

    /**
     * Whether a set can be added to an exercise: the workout has begun and the lifter has not ended it.
     * Ending it by hand is final, but a day whose last set was just logged is still open.
     */
    canAddSet(exerciseIndex) {
      return canAddSet(exerciseIndex);
    },

    /**
     * Adds a set after the last one of an exercise, with that exercise's last work set as its target.
     * Its first write is an append: the account has no such set until the watch says so.
     * Returns the new set's id, or null when no set can be added.
     */
    addSet({ exerciseIndex, setId = null, timestamp = Date.now() } = {}) {
      if (!canAddSet(exerciseIndex)) return null;
      const id = setId || newSetId();
      if (!id || usedSetIds().has(id)) return null;
      applyEvent({ type: EVENT_TYPES.ADD_SET, payload: { exerciseIndex, setId: id }, timestamp });
      return id;
    },

    cancelWorkout({ timestamp = Date.now() } = {}) {
      applyEvent({ type: EVENT_TYPES.CANCEL_WORKOUT, timestamp });
    },

    /** The payload `POST /playground` replays, in the order the user did it. */
    getCompletedSets() {
      return allCompletedSets()
        .filter((set) => !set.isWarmup)
        .map((set) => ({
          exerciseIndex: set.exerciseIndex,
          setIndex: set.workSetIndex || set.setIndex,
          weight: set.weight,
          reps: set.reps,
          rpe: set.rpe,
          unit: set.unit,
        }));
    },

    /** Exact API payload writes for completed sets in completion order. */
    getWorkoutSetWrites() {
      return [...setWrites];
    },

    /** The newest API set write payload, or null if none exist. */
    getLastWorkoutSetWrite() {
      return setWrites.length > 0 ? setWrites[setWrites.length - 1] : null;
    },

    getCompletedSet: (setId) => {
      const set = findCompletedSetById(setId);
      return set ? { ...set } : null;
    },
    canCorrectLastSet: () => canCorrectLastSet(),
    correctSet: (options = {}) => correctSet(options),
    rollbackLastCorrection: () => rollbackLastCorrection(),
    getLocalCompletions: () => getLocalCompletions(),

    getWorkoutIntervals(endTime = workoutEndTime) {
      const result = intervals.map((interval) => [...interval]);
      if (intervalStart !== null && Number.isFinite(endTime) && endTime >= intervalStart) {
        result.push([intervalStart, endTime]);
      }
      return result;
    },

    isAllCompleted: allSetsDone,
    getJournal: () => [...journal],
    getJournalRevision: () => journalRevision,
  };
}

function formatSetWrite(set) {
  if (!set || !set.setId) return null;

  const completed = {};
  if (set.reps !== null && set.reps !== undefined) {
    completed.reps = set.reps;
  }
  if (set.repsLeft !== null && set.repsLeft !== undefined) {
    completed.repsLeft = set.repsLeft;
  }
  if (set.weight !== null && set.weight !== undefined) {
    if (typeof set.weight === 'number' && set.unit) {
      const rounded = Math.round(set.weight * 100000) / 100000;
      completed.weight = `${rounded}${set.unit}`;
    } else {
      if (typeof set.weight === 'string') completed.weight = set.weight;
    }
  }
  if (set.rpe !== null && set.rpe !== undefined) {
    completed.rpe = set.rpe;
  }
  if (set.setTimer !== null && set.setTimer !== undefined) {
    completed.setTimer = set.setTimer;
  }
  if (set.setTimerLeft !== null && set.setTimerLeft !== undefined) {
    completed.setTimerLeft = set.setTimerLeft;
  }
  if (set.userVars !== null && set.userVars !== undefined) {
    completed.userVars = set.userVars;
  }

  return {
    ...(set.entryId ? { entryId: set.entryId } : {}),
    setId: set.setId,
    ...(set.isAppended ? { append: true } : {}),
    completed,
  };
}

function summarizeSets(warmupSetsCount, workSetsCount, first, unit) {
  if (!workSetsCount || !first) return '';
  const targetReps = first.targetReps ?? null;
  const targetWeight = first.targetWeight ?? null;
  const reps = first.targetRepsMax ? `${targetReps}-${first.targetRepsMax}` : targetReps;
  const weight = targetWeight === null ? '-' : `${targetWeight}${first.unit || unit}`;
  const workStr = `${workSetsCount} × ${reps} · ${weight}`;
  if (warmupSetsCount > 0) {
    return `${warmupSetsCount}W + ${workStr}`;
  }
  return workStr;
}
