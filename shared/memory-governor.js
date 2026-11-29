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
  let measured = MEMORY_LEVELS.GREEN;
  let mode = 'auto';
  let lastSampleAt = null;
  let lastReading = null;

  // The lifter can adjust the level: light acts as at least Red (a measured Critical still wins, so it
  // never protects less than auto), full shows Green. What the watch measures keeps being tracked, so
  // auto resumes from the real level.
  const effective = () => {
    if (mode === 'full') return MEMORY_LEVELS.GREEN;
    if (mode === 'light' && measured !== MEMORY_LEVELS.CRITICAL) return MEMORY_LEVELS.RED;
    return measured;
  };
  // Saving the session is never pinned to Green: full only decides what is drawn and polled, so the
  // store and the optional flash appends keep following the real level at the worst moment.
  const savePath = () => (mode === 'full' ? measured : effective());
  function move(nextMeasured, nextMode) {
    const previous = effective();
    measured = nextMeasured;
    mode = nextMode;
    const next = effective();
    if (next !== previous && typeof onLevelChange === 'function') onLevelChange(next, previous, lastReading);
  }

  function sample({ force = false } = {}) {
    const timestamp = now();
    if (!force && lastSampleAt !== null && timestamp - lastSampleAt < sampleIntervalMs) {
      return effective();
    }
    lastSampleAt = timestamp;
    let reading = null;
    try {
      reading = typeof readMemory === 'function' ? readMemory() : null;
    } catch {
      reading = null;
    }
    lastReading = reading;
    move(evaluateMemoryLevel(reading, measured), mode);
    return effective();
  }

  return {
    sample,
    setMode: (next) => move(measured, next === 'light' || next === 'full' ? next : 'auto'),
    level: effective,
    lastMemory: () => lastReading,
    allowsImagePreload: () => effective() === MEMORY_LEVELS.GREEN,
    allowsHaloAnimation: () => effective() === MEMORY_LEVELS.GREEN,
    pollIntervalMultiplier: () => (effective() === MEMORY_LEVELS.GREEN ? 1 : 2),
    allowsImageRequests: () => effective() === MEMORY_LEVELS.GREEN || effective() === MEMORY_LEVELS.AMBER,
    allowsImageDecode: () => effective() === MEMORY_LEVELS.GREEN || effective() === MEMORY_LEVELS.AMBER,
    allowsDecorativeHalos: () => effective() === MEMORY_LEVELS.GREEN || effective() === MEMORY_LEVELS.AMBER,
    allowsDiagnosticsLineWrites: () => savePath() !== MEMORY_LEVELS.CRITICAL,
    allowsWholePlanRewrite: () => savePath() === MEMORY_LEVELS.GREEN || savePath() === MEMORY_LEVELS.AMBER,
    allowsPolling: () => effective() !== MEMORY_LEVELS.CRITICAL,
    shouldDropCachedDetails: () => effective() === MEMORY_LEVELS.CRITICAL,
    showsLowMemoryChip: () => effective() === MEMORY_LEVELS.CRITICAL,
  };
}
