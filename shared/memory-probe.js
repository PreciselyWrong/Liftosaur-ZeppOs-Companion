function basename(file) {
  if (typeof file !== 'string' || !file) return '?';
  const slash = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
  const base = slash >= 0 ? file.slice(slash + 1) : file;
  return base || file;
}

function formatModules(modules, limit = 8) {
  if (!Array.isArray(modules) || modules.length === 0) return 'none';
  const valid = [];
  for (let i = 0; i < modules.length; i += 1) {
    const entry = modules[i];
    if (entry && typeof entry === 'object') valid.push(entry);
  }
  if (valid.length === 0) return 'none';
  valid.sort((a, b) => (Number.isFinite(b.used) ? b.used : -1) - (Number.isFinite(a.used) ? a.used : -1));
  const count = Math.min(limit, valid.length);
  const parts = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const entry = valid[i];
    parts[i] = `${basename(entry.file)}:${Number.isFinite(entry.used) ? entry.used : '?'}`;
  }
  return parts.join(',');
}

export function formatMemoryProbeLine(tag, getPackageInfo, getPerformance) {
  try {
    if (typeof getPackageInfo !== 'function' || typeof getPerformance !== 'function') {
      return `[lifto-mem] ${tag} unavailable`;
    }
    const appId = getPackageInfo()?.appId;
    const profile = getPerformance('memory')?.memory;
    if (!Number.isSafeInteger(appId) || !profile || typeof profile !== 'object') {
      return `[lifto-mem] ${tag} unavailable`;
    }
    const app = Array.isArray(profile.app) ? profile.app.find((entry) => entry && entry.appid === appId) : null;
    if (!app) {
      return `[lifto-mem] ${tag} unavailable`;
    }
    const sys = profile.system && typeof profile.system === 'object' ? profile.system : null;
    const sysUsed = Number.isFinite(sys?.used) ? sys.used : null;
    const sysTotal = Number.isFinite(sys?.total) ? sys.total : null;
    const free = sysUsed !== null && sysTotal !== null ? sysTotal - sysUsed : '?';
    const sysText = sysUsed !== null && sysTotal !== null ? `${sysUsed}/${sysTotal}` : '?/?';
    const appUsed = Number.isFinite(app.used) ? app.used : '?';
    const appPeak = Number.isFinite(app.peak) ? app.peak : '?';
    const top = formatModules(app.modules, 8);
    const leakEntry = Array.isArray(profile.leaking)
      ? (profile.leaking.find((entry) => entry && entry.appid === appId)
        || profile.leaking.find((entry) => entry && entry.appid == null))
      : null;
    const leak = formatModules(leakEntry?.modules, 8);
    // Every app sharing the heap, so a neighbour that takes the room shows up.
    let apps = '';
    for (let i = 0; i < profile.app.length; i += 1) {
      const entry = profile.app[i];
      if (entry && entry.appid !== appId) apps += `${apps ? ',' : ''}${entry.appid}:${Number.isFinite(entry.used) ? entry.used : '?'}`;
    }
    return `[lifto-mem] ${tag} free=${free} sys=${sysText} app=${appUsed} peak=${appPeak} top=${top} leak=${leak} others=${apps || 'none'}`;
  } catch {
    return `[lifto-mem] ${tag} unavailable`;
  }
}

export function createMemoryProbe({
  getPackageInfo,
  getPerformance,
  isEnabled,
  log = console.log,
  now = () => Date.now(),
  saveFailedIntervalMs = 60_000,
} = {}) {
  let lastSaveFailedAt = -1;
  return {
    probe(tag) {
      try {
        if (typeof isEnabled !== 'function' || !isEnabled()) return;
        if (tag === 'save-failed') {
          const timestamp = now();
          if (lastSaveFailedAt >= 0 && timestamp - lastSaveFailedAt < saveFailedIntervalMs) return;
          lastSaveFailedAt = timestamp;
        }
        log(formatMemoryProbeLine(tag, getPackageInfo, getPerformance));
      } catch {}
    },
  };
}
