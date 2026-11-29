// Phone-tunable watch options. Every default equals the watch behavior before the option existed,
// so nothing changes until the lifter touches it. The settings reply carries only the values that
// differ from their default, under short keys: the watch heap is tiny.
const bool = (key, short, fallback) => ({ key, short, values: ['true', 'false'], fallback: String(fallback) });

export const WATCH_OPTIONS = Object.freeze([
  { key: 'memoryMode', short: 'mm', values: ['auto', 'light', 'full'], fallback: 'auto' },
  bool('imagesInList', 'il', true),
  bool('imagesInInfo', 'ii', true),
  bool('imagesInPrepare', 'ip', true),
  bool('imagePreload', 'pl', true),
  bool('restHalo', 'rh', true),
  bool('smoothCountdown', 'sc', true),
  bool('restVibration', 'rv', true),
  { key: 'restWarning', short: 'rw', values: ['off', '5', '8', '10'], fallback: '8' },
  bool('showRpeStepper', 'sr', true),
  bool('showRepsStepper', 'sp', true),
  bool('showWeightStepper', 'sw', true),
  bool('showInfoButton', 'sb', true),
  bool('showClock', 'sk', true),
  { key: 'syncMode', short: 'sy', values: ['normal', 'rare', 'manual'], fallback: 'normal' },
  bool('startOnNextWorkout', 'sn', false),
]);

// Zepp may hand back the raw string, a JSON string, a boolean, or a { value } object.
function normalizeOption(option, value) {
  let candidate = value;
  if (typeof candidate === 'string') {
    try { candidate = JSON.parse(candidate); } catch { /* A plain choice such as "auto" is not JSON. */ }
  }
  if (candidate && typeof candidate === 'object') candidate = candidate.value;
  const text = String(candidate);
  return option.values.includes(text) ? text : option.fallback;
}

// Settings keyed by option name, every option present, as strings.
export function normalizeWatchOptions(settings = {}) {
  const result = {};
  for (const option of WATCH_OPTIONS) result[option.key] = normalizeOption(option, settings?.[option.key]);
  return result;
}

// The reply fragment: `{ opts: { short: value } }` with defaults left out, or nothing at all.
export function watchOptionsReply(settings = {}) {
  const normalized = normalizeWatchOptions(settings);
  const opts = {};
  for (const option of WATCH_OPTIONS) {
    if (normalized[option.key] !== option.fallback) opts[option.short] = normalized[option.key];
  }
  return Object.keys(opts).length ? { opts } : {};
}

// Watch side: the full option set from a settings reply, tolerating a missing or malformed `opts`.
export function readWatchOptions(reply) {
  const opts = reply && typeof reply.opts === 'object' && reply.opts !== null ? reply.opts : {};
  const result = {};
  for (const option of WATCH_OPTIONS) result[option.key] = normalizeOption(option, opts[option.short]);
  return result;
}
