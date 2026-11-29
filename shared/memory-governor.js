/**
 * Memory pressure governor for the 3.0 MiB shared QuickJS heap.
 * Pure, injected memory reader and clock, with 32 KB hysteresis between levels.
 */

export const MEMORY_LEVELS = Object.freeze({
  GREEN: 'GREEN',
  AMBER: 'AMBER',
  RED: 'RED',
  CRITICAL: 'CRITICAL',
});

export const MEMORY_THRESHOLDS = Object.freeze({
  AMBER_BYTES: 384 * 1024,
  RED_BYTES: 256 * 1024,
  CRITICAL_BYTES: 160 * 1024,
});

export const MEMORY_HYSTERESIS_BYTES = 32 * 1024;
export const MEMORY_SAMPLE_INTERVAL_MS = 15_000;

function readFreeBytes(memory) {
  const total = memory?.systemTotal;
  const used = memory?.systemUsed;
  if (!Number.isFinite(total) || !Number.isFinite(used) || total <= 0) return null;
  return total - used;
}

/**
 * Computes the next memory level from a memory reading and the current level.
 * Degrading crosses the threshold directly; recovering requires 32 KB headroom above it.
 */
export function evaluateMemoryLevel(memory, currentLevel = MEMORY_LEVELS.GREEN) {
  const free = readFreeBytes(memory);
  if (free === null) return MEMORY_LEVELS.GREEN;

  const { AMBER_BYTES, RED_BYTES, CRITICAL_BYTES } = MEMORY_THRESHOLDS;
  const h = MEMORY_HYSTERESIS_BYTES;

  if (free < CRITICAL_BYTES) return MEMORY_LEVELS.CRITICAL;
  if (currentLevel === MEMORY_LEVELS.CRITICAL) {
    if (free < CRITICAL_BYTES + h) return MEMORY_LEVELS.CRITICAL;
    if (free < RED_BYTES + h) return MEMORY_LEVELS.RED;
    if (free < AMBER_BYTES + h) return MEMORY_LEVELS.AMBER;
    return MEMORY_LEVELS.GREEN;
  }

  if (free < RED_BYTES) return MEMORY_LEVELS.RED;
  if (currentLevel === MEMORY_LEVELS.RED) {
    if (free < RED_BYTES + h) return MEMORY_LEVELS.RED;
    if (free < AMBER_BYTES + h) return MEMORY_LEVELS.AMBER;
    return MEMORY_LEVELS.GREEN;
  }

  if (free < AMBER_BYTES) return MEMORY_LEVELS.AMBER;
  if (currentLevel === MEMORY_LEVELS.AMBER) {
    if (free < AMBER_BYTES + h) return MEMORY_LEVELS.AMBER;
    return MEMORY_LEVELS.GREEN;
  }

  return MEMORY_LEVELS.GREEN;
}

export function createMemoryGovernor({
  readMemory = () => null,
  now = () => Date.now(),
  sampleIntervalMs = MEMORY_SAMPLE_INTERVAL_MS,
  onLevelChange = null,
} = {}) {
  let currentLevel = MEMORY_LEVELS.GREEN;
  let lastSampleAt = null;
  let lastReading = null;

  function sample({ force = false } = {}) {
    const timestamp = now();
    if (!force && lastSampleAt !== null && timestamp - lastSampleAt < sampleIntervalMs) {
      return currentLevel;
    }
    lastSampleAt = timestamp;
    let reading = null;
    try {
      reading = typeof readMemory === 'function' ? readMemory() : null;
    } catch {
      reading = null;
    }
    lastReading = reading;
    const nextLevel = evaluateMemoryLevel(reading, currentLevel);
    if (nextLevel !== currentLevel) {
      const previousLevel = currentLevel;
      currentLevel = nextLevel;
      if (typeof onLevelChange === 'function') {
        onLevelChange(nextLevel, previousLevel, reading);
      }
    }
    return currentLevel;
  }

  return {
    sample,
    level: () => currentLevel,
    lastMemory: () => lastReading,
    allowsImagePreload: () => currentLevel === MEMORY_LEVELS.GREEN,
    allowsHaloAnimation: () => currentLevel === MEMORY_LEVELS.GREEN,
    pollIntervalMultiplier: () => (currentLevel === MEMORY_LEVELS.GREEN ? 1 : 2),
    allowsImageRequests: () => currentLevel === MEMORY_LEVELS.GREEN || currentLevel === MEMORY_LEVELS.AMBER,
    allowsImageDecode: () => currentLevel === MEMORY_LEVELS.GREEN || currentLevel === MEMORY_LEVELS.AMBER,
    allowsDecorativeHalos: () => currentLevel === MEMORY_LEVELS.GREEN || currentLevel === MEMORY_LEVELS.AMBER,
    allowsDiagnosticsLineWrites: () => currentLevel !== MEMORY_LEVELS.CRITICAL,
    allowsWholePlanRewrite: () => currentLevel === MEMORY_LEVELS.GREEN || currentLevel === MEMORY_LEVELS.AMBER,
    allowsPolling: () => currentLevel !== MEMORY_LEVELS.CRITICAL,
    shouldDropCachedDetails: () => currentLevel === MEMORY_LEVELS.CRITICAL,
    showsLowMemoryChip: () => currentLevel === MEMORY_LEVELS.CRITICAL,
  };
}
