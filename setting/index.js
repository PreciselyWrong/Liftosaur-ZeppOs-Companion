import { normalizeGetReadySeconds } from '../shared/timed-settings.js';
import { normalizeExerciseImages } from '../shared/exercise-images.js';
import { normalizeWorkoutDisplaySettings } from '../shared/workout-display-settings.js';
import { WORKOUT_DIAGNOSTICS_KEY, WORKOUT_DIAGNOSTICS_ENABLED_KEY, WORKOUT_DIAGNOSTICS_EMPTY, formatWorkoutDiagnostics, normalizeWorkoutDiagnosticsEnabled, summarizeWorkoutHealth, withoutDiagnosticSteps } from '../shared/workout-diagnostics.js';
import { MEMORY_THRESHOLDS } from '../shared/memory-governor.js';
import { WATCH_OPTIONS, normalizeWatchOptions } from '../shared/watch-options.js';

function isDemoApiKey(value) {
  const key = String(value || '').trim().toLowerCase();
  return !key || key === 'demo' || key === 'dummy';
}

function normalizeScreenOnDuration(value) {
  let candidate = value;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch (e) {
      // Plain Select values are not JSON.
    }
  }
  if (typeof candidate === 'object' && candidate !== null) {
    candidate = candidate.value;
  }
  if (candidate === 'always') return 'always';
  const seconds = Number(candidate);
  return [60, 120, 240].includes(seconds) ? seconds : 120;
}

function normalizeDisplaySetting(key) {
  return (value) => normalizeWorkoutDisplaySettings({ [key]: value })[key];
}

const GET_READY_OPTIONS = [
  { name: 'Off', value: '0' },
  { name: '3 sec', value: '3' },
  { name: '5 sec', value: '5' },
  { name: '10 sec', value: '10' },
];
const SCREEN_ON_OPTIONS = [
  { name: '60 sec', value: '60' },
  { name: '120 sec', value: '120' },
  { name: '240 sec', value: '240' },
  { name: 'Always', value: 'always' },
];
const API_KEY_STEPS = [
  '1. Open Liftosaur.',
  '2. Go to Settings > API Keys.',
  '3. Copy your personal key.',
  '4. Paste it in the field above.',
];
const REPORT_TAIL_LINES = 3;
const BYTES_PER_KB = 1024;

// Only the Workout app reads the watch options. This page is built as the Companion's; the Workout
// generator switches this on in its copy.
const SHOWS_WATCH_OPTIONS = false;

// Options the watch app already reads. The rest are stored and sent to the watch but have no effect
// there yet, so they stay hidden until the watch code reads them and their name is added here.
const WIRED_OPTIONS = [
  'memoryMode', 'imagesInList', 'imagesInInfo', 'imagesInPrepare', 'imagePreload', 'restHalo', 'smoothCountdown',
  'restVibration', 'restWarning', 'showRpeStepper', 'showRepsStepper', 'showWeightStepper', 'showInfoButton',
  'showClock', 'syncMode', 'startOnNextWorkout',
];
const bool = (label, helper) => ({ label, helper });
const choice = (label, helper, ...choices) => ({ label, helper, options: choices.map(([name, value]) => ({ name, value })) });
const STEPPER_HELPER = 'Hiding it frees a little memory. A set that needs it still shows it.';
const OPTION_GROUPS = [
  ['Memory', {
    memoryMode: choice('Memory mode', 'Auto sheds images and effects when the watch is low on memory; Full always never does, and the watch may restart.',
      ['Auto', 'auto'], ['Light always', 'light'], ['Full always', 'full']),
  }],
  ['Exercise image places', {
    imagesInList: bool('Images in the list', 'Each picture in the exercise list or overview uses watch memory.'),
    imagesInInfo: bool('Images in Info', 'One picture on the Info pages, loaded when you open them.'),
    imagesInPrepare: bool('Images in Prepare', 'One picture in the Prepare view while you rest.'),
    imagePreload: bool('Preload the day\'s images', 'Fetches pictures ahead of time: more phone traffic and watch storage, fewer waits.'),
  }],
  ['Rest', {
    restHalo: bool('Rest halo', 'Glow around the rest ring; costs a little memory and battery.'),
    smoothCountdown: bool('Smooth countdown', 'Redraws the countdown four times a second; off redraws once a second and saves battery.'),
    restVibration: bool('Rest end vibration', 'Vibrates when rest ends.'),
    restWarning: choice('Early warning', 'Vibrates shortly before rest ends.', ['Off', 'off'], ['5 sec', '5'], ['8 sec', '8'], ['10 sec', '10']),
  }],
  ['Set screen', {
    showRpeStepper: bool('RPE stepper', STEPPER_HELPER),
    showRepsStepper: bool('Reps stepper', STEPPER_HELPER),
    showWeightStepper: bool('Weight stepper', STEPPER_HELPER),
    showInfoButton: bool('Info button', 'Opens the exercise notes and pictures.'),
    showClock: bool('Clock', 'Redrawn every minute. The sync status always stays.'),
  }],
  ['Sync and start', {
    syncMode: choice('Check the phone for changes', 'Rare saves battery; Only when I tap checks just when you ask.',
      ['Normal', 'normal'], ['Rare', 'rare'], ['Only when I tap', 'manual']),
    startOnNextWorkout: bool('Open on the next workout', 'Skips program browsing and opens your next workout.'),
  }],
];
const memoryVerdict = (minFree) => {
  const { CRITICAL_BYTES, RED_BYTES, AMBER_BYTES } = MEMORY_THRESHOLDS;
  const kb = (bytes) => `${bytes / BYTES_PER_KB} KB`;
  if (minFree < CRITICAL_BYTES) return `Critical: under ${kb(CRITICAL_BYTES)}, images are paused`;
  if (minFree < RED_BYTES) return `Low: under ${kb(RED_BYTES)}, images are paused`;
  if (minFree < AMBER_BYTES) return `Getting low: under ${kb(AMBER_BYTES)}, images are still shown`;
  return `Good: ${kb(AMBER_BYTES)} or more`;
};

// Zepp Select shows no current choice on its own, so the label carries it.
function settingSummary(label, options, value) {
  const selected = options.find((option) => option.value === String(value)) || options[0];
  return `${label}: ${selected.name}`;
}

const CARD_STYLE = {
  width: '100%',
  maxWidth: '440px',
  margin: '0 auto 14px',
  padding: '20px 16px',
  display: 'flex',
  flexDirection: 'column',
  backgroundColor: '#FFFFFF',
  borderRadius: '16px',
  boxSizing: 'border-box',
};

const STATUS_STYLE = {
  width: '100%',
  padding: '12px',
  marginBottom: '12px',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: '10px',
  boxSizing: 'border-box',
  textAlign: 'center',
};

const SECTION_TITLE_STYLE = {
  display: 'block',
  width: '100%',
  marginBottom: '8px',
  color: '#6D4AE8',
  fontSize: '20px',
  fontWeight: 'bold',
  textAlign: 'center',
};

const LABEL_STYLE = {
  display: 'block',
  width: '100%',
  color: '#111827',
  fontSize: '16px',
  fontWeight: '600',
  textAlign: 'center',
};

const HELPER_STYLE = {
  display: 'block',
  width: '100%',
  marginBottom: '12px',
  color: '#6B7280',
  fontSize: '15px',
  lineHeight: '20px',
  textAlign: 'center',
};

const BODY_STYLE = {
  display: 'block',
  width: '100%',
  marginBottom: '4px',
  color: '#374151',
  fontSize: '15px',
  lineHeight: '20px',
  textAlign: 'left',
  userSelect: 'text',
  WebkitUserSelect: 'text',
};

function helperText(text) {
  return Text({ paragraph: true, align: 'center', style: HELPER_STYLE }, text);
}

function bodyText(text) {
  return Text({ paragraph: true, align: 'left', style: BODY_STYLE }, text);
}

function withHelper(control, helper) {
  return helper ? [control, helperText(helper)] : [control];
}

function section(title, description, children) {
  return View({ style: CARD_STYLE }, [
    Text({ paragraph: true, align: 'center', style: SECTION_TITLE_STYLE }, title),
    ...(description ? [helperText(description)] : []),
    ...children,
  ]);
}

function watchStatusLines(summary) {
  if (!summary) return [helperText('The watch has not reported yet. Open Lifto on the watch to send its status.')];
  const { at, minFree, imageRequests, imageRefusals, imageFailures, saveWorstMs, saveFailures } = summary;
  return [
    ...(Number.isSafeInteger(at) ? [bodyText(`Last report: ${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`)] : []),
    ...(Number.isSafeInteger(minFree)
      ? [bodyText(`Lowest free memory: ${Math.round(minFree / BYTES_PER_KB)} KB`), bodyText(memoryVerdict(minFree))]
      : []),
    bodyText(`Images: ${imageRequests || 0} requested, ${imageRefusals || 0} refused for low memory, ${imageFailures || 0} failed`),
    ...(Number.isSafeInteger(saveWorstMs) ? [bodyText(`Slowest set save: ${saveWorstMs} ms`)] : []),
    bodyText(`Session saves that failed: ${saveFailures || 0}`),
  ];
}

function aboutLine(summary) {
  return helperText(summary?.appVersion
    ? `Lifto watch app ${summary.appVersion}${Number.isSafeInteger(summary.appCode) ? ` (build ${summary.appCode})` : ''}`
    : 'The watch app version shows here once the watch has reported.');
}

function diagnosticsReport(stored) {
  const report = formatWorkoutDiagnostics(stored);
  return [
    Text({ paragraph: true, align: 'center', style: LABEL_STYLE }, 'Recent watch steps'),
    helperText('Sent when Lifto connects or resumes.'),
    ...report.split('\n').slice(-REPORT_TAIL_LINES).map(bodyText),
    ...(report !== WORKOUT_DIAGNOSTICS_EMPTY
      ? withHelper(TextInput({
          label: 'Select and copy logs',
          multiline: true,
          value: report,
          rows: 6,
          labelStyle: LABEL_STYLE,
          subStyle: { width: '100%' },
          onChange: () => {
            // Keep selection enabled without saving edits to the diagnostic report.
          },
        }), 'Open the field, then long-press, Select all and Copy.')
      : []),
  ];
}

AppSettingsPage({
  state: {
    apiKey: '',
    screenOnDuration: 120,
    getReadySeconds: 5,
    exerciseImages: false,
    showWorkoutProgress: false,
    showPlateBreakdown: true,
    workoutDiagnosticsEnabled: false,
  },

  build(props) {
    this.getStorage(props);
    const storage = props.settingsStorage;

    const trimmedKey = (this.state.apiKey || '').trim();
    const hasKey = !isDemoApiKey(trimmedKey) && trimmedKey.length > 5;
    const maskedKey = hasKey
      ? `${trimmedKey.slice(0, 8)}****${trimmedKey.slice(-4)}`
      : 'None';

    // Every control saves its normalized value as a string, the shape all phone and watch readers accept.
    const save = (key, storageKey, value) => {
      this.state[key] = value;
      storage.setItem(storageKey, String(value));
      return value;
    };
    const toggleSetting = ({ label, key, storageKey = key, normalize, helper, onSaved = () => {} }) => withHelper(
      Toggle({
        label,
        value: this.state[key],
        onChange: (value) => onSaved(save(key, storageKey, normalize(value))),
      }),
      helper
    );
    const selectSetting = ({ label, key, options, normalize, helper, current = this.state[key] }) => {
      const value = String(current);
      return withHelper(
        Select({
          label: settingSummary(label, options, value),
          value,
          options,
          onChange: (next) => save(key, key, normalize(next)),
        }),
        helper
      );
    };

    const optionSections = () => {
      const stored = normalizeWatchOptions(Object.fromEntries(WATCH_OPTIONS.map(({ key }) => [key, storage.getItem(key)])));
      const saveOption = (key) => (value) => save(key, key, normalizeWatchOptions({ [key]: value })[key]);
      return OPTION_GROUPS.flatMap(([title, group]) => {
        const controls = Object.entries(group).filter(([key]) => SHOWS_WATCH_OPTIONS && WIRED_OPTIONS.includes(key)).flatMap(([key, { label, helper, options }]) => (options
          ? selectSetting({ label, key, options, normalize: (value) => normalizeWatchOptions({ [key]: value })[key], helper, current: stored[key] })
          : withHelper(Toggle({ label, value: stored[key] === 'true', onChange: saveOption(key) }), helper)));
        return controls.length ? [section(title, null, controls)] : [];
      });
    };
    const healthSummary = summarizeWorkoutHealth(storage.getItem(WORKOUT_DIAGNOSTICS_KEY));

    return View(
      {
        style: {
          padding: '16px 12px 24px',
          backgroundColor: '#F4F3F8',
          minHeight: '100%',
        },
      },
      [
        section('Connection', null, [
          View(
            {
              style: {
                ...STATUS_STYLE,
                backgroundColor: hasKey ? '#ECFDF5' : '#F5F3FF',
                border: `1px solid ${hasKey ? '#A7F3D0' : '#DDD6FE'}`,
              },
            },
            [
              Text(
                {
                  paragraph: true,
                  align: 'center',
                  style: {
                    display: 'block',
                    width: '100%',
                    marginBottom: '2px',
                    fontSize: '16px',
                    fontWeight: 'bold',
                    color: hasKey ? '#065F46' : '#5B43B5',
                    textAlign: 'center',
                  },
                },
                hasKey ? 'Connected to Liftosaur' : 'Demo mode'
              ),
              Text(
                {
                  paragraph: true,
                  align: 'center',
                  style: {
                    display: 'block',
                    width: '100%',
                    fontSize: '15px',
                    color: hasKey ? '#047857' : '#6D4AE8',
                    textAlign: 'center',
                  },
                },
                hasKey ? maskedKey : 'Add an API key to sync your workouts.'
              ),
            ]
          ),
          TextInput({
            label: 'Liftosaur API key',
            labelStyle: LABEL_STYLE,
            placeholder: 'Paste lftsk_... here',
            value: this.state.apiKey,
            // Kept because it is the path proven on real phones; every reader trims the key.
            settingsKey: 'apiKey',
            subStyle: {
              color: '#6B7280',
              fontSize: '15px',
              textAlign: 'center',
            },
            description: hasKey ? 'Tap to replace your key' : 'Tap to add your key',
            // Zepp calls this when the lifter confirms the field, so no separate save step is needed.
            onChange: (val) => {
              const clean = (typeof val === 'object' && val !== null ? (val.value || '') : String(val || '')).trim();
              this.state.apiKey = clean;
              storage.setItem('apiKey', clean);
            },
          }),
          ...(hasKey ? [] : [helperText('Find your API key in Liftosaur.'), ...API_KEY_STEPS.map(bodyText)]),
          ...(hasKey
            ? [Button({
                label: 'Disconnect',
                style: {
                  width: '100%',
                  marginTop: '8px',
                  padding: '10px',
                  backgroundColor: '#FEF2F2',
                  color: '#B91C1C',
                  border: '1px solid #FECACA',
                  borderRadius: '10px',
                  fontSize: '16px',
                  fontWeight: '600',
                  textAlign: 'center',
                },
                onClick: () => {
                  this.state.apiKey = '';
                  storage.removeItem('apiKey');
                },
              })]
            : []),
        ]),

        section('Watch status', null, watchStatusLines(healthSummary)),

        section('Sets and rest', 'Rest timers follow your Liftosaur settings.', [
          ...selectSetting({
            label: 'Ready countdown',
            key: 'getReadySeconds',
            options: GET_READY_OPTIONS,
            normalize: normalizeGetReadySeconds,
            helper: 'Counts down before a timed set starts.',
          }),
        ]),

        section('Workout display', null, [
          ...selectSetting({
            label: 'Screen timeout',
            key: 'screenOnDuration',
            options: SCREEN_ON_OPTIONS,
            normalize: normalizeScreenOnDuration,
          }),
          ...toggleSetting({
            label: 'Exercise images',
            key: 'exerciseImages',
            normalize: normalizeExerciseImages,
            helper: 'Uses the most watch memory; paused automatically when the watch is low on memory.',
          }),
          ...toggleSetting({
            label: 'Workout progress',
            key: 'showWorkoutProgress',
            normalize: normalizeDisplaySetting('showWorkoutProgress'),
            helper: 'Show completed sets at the top of the watch.',
          }),
          ...toggleSetting({
            label: 'Plate breakdown',
            key: 'showPlateBreakdown',
            normalize: normalizeDisplaySetting('showPlateBreakdown'),
            helper: 'Recomputed on each weight change while resting or editing a set.',
          }),
        ]),

        ...optionSections(),

        section('Diagnostics', null, [
          ...toggleSetting({
            label: 'Record watch diagnostics',
            key: 'workoutDiagnosticsEnabled',
            storageKey: WORKOUT_DIAGNOSTICS_ENABLED_KEY,
            normalize: normalizeWorkoutDiagnosticsEnabled,
            helper: 'Adds a write on each tap, for troubleshooting. Open this Lifto app on the watch to apply the change.',
            onSaved: (enabled) => {
              if (enabled) return;
              // The step log goes; the health summary stays, it is counters and memory figures only.
              const kept = withoutDiagnosticSteps(storage.getItem(WORKOUT_DIAGNOSTICS_KEY));
              if (kept) storage.setItem(WORKOUT_DIAGNOSTICS_KEY, kept);
              else storage.removeItem(WORKOUT_DIAGNOSTICS_KEY);
            },
          }),
          ...(this.state.workoutDiagnosticsEnabled ? diagnosticsReport(storage.getItem(WORKOUT_DIAGNOSTICS_KEY)) : []),
        ]),

        section('About', null, [aboutLine(healthSummary)]),
      ]
    );
  },

  getStorage(props) {
    Object.assign(this.state, normalizeWorkoutDisplaySettings({
      showWorkoutProgress: props.settingsStorage.getItem('showWorkoutProgress'),
      showPlateBreakdown: props.settingsStorage.getItem('showPlateBreakdown'),
    }));
    this.state.exerciseImages = normalizeExerciseImages(props.settingsStorage.getItem('exerciseImages'));
    this.state.workoutDiagnosticsEnabled = normalizeWorkoutDiagnosticsEnabled(
      props.settingsStorage.getItem(WORKOUT_DIAGNOSTICS_ENABLED_KEY)
    );
    const raw = props.settingsStorage.getItem('apiKey');
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw);
        this.state.apiKey = typeof parsed === 'string' ? parsed : (parsed?.value || raw);
      } catch (e) {
        this.state.apiKey = raw;
      }
    } else if (typeof raw === 'object' && raw !== null) {
      this.state.apiKey = raw.value || '';
    } else {
      this.state.apiKey = '';
    }
    this.state.screenOnDuration = normalizeScreenOnDuration(
      props.settingsStorage.getItem('screenOnDuration')
    );
    this.state.getReadySeconds = normalizeGetReadySeconds(
      props.settingsStorage.getItem('getReadySeconds')
    );
  },
});
