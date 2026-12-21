import { normalizeGetReadySeconds } from '../shared/timed-settings.js';
import { normalizeExerciseImages } from '../shared/exercise-images.js';
import { normalizeWorkoutDisplaySettings } from '../shared/workout-display-settings.js';
import { watchOptionsReply } from '../shared/watch-options.js';
import { normalizeScreenOnDuration } from '../shared/screen-on.js';

const DEMO_ENTRY_PREFIX = 'demo-entry-';
const DEMO_START_TIME_KEY = 'demoStartTime';

// Removing the API key during a real workout leads its sets here: confirming them would lose them, so
// the watch gets a code it retries and keeps its journal until the key is back.
function notDemoWorkout() {
  const error = new Error('API key missing on phone');
  error.code = 'API_FAILED';
  return error;
}

function clone(value) {
  return value === null || value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function formatWeight(value, unit) {
  return Number.isFinite(value) && unit ? `${value}${unit}` : null;
}

function mapSet(set, entryId, kind, index, planUnit) {
  const unit = set.unit || planUnit;
  const targetReps = Number.isFinite(set.targetReps) ? set.targetReps : null;
  const maxReps = Number.isFinite(set.targetRepsMax) ? set.targetRepsMax : targetReps;

  return {
    setId: `${entryId}-${kind}-${index + 1}`,
    index,
    isWarmup: kind === 'warmup',
    minReps: targetReps,
    reps: maxReps,
    weight: formatWeight(set.targetWeight, unit),
    rpe: set.targetRpe ?? null,
    logRpe: set.targetRpe !== null && set.targetRpe !== undefined,
    askWeight: Boolean(set.askWeight),
    isAmrap: Boolean(set.isAmrap),
    isUnilateral: Boolean(set.isUnilateral),
    setTimer: set.setTimer ?? null,
    timer: set.restSeconds ?? null,
    plates: set.plates ?? null,
    completed: null,
  };
}

function planToWorkout(plan, { startTime = null } = {}) {
  return {
    programId: plan.programId,
    programName: plan.programName,
    dayName: plan.dayName,
    dayData: {
      week: plan.week,
      dayInWeek: plan.dayInWeek,
    },
    startTime,
    entries: plan.exercises.map((exercise, exerciseIndex) => {
      const entryId = `${DEMO_ENTRY_PREFIX}${exercise.id || exerciseIndex + 1}`;
      return {
        entryId,
        exerciseId: exercise.id || `demo-exercise-${exerciseIndex + 1}`,
        name: exercise.name,
        equipment: exercise.equipment ?? null,
        superset: exercise.supersetGroup ?? exercise.supersetTag ?? null,
        notes: exercise.notes ?? null,
        exerciseNotes: exercise.exerciseNotes ?? null,
        historyNotes: exercise.historyNotes ?? null,
        description: exercise.description ?? null,
        imageUrl: exercise.imageUrl ?? null,
        warmupSets: exercise.warmupSets.map((set, index) =>
          mapSet(set, entryId, 'warmup', index, plan.unit)
        ),
        sets: exercise.sets.map((set, index) =>
          mapSet(set, entryId, 'work', index, plan.unit)
        ),
      };
    }),
  };
}

function nextSelection(outline) {
  const days = (outline.weeks || []).flatMap((week) =>
    (week.days || []).map((day) => ({ week: week.number, dayInWeek: day.number }))
  );
  if (days.length === 0) return { week: 1, dayInWeek: 1 };

  const last = outline.lastWorkout;
  const lastIndex = days.findIndex(
    (day) => day.week === last?.week && day.dayInWeek === last?.dayInWeek
  );
  return days[lastIndex >= 0 && lastIndex + 1 < days.length ? lastIndex + 1 : 0];
}

export function createDummyWorkoutService({ catalogService, now = Date.now, getLocalSettings = null, storage = null } = {}) {
  if (!catalogService) throw new Error('Dummy Workout service requires a catalog service');

  let currentWorkout = null;

  // The start is stored because the phone restarts this service at will, and a demo must still finish then.
  function isDemoStart(value) {
    if (value === currentWorkout?.startTime) return true;
    try { return storage?.getItem(DEMO_START_TIME_KEY) === String(value); } catch { return false; }
  }

  async function buildWorkout(selection = {}) {
    const programs = await catalogService.listPrograms();
    const selectedProgram = programs.find((program) => program.id === selection.programId)
      || programs.find((program) => program.isCurrent)
      || programs[0];
    if (!selectedProgram) return null;

    const outline = await catalogService.getProgramOutline(selectedProgram.id);
    const coordinates = Number.isFinite(selection.week) && Number.isFinite(selection.dayInWeek)
      ? { week: selection.week, dayInWeek: selection.dayInWeek }
      : nextSelection(outline);
    const plan = await catalogService.getDayPlan(
      selectedProgram.id,
      coordinates.week,
      coordinates.dayInWeek
    );

    return planToWorkout({
      ...plan,
      programId: selectedProgram.id,
      programName: selectedProgram.name,
    });
  }

  return {
    mode: 'DEMO',

    listPrograms: () => catalogService.listPrograms(),
    getProgramOutline: (programId) => catalogService.getProgramOutline(programId),

    async getNextWorkout(selection) {
      return { workout: clone(await buildWorkout(selection || {})) };
    },

    async getCurrentWorkout() {
      return { workout: clone(currentWorkout) };
    },

    async startWorkout(payload = {}) {
      const workout = await buildWorkout(payload);
      currentWorkout = workout
        ? { ...workout, startTime: Number.isFinite(payload.startTime) ? payload.startTime : now() }
        : null;
      if (currentWorkout) {
        try { storage?.setItem(DEMO_START_TIME_KEY, String(currentWorkout.startTime)); } catch {}
      }
      return { workout: clone(currentWorkout) };
    },

    async syncWorkoutSets(sets) {
      if (!sets.every((set) => String(set?.setId).startsWith(DEMO_ENTRY_PREFIX))) throw notDemoWorkout();
      if (currentWorkout) {
        const completedBySet = new Map(sets.map((set) => [set.setId, set.completed]));
        for (const entry of currentWorkout.entries) {
          for (const set of [...entry.warmupSets, ...entry.sets]) {
            if (completedBySet.has(set.setId)) {
              set.completed = clone(completedBySet.get(set.setId));
            }
          }
        }
      }
      return { workout: clone(currentWorkout) };
    },

    async finishWorkout(payload = {}) {
      if (Number.isFinite(payload.startTime) && !isDemoStart(payload.startTime)) throw notDemoWorkout();
      currentWorkout = null;
      return { status: 'SAVED', mode: 'DEMO' };
    },

    async discardWorkout() {
      currentWorkout = null;
      return { deleted: true, mode: 'DEMO' };
    },

    async getSettings() {
      const local = typeof getLocalSettings === 'function' ? getLocalSettings() : null;
      return {
        units: 'kg',
        timers: { warmup: 60, workout: 120, superset: 90 },
        screenOnDuration: normalizeScreenOnDuration(local?.screenOnDuration),
        getReadySeconds: normalizeGetReadySeconds(local?.getReadySeconds),
        exerciseImages: normalizeExerciseImages(local?.exerciseImages),
        ...normalizeWorkoutDisplaySettings(local),
        ...watchOptionsReply(local),
      };
    },
  };
}
