// Single source of truth for the screen-on duration. "always" keeps the watch display on: the
// setPageBrightTime timer is a 32-bit millisecond value, so the largest safe value is used.
export const DEFAULT_SCREEN_ON_DURATION = 'always';
export const SCREEN_ON_SECONDS = [60, 120, 240];
export const ALWAYS_SCREEN_ON_MS = 2147483000;

// Zepp may hand back the raw string, a JSON string, or a { value } object.
export function normalizeScreenOnDuration(value) {
  let candidate = value;
  try {
    candidate = JSON.parse(value);
  } catch {
    // A plain Select value such as "always" is not JSON.
  }
  if (typeof candidate === 'object' && candidate) candidate = candidate.value;
  if (candidate === 'always') return 'always';
  return SCREEN_ON_SECONDS.includes(Number(candidate)) ? Number(candidate) : DEFAULT_SCREEN_ON_DURATION;
}
