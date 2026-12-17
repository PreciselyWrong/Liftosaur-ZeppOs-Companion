/**
 * Device <-> Side Service protocol.
 *
 * Version 3 adds the shared running-workout lifecycle. The watch and phone use
 * the same Liftosaur workout while version 2 remains an intentionally rejected
 * legacy protocol.
 *
 * Workout replies (next, current, start) may add `workout.gymEquipment`, a
 * deduplicated list of compact equipment in the workout's unit
 * (`{ unit, bar, sides, plates: [[weight, totalCount]] }` or
 * `{ unit, fixed: [weight] }`), and `entry.gymEquipment`, an index into it.
 * The reduced SYNC_WORKOUT_SETS_RESULT never carries them.
 *
 * When a watch opts in with `accept: 1` on GET_WORKOUT_NEXT, GET_WORKOUT_CURRENT
 * or START_WORKOUT, the phone replies with `{ plan: { v: 1, rev, ... } }` (or
 * `{ plan: null }` / `{ unchanged: true }`) encoded by `shared/compact-plan.js`.
 */

export const PROTOCOL_VERSION = 3;

export const MESSAGE_TYPES = {
  PING: 'PING',
  PONG: 'PONG',
  ERROR: 'ERROR',

  LIST_PROGRAMS: 'LIST_PROGRAMS',
  PROGRAMS_DATA: 'PROGRAMS_DATA',

  GET_PROGRAM_OUTLINE: 'GET_PROGRAM_OUTLINE',
  PROGRAM_OUTLINE_DATA: 'PROGRAM_OUTLINE_DATA',

  GET_DAY_PLAN: 'GET_DAY_PLAN',
  DAY_PLAN_DATA: 'DAY_PLAN_DATA',

  FINISH_WORKOUT: 'FINISH_WORKOUT',
  FINISH_WORKOUT_RESULT: 'FINISH_WORKOUT_RESULT',

  ABANDON_WORKOUT: 'ABANDON_WORKOUT',
  ABANDON_WORKOUT_RESPONSE: 'ABANDON_WORKOUT_RESPONSE',

  GET_WORKOUT_NEXT: 'GET_WORKOUT_NEXT',
  WORKOUT_NEXT_DATA: 'WORKOUT_NEXT_DATA',

  GET_WORKOUT_CURRENT: 'GET_WORKOUT_CURRENT',
  WORKOUT_CURRENT_DATA: 'WORKOUT_CURRENT_DATA',

  START_WORKOUT: 'START_WORKOUT',
  START_WORKOUT_DATA: 'START_WORKOUT_DATA',

  SYNC_WORKOUT_SETS: 'SYNC_WORKOUT_SETS',
  SYNC_WORKOUT_SETS_RESULT: 'SYNC_WORKOUT_SETS_RESULT',

  GET_SETTINGS: 'GET_SETTINGS',
  GET_EXERCISE_IMAGE: 'GET_EXERCISE_IMAGE',
  EXERCISE_IMAGE_DATA: 'EXERCISE_IMAGE_DATA',
  SETTINGS_DATA: 'SETTINGS_DATA',

  DISCARD_WORKOUT: 'DISCARD_WORKOUT',
  DISCARD_WORKOUT_RESULT: 'DISCARD_WORKOUT_RESULT',

  UPLOAD_DIAGNOSTICS: 'UPLOAD_DIAGNOSTICS',
  DIAGNOSTICS_STORED: 'DIAGNOSTICS_STORED',
};

export const ERROR_CODES = {
  INVALID_ENVELOPE: 'INVALID_ENVELOPE',
  UNSUPPORTED_TYPE: 'UNSUPPORTED_TYPE',
  NOT_CONFIGURED: 'NOT_CONFIGURED',
  API_FAILED: 'API_FAILED',
};

function generateId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
}

export function createMessage({
  type,
  payload = {},
  sessionId = null,
  messageId = generateId(),
  replyToId = null,
}) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    messageId,
    type,
    sessionId,
    replyToId,
    payload,
  };
}

export function validateEnvelope(msg) {
  if (!msg || typeof msg !== 'object') {
    return { valid: false, reason: 'Message must be an object' };
  }
  if (msg.protocolVersion !== PROTOCOL_VERSION) {
    return { valid: false, reason: `Unsupported protocol version: ${msg.protocolVersion}` };
  }
  if (typeof msg.messageId !== 'string' || msg.messageId.trim() === '') {
    return { valid: false, reason: 'Missing or invalid messageId' };
  }
  if (!Object.values(MESSAGE_TYPES).includes(msg.type)) {
    return { valid: false, reason: `Unknown message type: ${msg.type}` };
  }
  return { valid: true };
}

export function parseMessage(raw) {
  try {
    const msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const validation = validateEnvelope(msg);
    if (!validation.valid) {
      return { valid: false, error: validation.reason };
    }
    return { valid: true, message: msg };
  } catch (err) {
    return { valid: false, error: 'Malformed JSON payload: ' + err.message };
  }
}

export function createPong(incomingMessage, payload = {}) {
  return createMessage({
    type: MESSAGE_TYPES.PONG,
    replyToId: incomingMessage?.messageId || null,
    sessionId: incomingMessage?.sessionId || null,
    payload,
  });
}

export function createError(incomingMessage, code, message) {
  return createMessage({
    type: MESSAGE_TYPES.ERROR,
    replyToId: incomingMessage?.messageId || null,
    sessionId: incomingMessage?.sessionId || null,
    payload: { code, message },
  });
}

export function createReply(incomingMessage, type, payload = {}) {
  return createMessage({
    type,
    replyToId: incomingMessage?.messageId || null,
    sessionId: incomingMessage?.sessionId || null,
    payload,
  });
}

/**
 * Identity of a workout payload (text length plus a 64-bit cyrb53-style hash),
 * shared by phone and watch so unchanged polls can return a tiny reply.
 */
export function workoutSignature(workout) {
  const text = String(JSON.stringify(workout));
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${text.length}:${h1 >>> 0}:${h2 >>> 0}`;
}
