/**
 * Side Service message router.
 *
 * Pure transport: it validates envelopes and forwards to the program service.
 * It holds no workout knowledge of its own, so there is nowhere for a local
 * guess about programs, days, weights or progressions to hide.
 */

import { MESSAGE_TYPES, ERROR_CODES, validateEnvelope, createPong, createError, createReply, workoutSignature } from '../shared/protocol.js';
import { isValidReply } from '../shared/protocol-schema.js';
import { createWorkoutDiagnostics, normalizeWorkoutDiagnosticsEnabled, storeWatchHealth, WORKOUT_DIAGNOSTICS_ENABLED_KEY } from '../shared/workout-diagnostics.js';
import { workoutToDayPlan } from '../shared/workout-api-plan.js';
import { encodeCompactPlan } from '../shared/compact-plan.js';
import { projectWorkout } from './workout-service.js';

function stripAccept(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { compact: false, clean: payload };
  }
  const compact = payload.accept === 1;
  if (!Object.prototype.hasOwnProperty.call(payload, 'accept')) {
    return { compact, clean: payload };
  }
  const clean = { ...payload };
  delete clean.accept;
  return { compact, clean: Object.keys(clean).length ? clean : undefined };
}

// A service that answers raw workouts: the account unit still wins over the unit of the first weighted set.
async function compactFallback(service, result, isCurrent, incomingSig) {
  if (!result || result.plan !== undefined || result.unchanged === true) return result;
  if (!result.workout) return { plan: null };
  let units = null;
  try {
    const settings = await service.getSettings();
    units = settings && settings.units ? settings.units : null;
  } catch {
    // Without settings the plan takes the unit of its own sets.
  }
  const plan = encodeCompactPlan(workoutToDayPlan(result.workout, { isCurrent, units }));
  const rev = workoutSignature(plan);
  if (typeof incomingSig === 'string' && incomingSig === rev) return { unchanged: true };
  plan.rev = rev;
  return { plan };
}

function validateSelection(payload, checkStartTime) {
  if (payload === undefined || payload === null) return null;
  if (typeof payload !== 'object' || Array.isArray(payload)) return 'payload must be an object';
  const { week, dayInWeek, startTime } = payload;
  const hasWeek = week !== undefined && week !== null;
  const hasDay = dayInWeek !== undefined && dayInWeek !== null;
  if (hasWeek !== hasDay || (hasWeek && (!Number.isFinite(week) || !Number.isFinite(dayInWeek)))) {
    return 'week and dayInWeek must appear together as finite numbers';
  }
  if (checkStartTime && startTime !== undefined && startTime !== null && !Number.isFinite(startTime)) {
    return 'startTime must be a finite number';
  }
  return null;
}

export function createSideRouter({ programService = null, workoutService = null, workoutAbandoner = null, exerciseImageService = null, diagnosticsStorage = null, log = console.log } = {}) {
  function diagnosticsEnabledOnPhone() {
    try {
      return normalizeWorkoutDiagnosticsEnabled(diagnosticsStorage?.getItem(WORKOUT_DIAGNOSTICS_ENABLED_KEY));
    } catch {
      return false;
    }
  }

  function storeWatchDiagnostics(report) {
    if (!diagnosticsStorage) return;
    if (diagnosticsEnabledOnPhone()) createWorkoutDiagnostics(diagnosticsStorage).replace(report);
    else storeWatchHealth(diagnosticsStorage, report);
  }

  function notConfigured(message) {
    return createError(message, ERROR_CODES.NOT_CONFIGURED, 'No Liftosaur API key configured on the phone');
  }

  function apiFailure(message, err) {
    // The watch gives up on any code but API_FAILED or NETWORK, so a server hiccup or a
    // response cut short must not carry a code that reads as a permanent rejection.
    const transient = err?.status === 429 || err?.status >= 500 || err?.code === 'BAD_JSON';
    const code = (!transient && err?.code) || ERROR_CODES.API_FAILED;
    const text = err?.apiMessage || err?.message || 'Liftosaur API error';
    return createError(message, code, text);
  }

  const routes = {
    async route(rawMessage) {
      const validation = validateEnvelope(rawMessage);
      if (!validation.valid) {
        return createError(rawMessage, ERROR_CODES.INVALID_ENVELOPE, validation.reason);
      }

      if (rawMessage.type === MESSAGE_TYPES.PING) {
        return createPong(rawMessage, { serverTime: Date.now(), echo: rawMessage.payload });
      }

      if (rawMessage.type === MESSAGE_TYPES.ABANDON_WORKOUT) {
        try {
          // Nothing was written to the account: a session only reaches the
          // history when it is finished. Abandoning is purely local.
          if (workoutAbandoner) await workoutAbandoner(rawMessage.payload || {});
          return createReply(rawMessage, MESSAGE_TYPES.ABANDON_WORKOUT_RESPONSE, { abandoned: true });
        } catch (err) {
          return apiFailure(rawMessage, err);
        }
      }

      const catalogService = workoutService || programService;

      switch (rawMessage.type) {
        case MESSAGE_TYPES.GET_EXERCISE_IMAGE:
          try {
            const result = exerciseImageService ? await exerciseImageService.load(rawMessage.payload || {}) : { status: 'unavailable' };
            return createReply(rawMessage, MESSAGE_TYPES.EXERCISE_IMAGE_DATA, result);
          } catch {
            return createReply(rawMessage, MESSAGE_TYPES.EXERCISE_IMAGE_DATA, { status: 'unavailable' });
          }
        case MESSAGE_TYPES.LIST_PROGRAMS:
          if (!catalogService) return notConfigured(rawMessage);
          try {
            const programs = await catalogService.listPrograms();
            return createReply(rawMessage, MESSAGE_TYPES.PROGRAMS_DATA, {
              programs,
              serviceMode: catalogService.mode || 'CLOUD',
            });
          } catch (err) {
            return apiFailure(rawMessage, err);
          }

        case MESSAGE_TYPES.GET_PROGRAM_OUTLINE:
          if (!catalogService) return notConfigured(rawMessage);
          try {
            const { programId } = rawMessage.payload || {};
            if (!programId) {
              return createError(rawMessage, ERROR_CODES.INVALID_ENVELOPE, 'programId is required');
            }
            const outline = await catalogService.getProgramOutline(programId);
            return createReply(rawMessage, MESSAGE_TYPES.PROGRAM_OUTLINE_DATA, outline);
          } catch (err) {
            return apiFailure(rawMessage, err);
          }

        case MESSAGE_TYPES.GET_DAY_PLAN:
          if (!programService || typeof programService.getDayPlan !== 'function') {
            return notConfigured(rawMessage);
          }
          try {
            const { programId, week, day } = rawMessage.payload || {};
            if (!programId || !Number.isFinite(week) || !Number.isFinite(day)) {
              return createError(rawMessage, ERROR_CODES.INVALID_ENVELOPE, 'programId, week and day are required');
            }
            const plan = await programService.getDayPlan(programId, week, day);
            return createReply(rawMessage, MESSAGE_TYPES.DAY_PLAN_DATA, plan);
          } catch (err) {
            return apiFailure(rawMessage, err);
          }

        case MESSAGE_TYPES.GET_WORKOUT_NEXT:
          if (!workoutService) return notConfigured(rawMessage);
          try {
            const invalid = validateSelection(rawMessage.payload, false);
            if (invalid) return createError(rawMessage, ERROR_CODES.INVALID_ENVELOPE, invalid);
            const { compact, clean } = stripAccept(rawMessage.payload);
            const result = compact
              ? await compactFallback(workoutService, await workoutService.getNextWorkout(clean, { compact: true }), false, null)
              : await workoutService.getNextWorkout(rawMessage.payload || undefined);
            return createReply(rawMessage, MESSAGE_TYPES.WORKOUT_NEXT_DATA, result);
          } catch (err) {
            return apiFailure(rawMessage, err);
          }

        case MESSAGE_TYPES.GET_WORKOUT_CURRENT:
          if (!workoutService) return notConfigured(rawMessage);
          try {
            const p = rawMessage.payload;
            const isObj = p !== null && typeof p === 'object' && !Array.isArray(p);
            const compact = isObj && p.accept === 1;
            const hasSig = isObj && Object.prototype.hasOwnProperty.call(p, 'signature');
            const options = {};
            if (compact) options.compact = true;
            if (isObj && Number.isFinite(p.startTime)) options.knownStartTime = p.startTime;
            if (hasSig) {
              options.includeSignature = true;
              options.signature = p.signature;
            }
            const rawResult = await workoutService.getCurrentWorkout(Object.keys(options).length ? options : undefined);
            const result = compact ? await compactFallback(workoutService, rawResult, true, hasSig ? p.signature : null) : rawResult;
            if (result && result.unchanged === true) {
              return createReply(rawMessage, MESSAGE_TYPES.WORKOUT_CURRENT_DATA, { unchanged: true });
            }
            if (compact) {
              return createReply(rawMessage, MESSAGE_TYPES.WORKOUT_CURRENT_DATA, result);
            }
            const w = result && result.workout;
            if (hasSig && w && Array.isArray(w.entries) && Number.isFinite(w.startTime)) {
              if (typeof result.signature === 'string') {
                return createReply(rawMessage, MESSAGE_TYPES.WORKOUT_CURRENT_DATA, result);
              }
              const signature = workoutSignature(projectWorkout(w, 1));
              return createReply(
                rawMessage,
                MESSAGE_TYPES.WORKOUT_CURRENT_DATA,
                typeof p.signature === 'string' && p.signature === signature ? { unchanged: true } : { ...result, signature }
              );
            }
            return createReply(rawMessage, MESSAGE_TYPES.WORKOUT_CURRENT_DATA, result);
          } catch (err) {
            return apiFailure(rawMessage, err);
          }

        case MESSAGE_TYPES.START_WORKOUT:
          if (!workoutService) return notConfigured(rawMessage);
          try {
            const invalid = validateSelection(rawMessage.payload, true);
            if (invalid) return createError(rawMessage, ERROR_CODES.INVALID_ENVELOPE, invalid);
            const { compact, clean } = stripAccept(rawMessage.payload);
            if (compact) {
              const result = await compactFallback(workoutService, await workoutService.startWorkout(clean || {}, { compact: true }), true, null);
              return createReply(rawMessage, MESSAGE_TYPES.START_WORKOUT_DATA, result);
            }
            const result = await workoutService.startWorkout(rawMessage.payload || {});
            const slimmed = result && result.workout ? { ...result, workout: projectWorkout(result.workout, 2) } : result;
            return createReply(rawMessage, MESSAGE_TYPES.START_WORKOUT_DATA, slimmed);
          } catch (err) {
            return apiFailure(rawMessage, err);
          }

        case MESSAGE_TYPES.SYNC_WORKOUT_SETS:
          if (!workoutService) return notConfigured(rawMessage);
          try {
            const payload = rawMessage.payload || {};
            const { sets } = payload;
            if (!Array.isArray(sets) || sets.length === 0) {
              return createError(rawMessage, ERROR_CODES.INVALID_ENVELOPE, 'sets must be a non-empty array');
            }
            const result = await workoutService.syncWorkoutSets(sets);
            // The watch only compares startTime, and a full workout per set fills its memory pool.
            const startTime = result?.workout?.startTime;
            return createReply(rawMessage, MESSAGE_TYPES.SYNC_WORKOUT_SETS_RESULT, startTime ? { workout: { startTime } } : {});
          } catch (err) {
            return apiFailure(rawMessage, err);
          }

        case MESSAGE_TYPES.GET_SETTINGS:
          if (!workoutService) return notConfigured(rawMessage);
          try {
            const diagnosticsEnabled = diagnosticsEnabledOnPhone();
            if (rawMessage.payload?.diagnostics) storeWatchDiagnostics(rawMessage.payload.diagnostics);
            const result = await workoutService.getSettings();
            return createReply(rawMessage, MESSAGE_TYPES.SETTINGS_DATA, {
              ...result,
              workoutDiagnosticsEnabled: diagnosticsEnabled,
            });
          } catch (err) {
            return apiFailure(rawMessage, err);
          }

        case MESSAGE_TYPES.UPLOAD_DIAGNOSTICS:
          try {
            if (rawMessage.payload?.diagnostics) storeWatchDiagnostics(rawMessage.payload.diagnostics);
            return createReply(rawMessage, MESSAGE_TYPES.DIAGNOSTICS_STORED, {});
          } catch (err) {
            return apiFailure(rawMessage, err);
          }

        case MESSAGE_TYPES.DISCARD_WORKOUT:
          if (!workoutService) return notConfigured(rawMessage);
          try {
            const { startTime } = rawMessage.payload || {};
            if (!Number.isFinite(startTime)) {
              return createError(rawMessage, ERROR_CODES.INVALID_ENVELOPE, 'startTime must be a finite number');
            }
            const result = await workoutService.discardWorkout(startTime);
            return createReply(rawMessage, MESSAGE_TYPES.DISCARD_WORKOUT_RESULT, result);
          } catch (err) {
            return apiFailure(rawMessage, err);
          }

        case MESSAGE_TYPES.FINISH_WORKOUT:
          try {
            const payload = rawMessage.payload || {};
            const isNewPayload = Number.isFinite(payload.startTime);
            const isLegacyPayload =
              Boolean(payload.programId) &&
              Number.isFinite(payload.week) &&
              Number.isFinite(payload.day) &&
              Number.isFinite(payload.startedAt) &&
              Array.isArray(payload.completedSets);

            if (!isNewPayload && !isLegacyPayload) {
              const directPayload =
                Object.prototype.hasOwnProperty.call(payload, 'endTime') ||
                Object.prototype.hasOwnProperty.call(payload, 'intervals');
              return createError(
                rawMessage,
                ERROR_CODES.INVALID_ENVELOPE,
                directPayload
                  ? 'startTime must be a finite number'
                  : 'programId, week, day, startedAt and completedSets are required for legacy recovery'
              );
            }

            let result;
            if (isNewPayload) {
              if (!workoutService && !programService) return notConfigured(rawMessage);
              const service = workoutService || programService;
              result = await service.finishWorkout(payload);
            } else {
              if (!programService && !workoutService) return notConfigured(rawMessage);
              const service = programService || workoutService;
              result = await service.finishWorkout(payload);
            }
            return createReply(rawMessage, MESSAGE_TYPES.FINISH_WORKOUT_RESULT, result);
          } catch (err) {
            return apiFailure(rawMessage, err);
          }

        default:
          return createError(
            rawMessage,
            ERROR_CODES.UNSUPPORTED_TYPE,
            `Message type '${rawMessage.type}' is not supported`
          );
      }
    },
  };

  return {
    // A reply of the wrong shape never reaches the watch as data: it leaves as an error the watch retries.
    async handle(rawMessage) {
      const reply = await routes.route(rawMessage);
      if (isValidReply(rawMessage?.type, reply)) return reply;
      log('[liftosaur-side] protocol error: invalid reply', rawMessage?.type, reply?.type);
      return createError(rawMessage, ERROR_CODES.API_FAILED, `Invalid ${reply?.type} reply`);
    },
  };
}
