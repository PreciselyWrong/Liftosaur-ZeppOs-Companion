import { exerciseDownloadUrl, exerciseImageFileExtension, MAX_EXERCISE_IMAGE_BYTES, MAX_EXERCISE_IMAGE_FILE_BYTES, normalizeExerciseImageUrl } from '../shared/exercise-images.js';

export const EXERCISE_IMAGE_STORAGE_KEY = 'exerciseImageFilesV7';
export const MAX_EXERCISE_IMAGE_FILES = 32;
let serviceSequence = 0;
const CACHED_TRANSFER_CHECK_MS = 1500;
const unavailable = (reason) => ({ status: 'unavailable', reason });
const safeDetail = (value) => typeof value === 'string'
  ? value.replace(/(?:https?:\/\/|data:\/\/|[a-zA-Z]:[\\/])\S+/g, '[path]').slice(0, 120)
  : null;

export function createExerciseImageService({ download, convert, sendFile, isEnabled, storage, onFailure, generation = `${Date.now()}-${++serviceSequence}` }) {
  let operation = null;
  let queuePromise = Promise.resolve();
  let fileSequence = 0;

  function records() {
    try {
      const value = JSON.parse(storage.getItem(EXERCISE_IMAGE_STORAGE_KEY) || '[]');
      return Array.isArray(value) && value.length <= MAX_EXERCISE_IMAGE_FILES
        ? value : null;
    } catch { return null; }
  }
  function save(value) {
    storage.setItem(EXERCISE_IMAGE_STORAGE_KEY, JSON.stringify(value));
  }
  function cancel() {
    if (!operation) return;
    operation.canceled = true;
    try { operation.task?.cancel(); } catch {}
    if (operation.reject) operation.reject(new Error('Image download stopped'));
  }

  // On an Active 2 a cached path from an earlier phone session was gone: enqueue returned normally and
  // the transfer failed afterwards with -32502 "does not exist", so a plain `queued` left the watch
  // waiting for a file that never came. A transfer reporting an error first is downloaded again.
  function cachedTransferStarts(file) {
    if (!file || typeof file.on !== 'function') return Promise.resolve(true);
    return new Promise((resolve) => {
      let timeout = null;
      const settle = (started) => {
        if (timeout === null) return;
        clearTimeout(timeout);
        timeout = null;
        resolve(started);
      };
      timeout = setTimeout(() => settle(true), CACHED_TRANSFER_CHECK_MS);
      if (timeout && typeof timeout.unref === 'function') timeout.unref();
      const check = (event) => {
        const state = (event && event.data && event.data.readyState) || file.readyState;
        if (state === 'error') settle(false);
        else if (state === 'transferring' || state === 'transferred') settle(true);
      };
      try { file.on('change', check); } catch { settle(true); return; }
      check();
    });
  }

  async function performLoad({ imageUrl, requestId, forceRefresh = false } = {}) {
    if (!isEnabled()) return { status: 'disabled' };
    const url = normalizeExerciseImageUrl(imageUrl);
    if (!url) return unavailable('INVALID_URL');
    if (!download || !convert || !sendFile || !storage) return unavailable('SERVICE_UNAVAILABLE');
    const active = operation = { canceled: false };
    const allowed = () => !active.canceled && isEnabled();
    let stage = 'download';
      try {
        const files = records();
        if (!files) return unavailable('STORAGE_INVALID');
        let index = files.findIndex((entry) => entry.url === url && entry.ready && entry.targetPath);
        if (index < 0) {
          for (let i = files.length - 1; i >= 0; i--) {
            if (files[i].url === url && !files[i].converting) { index = i; break; }
          }
        }
        if (index < 0) {
          if (files.length >= MAX_EXERCISE_IMAGE_FILES) {
            const oldest = files.findIndex((entry) => !entry.converting || entry.generation !== generation);
            if (oldest < 0) return unavailable('STORAGE_FULL');
            files.splice(oldest, 1);
          }
          index = files.length;
          files.push({ url, ready: false });
          save(files);
        }
        const source = `data://download/lifto-exercise-${generation}-${++fileSequence}-source.${exerciseImageFileExtension(url)}`;
        const target = `${source}_converted`;
        // Ready slots are immutable because transfers can survive Side Service teardown.
        const cached = files[index].ready
          && typeof files[index].targetPath === 'string'
          && files[index].targetPath.startsWith('data://download/')
          && !forceRefresh;
        if (cached) {
          stage = 'transfer';
          let file = null;
          let queued = false;
          try {
            file = sendFile(files[index].targetPath, { type: 'exercise-image', imageUrl: url, requestId, cached: true });
            queued = true;
          } catch {
            // The phone may have removed the converted file since settingsStorage saved its path.
          }
          if (queued) queued = await cachedTransferStarts(file);
          if (!allowed()) return { status: 'disabled' };
          if (queued) {
            files.push(files.splice(index, 1)[0]);
            try { save(files); } catch {}
            return { status: 'queued', imageUrl: url };
          }
        }
        stage = 'download';
        if (forceRefresh || cached || files[index].ready) {
          files[index].ready = false;
          files[index].targetPath = null;
          save(files);
        }
        if (!files[index].ready || !files[index].targetPath) {
          if (files[index].converting && files[index].generation === generation) return unavailable('CONVERSION_IN_PROGRESS');
          const downloadUrl = exerciseDownloadUrl(url) || url;
          const downloadFile = (options) => new Promise((resolve, reject) => {
            active.reject = reject;
            const task = active.task = download(downloadUrl, options);
            task.onProgress = ({ total, loaded }) => {
              if (total > MAX_EXERCISE_IMAGE_BYTES || loaded > MAX_EXERCISE_IMAGE_BYTES || !allowed()) cancel();
            };
            task.onSuccess = (event = {}) => event.statusCode === 200
              ? resolve(event)
              : reject({ code: 'HTTP_STATUS', statusCode: event.statusCode });
            task.onFail = (event) => reject({
              code: 'NATIVE_FAILURE', nativeCode: event?.code,
              nativeMessage: typeof event === 'string' ? event : event?.message,
              eventPresent: event !== undefined,
            });
          });
          const downloaded = await downloadFile({ headers: {}, timeout: 20000 });
          const inputPath = downloaded.tempFilePath || downloaded.filePath;
          active.task = null;
          active.reject = null;
          if (!allowed()) return { status: 'disabled' };
          if (typeof inputPath !== 'string' || !inputPath.startsWith('data://download/')) return unavailable('DOWNLOAD_PATH_INVALID');
          files[index].converting = true;
          files[index].generation = generation;
          files[index].pendingPath = target;
          save(files);
          stage = 'conversion';
          let timeout;
          const conversion = (async () => convert({ filePath: inputPath, targetFilePath: target }))();
          conversion.then(() => {
            const latest = records();
            const pending = latest?.find((entry) => entry.url === url && entry.pendingPath === target);
            if (pending) {
              pending.converting = false;
              delete pending.pendingPath;
              save(latest);
            }
          }, () => {
            const latest = records();
            const pending = latest?.find((entry) => entry.url === url && entry.pendingPath === target);
            if (pending) {
              pending.converting = false;
              delete pending.pendingPath;
              save(latest);
            }
          });
          let converted;
          try {
            converted = await Promise.race([conversion, new Promise((resolve, reject) => {
              timeout = setTimeout(() => { active.canceled = true; reject({ code: 'TIMEOUT' }); }, 20000);
              if (timeout && typeof timeout.unref === 'function') timeout.unref();
            })]);
          } finally { clearTimeout(timeout); }
          if (!allowed()) return { status: 'disabled' };
          if (!Number.isFinite(converted?.options?.size) || converted.options.size <= 0 || converted.options.size > MAX_EXERCISE_IMAGE_FILE_BYTES ||
              typeof converted.targetFilePath !== 'string' || !converted.targetFilePath.startsWith('data://download/')) return unavailable('CONVERSION_OUTPUT_INVALID');
          files[index].ready = true;
          files[index].targetPath = converted.targetFilePath;
          files[index].converting = false;
          delete files[index].pendingPath;
          save(files);
        }
        if (!allowed()) return { status: 'disabled' };
        stage = 'transfer';
        sendFile(files[index].targetPath, { type: 'exercise-image', imageUrl: url, requestId, cached: false });
        files.push(files.splice(index, 1)[0]);
        try { save(files); } catch {}
        return { status: 'queued', imageUrl: url };
      } catch (error) {
        if (!active.canceled && onFailure) {
          const details = { stage, code: error?.code === 'HTTP_STATUS' || error?.code === 'NATIVE_FAILURE' ? error.code : 'UNEXPECTED' };
          if (details.code === 'HTTP_STATUS' && Number.isInteger(error.statusCode)) details.statusCode = error.statusCode;
          if (details.code === 'NATIVE_FAILURE' && Number.isInteger(error.nativeCode)) details.nativeCode = error.nativeCode;
          if (details.code === 'NATIVE_FAILURE' && safeDetail(error.nativeMessage)) details.message = safeDetail(error.nativeMessage);
          if (details.code === 'UNEXPECTED') details.message = String(error?.message || error).replace(/(?:https?:\/\/|data:\/\/)\S+/g, '[path]').slice(0, 120);
          onFailure(details);
        }
        const code = /downloadFile is not supported in simulator/i.test(error?.nativeMessage || '')
          ? 'SIMULATOR_UNSUPPORTED'
          : error?.code === 'HTTP_STATUS' || error?.code === 'NATIVE_FAILURE' || error?.code === 'TIMEOUT'
          ? error.code : active.canceled ? 'CANCELED' : 'UNEXPECTED';
        const result = unavailable(`${stage.toUpperCase()}_${code}`);
        if (code === 'HTTP_STATUS' && Number.isInteger(error.statusCode)) result.statusCode = error.statusCode;
        if (code === 'NATIVE_FAILURE') {
          if (Number.isInteger(error.nativeCode)) result.nativeCode = error.nativeCode;
          result.detail = safeDetail(error.nativeMessage) || (error.eventPresent ? 'NO_MESSAGE' : 'NO_EVENT');
        }
        return result;
      } finally {
        if (operation === active) operation = null;
      }
    }

  return {
    cancel,
    generation,
    load(params = {}) {
      if (!isEnabled()) return Promise.resolve({ status: 'disabled' });
      if (!operation) {
        const currentPromise = performLoad(params);
        queuePromise = currentPromise.catch(() => {});
        return currentPromise;
      }
      const run = () => performLoad(params);
      const nextPromise = queuePromise.then(run, run);
      queuePromise = nextPromise.catch(() => {});
      return nextPromise;
    },
  };
}


