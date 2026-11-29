import { BaseSideService } from '@zeppos/zml/base-side';
import { createSideRouter } from './router.js';
import { createLiftosaurApiClient } from './liftosaur-api-client.js';
import { createProgramService } from './program-service.js';
import { createReferenceData } from './reference-data.js';
import { createDummyProgramService } from './dummy-program-service.js';
import { createDummyWorkoutService } from './dummy-workout-service.js';
import { getOrCreateClientIdentity } from './client-identity.js';
import { createWorkoutService } from './workout-service.js';
import { normalizeGetReadySeconds } from '../shared/timed-settings.js';
import { normalizeExerciseImages } from '../shared/exercise-images.js';
import { normalizeWorkoutDisplaySettings } from '../shared/workout-display-settings.js';
import { WATCH_OPTIONS, normalizeWatchOptions } from '../shared/watch-options.js';
import { createExerciseImageService } from './exercise-image-service.js';

let sideServiceInstance = null;

function extractApiKeyString(val) {
  if (!val) return null;
  if (typeof val === 'string') {
    const str = val.trim();
    if ((str.startsWith('"') && str.endsWith('"')) || (str.startsWith('{') && str.endsWith('}'))) {
      try {
        return extractApiKeyString(JSON.parse(str));
      } catch (e) {
        // Not JSON: fall through and use the raw string.
      }
    }
    return str.length > 5 ? str : null;
  }
  if (typeof val === 'object') {
    if (typeof val.value === 'string') return extractApiKeyString(val.value);
    if (typeof val.apiKey === 'string') return extractApiKeyString(val.apiKey);
  }
  return null;
}

function getEffectiveApiKey() {
  try {
    if (typeof settings !== 'undefined' && settings?.settingsStorage) {
      const direct = extractApiKeyString(settings.settingsStorage.getItem('apiKey'));
      if (direct) return direct;
    }
    if (sideServiceInstance?.settings) {
      const fromInstance = extractApiKeyString(sideServiceInstance.settings.getItem('apiKey'));
      if (fromInstance) return fromInstance;
    }
  } catch (err) {
    console.log('[liftosaur-side] settings read failed:', err?.message || String(err));
  }
  return null;
}

function getEffectiveStorage() {
  const storage = (typeof settings !== 'undefined' && settings?.settingsStorage)
    ? settings.settingsStorage
    : (sideServiceInstance?.settings?.settingsStorage || sideServiceInstance?.settings);
  if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
    return storage;
  }
  return null;
}

function getEffectiveSettings() {
  const apiKey = getEffectiveApiKey();
  let screenOnDuration = 120;
  let getReadySeconds = 5;
  let exerciseImages = false;
  let displaySettings = normalizeWorkoutDisplaySettings();
  let watchOptions = normalizeWatchOptions();

  try {
    const storage = getEffectiveStorage();
    if (!storage) {
      throw new Error('Persistent phone storage unavailable');
    }

    if (storage) {
      getReadySeconds = normalizeGetReadySeconds(storage.getItem('getReadySeconds'));
      exerciseImages = normalizeExerciseImages(storage.getItem('exerciseImages'));
      displaySettings = normalizeWorkoutDisplaySettings({
        showWorkoutProgress: storage.getItem('showWorkoutProgress'),
        showPlateBreakdown: storage.getItem('showPlateBreakdown'),
      });
      watchOptions = normalizeWatchOptions(Object.fromEntries(WATCH_OPTIONS.map(({ key }) => [key, storage.getItem(key)])));
      const rawScreenDuration = storage.getItem('screenOnDuration');
      let parsedScreenDuration = rawScreenDuration;
      if (typeof rawScreenDuration === 'string') {
        try {
          parsedScreenDuration = JSON.parse(rawScreenDuration);
        } catch (e) {
          parsedScreenDuration = rawScreenDuration;
        }
      }
      if (typeof parsedScreenDuration === 'object' && parsedScreenDuration !== null) {
        parsedScreenDuration = parsedScreenDuration.value;
      }
      if (parsedScreenDuration === 'always') {
        screenOnDuration = 'always';
      } else {
        const seconds = Number(parsedScreenDuration);
        screenOnDuration = [60, 120, 240].includes(seconds) ? seconds : 120;
      }
    }
  } catch (err) {
    console.log('[liftosaur-side] local settings read failed:', err?.message || String(err));
  }

  return {
    apiKey,
    screenOnDuration,
    getReadySeconds,
    exerciseImages,
    ...displaySettings,
    ...watchOptions,
  };
}

let cachedKey = null;
let cachedDeviceId = null;
let cachedProgramService = null;
let cachedWorkoutService = null;
let exerciseImageService = null;

function getServices() {
  const effective = getEffectiveSettings();
  const apiKey = effective.apiKey;
  const isDemo = !apiKey || apiKey.toLowerCase() === 'dummy' || apiKey.toLowerCase() === 'demo';

  if (isDemo) {
    if (!cachedProgramService || !cachedWorkoutService || cachedKey !== 'dummy') {
      cachedKey = 'dummy';
      cachedDeviceId = null;
      cachedProgramService = createDummyProgramService();
      cachedWorkoutService = createDummyWorkoutService({
        catalogService: cachedProgramService,
        getLocalSettings: getEffectiveSettings,
      });
    }
    return {
      programService: cachedProgramService,
      workoutService: cachedWorkoutService,
    };
  }

  const storage = getEffectiveStorage();
  let deviceId = null;
  try {
    deviceId = storage ? getOrCreateClientIdentity(storage) : null;
  } catch (err) {
    console.log('[liftosaur-side] device identity unavailable');
  }

  if (
    apiKey !== cachedKey ||
    deviceId !== cachedDeviceId ||
    !cachedProgramService ||
    !cachedWorkoutService
  ) {
    cachedKey = apiKey;
    cachedDeviceId = deviceId;
    const client = createLiftosaurApiClient({
      apiKey,
      deviceId,
      clientName: 'liftosaur-zepp-os/0.4.0',
    });
    const referenceData = createReferenceData({ client });
    cachedProgramService = createProgramService({
      client,
      referenceData,
    });
    cachedWorkoutService = createWorkoutService({
      client,
      catalogService: cachedProgramService,
      getLocalSettings: getEffectiveSettings,
    });
  }

  return {
    programService: cachedProgramService,
    workoutService: cachedWorkoutService,
  };
}

AppSideService(
  BaseSideService({
    onInit() {
      console.log('[liftosaur-side] onInit');
      sideServiceInstance = this;
      exerciseImageService = createExerciseImageService({
        download: (url, options) => this.download(url, options),
        convert: (options) => this.convert(options),
        sendFile: (path, params) => this.sendFile(path, params),
        isEnabled: () => getEffectiveSettings().exerciseImages,
        storage: getEffectiveStorage(),
        onFailure: (details) => console.log('[liftosaur-side] exercise image failed', details),
      });
    },

    onSettingsChange({ key } = {}) {
      if (key === 'exerciseImages') exerciseImageService?.cancel();
      console.log('[liftosaur-side] settings changed:', key);
      sideServiceInstance = this;
      cachedKey = null;
      cachedDeviceId = null;
      cachedProgramService = null;
      cachedWorkoutService = null;
    },

    onRequest(req, res) {
      sideServiceInstance = this;
      console.log('[liftosaur-side] request', req?.type);

      const { programService, workoutService } = getServices();
      const router = createSideRouter({
        exerciseImageService,
        programService,
        workoutService,
        diagnosticsStorage: getEffectiveStorage(),
        workoutAbandoner: async () => {
          console.log('[liftosaur-side] workout abandoned');
          return { status: 'abandoned' };
        },
      });

      router
        .handle(req)
        .then((response) => {
          console.log('[liftosaur-side] reply', response?.type, response?.payload?.code || '');
          res(null, response);
        })
        .catch((err) => {
          console.log('[liftosaur-side] unhandled error:', err?.message || String(err));
          res({ code: 500, message: err?.message || 'Internal error' });
        });
    },

    onRun() {
      sideServiceInstance = this;
    },

    onDestroy() {
      exerciseImageService?.cancel();
      exerciseImageService = null;
      sideServiceInstance = null;
    },
  })
);
