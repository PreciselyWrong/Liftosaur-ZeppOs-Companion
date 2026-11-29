import test from 'node:test';
import { readWatchOptions } from '../shared/watch-options.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as watchLayout from '../shared/watch-layout.js';
import { normalizeWorkoutDisplaySettings, weightStepperDisplay } from '../shared/workout-display-settings.js';
import { normalizeExerciseImages } from '../shared/exercise-images.js';
import { exerciseDisplayImageUrl } from '../shared/exercise-notes.js';
import { isPurpleRestRing, darkenColor } from '../shared/rest-visual.js';

const imageUrl = 'https://www.liftosaur.com/externalimages/exercises/single/small/squat.png';

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  return source.slice(start, source.indexOf('\nfunction ', start + 1));
}

// Renders the real set screen of a product with recording widget and image stubs.
function renderSetScreen(product, { resting, warmup, imageStatus, rpe = null, hidden = {}, weight = 60, account = {} }) {
  const source = fs.readFileSync(`${product}/common/index.js`, 'utf8');
  const widgets = [];
  const imageCalls = [];
  const record = (type) => (props) => {
    const entry = { type, ...props };
    widgets.push(entry);
    return entry;
  };
  const set = { isWarmup: warmup, weight, reps: 5, targetRpe: rpe };
  const pending = {
    setIndex: 0, totalSets: 3, exerciseName: 'Squat', exerciseDetails: 'Deep squat', exerciseImageUrl: imageUrl,
    loadingEquipment: 'barbell', changes: { exercise: false, weight: false, reps: false, rpe: false }, set,
  };
  const view = {
    state: resting ? 'REST' : 'ACTIVE_SET',
    rest: resting ? { remaining: 59, isPaused: false, isOvertime: false } : null,
    pending: resting ? pending : null,
    currentSet: set, exerciseName: 'Squat', exerciseDetails: 'Deep squat', exerciseImageUrl: imageUrl,
    currentSetIndex: 0, totalSets: 3, unit: 'kg', elapsedSeconds: 125, isWorkoutPaused: false,
  };
  const controller = {
    skipWarmup: () => false, adjustWeight() {}, adjustReps() {}, adjustRpe() {}, completeSet() {}, nextSet() {},
    startTimedSet() {}, view: () => view,
  };
  const env = {
    ...watchLayout,
    normalizeWorkoutDisplaySettings, weightStepperDisplay, normalizeExerciseImages, exerciseDisplayImageUrl,
    isPurpleRestRing, darkenColor,
    memoryGovernor: { allowsImageDecode: () => true, allowsDecorativeHalos: () => true, showsLowMemoryChip: () => false },
    accountSettings: { exerciseImages: true, ...account },
    THEME: { bg: 0, card: 1, cardActive: 2, primaryLight: 3, textPrimary: 4, textSecondary: 5, success: 6 },
    widget: { BUTTON: 'button', TEXT: 'text', IMG: 'img', FILL_RECT: 'fill_rect' },
    align: { CENTER_H: 1, CENTER_V: 2, LEFT: 3 },
    text_style: { NONE: 0 },
    px: (value) => value,
    font: (role) => watchLayout.TYPOGRAPHY[role] || 20,
    formatSeconds: () => '0:59',
    formatActiveSetProgress: () => (warmup ? 'WARMUP 1/2' : 'SET 1/3'),
    formatLoadoutLabel: () => '60 KG',
    plateLabelForSet: () => '60 KG',
    formatEditableSetValue: (value) => String(value),
    truncate: (text) => text,
    supersetColor: () => 0,
    SESSION_STATES: { REST: 'REST', FINISHED: 'FINISHED', ACTIVE_SET: 'ACTIVE_SET' },
    renderRestBezel() {}, renderPreparedTopBar() {}, renderTopBar() {},
    preparationImageUrl: null,
    exerciseImages: {
      load: (url) => imageCalls.push(['load', url]),
      prefetch: (url) => imageCalls.push(['prefetch', url]),
      get: () => ({ status: imageStatus, src: imageStatus === 'ready' ? 'data://download/squat.png' : null }),
    },
    openNotes() {}, openTextModal() {}, checkRequiredPhoneInput: () => null, stopVibration() {},
    restAlertTracker: { reset() {} }, restStatusColor: () => 7, watchOptions: readWatchOptions(), hiddenSteppers: hidden, releaseHeldSteppers() {},
    workoutController: controller, session: controller,
    submitWorkout() {}, scheduleRenderUI() {}, renderUI() {}, persistAndRender: (fn) => fn(),
    controllerUiDirty: false, liveWidgets: {}, phoneRequiredReason: null, timedTargetAlerted: false,
    refreshActiveSetControls() {},
    addWidget: (type, props) => record(type)(props),
    addLiveLabel: (key, props) => record('button')({ key, ...props }),
    addLiveButton: (key, props) => record('button')({ key, ...props }),
    updateLiveWidget: () => true,
  };
  const helpers = ['renderExerciseInfo', 'renderStepper', 'renderPreparationImage']
    .filter((name) => source.includes(`function ${name}(`))
    .map((name) => extractFunction(source, name)).join('\n');
  const render = new Function('env', `with (env) { ${helpers}\n${extractFunction(source, 'renderActiveSetScreen')}; return renderActiveSetScreen; }`)(env);
  render(view);
  const button = (text) => widgets.find((entry) => entry.text === text);
  return {
    widgets,
    imageCalls,
    image: widgets.find((entry) => entry.type === 'img'),
    tile: widgets.find((entry) => entry.type === 'fill_rect' && entry.color === 0xffffff),
    skip: button('Skip'),
    info: button('Info'),
    title: widgets.find((entry) => entry.key === 'exerciseTitle'),
    firstRowY: Math.min(...widgets.filter((entry) => entry.text === '-').map((entry) => entry.y)),
  };
}

const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

for (const product of ['data-widget', 'page']) {
  test(`${product} Prepare shows the exercise image and Skip warm-up together`, () => {
    const screen = renderSetScreen(product, { resting: true, warmup: true, imageStatus: 'ready' });
    assert.ok(screen.image, 'the image is drawn next to Skip');
    assert.ok(screen.skip, 'Skip stays available');
    for (const [name, other] of [['Info', screen.info], ['title', screen.title], ['image', screen.tile]]) {
      assert.ok(!overlaps(screen.skip, other), `Skip must not cover the ${name}`);
    }
    assert.ok(!overlaps(screen.tile, screen.title));
    assert.ok(screen.tile.y + screen.tile.h <= screen.firstRowY && screen.skip.y + screen.skip.h <= screen.firstRowY);
  });

  test(`${product} set screen shows a cached exercise image without asking the phone`, () => {
    const screen = renderSetScreen(product, { resting: false, warmup: false, imageStatus: 'ready' });
    assert.ok(screen.image, 'a flash-cached image is drawn during the set');
    assert.equal(screen.image.src, 'data://download/squat.png');
    assert.deepEqual(screen.imageCalls, [], 'the set screen never starts a BLE image transfer');
    assert.ok(!overlaps(screen.tile, screen.title));
    assert.ok(screen.tile.y + screen.tile.h <= screen.firstRowY, 'the steppers keep their rows');
  });

  test(`${product} set screen leaves the header unchanged when the image is not in flash`, () => {
    for (const imageStatus of ['loading', 'unavailable']) {
      const screen = renderSetScreen(product, { resting: false, warmup: true, imageStatus });
      assert.equal(screen.image, undefined);
      assert.deepEqual(screen.imageCalls, []);
      assert.deepEqual({ x: screen.skip.x, y: screen.skip.y }, { x: 62, y: 88 }, 'Skip keeps its corner');
    }
  });
}

const hiddenCases = [{}, { weight: true }, { reps: true }, { rpe: true }, { weight: true, rpe: true }, { weight: true, reps: true }, { reps: true, rpe: true }];

// Every control is a circle or a pill (radius half its height): its farthest point from the screen
// center is the far edge of one end cap, which is what the round bezel clips first.
function pillReach(rect) {
  const radius = Math.min(rect.w, rect.h) / 2;
  const cy = rect.y + rect.h / 2;
  return Math.max(...[rect.x + radius, rect.x + rect.w - radius].map((cx) => Math.hypot(cx - 240, cy - 240))) + radius;
}

function stepperRects(widgets) {
  const rects = widgets.filter((entry) => entry.type === 'button' && typeof entry.click_func === 'function');
  return rects;
}

for (const product of ['data-widget', 'page']) {
  test(`${product} the exercise image is created before, and so under, every control, and scaled into its tile`, () => {
    for (const rpe of [null, 8]) {
      const screen = renderSetScreen(product, { resting: false, warmup: false, imageStatus: 'ready', rpe });
      const imageIndex = screen.widgets.indexOf(screen.image);
      assert.ok(imageIndex >= 0);
      screen.widgets.forEach((entry, index) => {
        if (entry.type === 'button') assert.ok(index > imageIndex, `a control (${entry.text || entry.key}) is created after the image, so it stays on top`);
      });
      assert.equal(screen.image.auto_scale, true, 'the widget scales the image to its box');
      const inner = watchLayout.ACTIVE_SET_IMAGE_TILE.inner;
      assert.deepEqual({ x: screen.image.x, y: screen.image.y, w: screen.image.w, h: screen.image.h }, inner);
    }
  });

  test(`${product} each value label sits strictly between its minus and plus buttons`, () => {
    for (const rpe of [null, 8]) {
      for (const hidden of hiddenCases) {
        const { widgets } = renderSetScreen(product, { resting: false, warmup: false, imageStatus: 'unavailable', rpe, hidden });
        for (const key of ['weight', 'reps', 'rpe']) {
          const value = widgets.find((entry) => entry.key === `${key}-value`);
          if (!value) continue;
          const row = widgets.filter((entry) => entry.type === 'button' && (entry.text === '-' || entry.text === '−' || entry.text === '+') && entry.y === value.y);
          assert.equal(row.length, 2, `${key} has its two buttons`);
          const [minus, plus] = row.sort((a, b) => a.x - b.x);
          assert.ok(value.x >= minus.x + minus.w + 4, `${product} ${key} value starts clear of the minus button`);
          assert.ok(value.x + value.w <= plus.x - 4, `${product} ${key} value ends clear of the plus button`);
          assert.equal(value.x + value.w / 2, 240, 'the value stays centered');
          const label = widgets.find((entry) => entry.key === `${key}-label`);
          if (label) {
            assert.ok(label.x >= minus.x + minus.w + 4 && label.x + label.w <= plus.x - 4, `${key} label stays between the buttons`);
          }
        }
      }
    }
  });

  test(`${product} a long weight value shrinks to fit its own box and a short one keeps the normal size`, () => {
    const valueWidget = (options) => renderSetScreen(product, { resting: false, warmup: false, imageStatus: 'unavailable', ...options })
      .widgets.find((entry) => entry.key === 'weight-value');
    for (const rpe of [null, 8]) {
      const plain = valueWidget({ rpe, account: { showPlateBreakdown: false } });
      assert.equal(plain.text, '60 KG');
      assert.equal(plain.text_size, watchLayout.TYPOGRAPHY.value, 'a normal value keeps the font size');
      const long = valueWidget({ rpe, weight: 1002.5, account: { showPlateBreakdown: false } });
      assert.equal(long.text, '1002.5 KG');
      assert.ok(long.text_size < watchLayout.TYPOGRAPHY.value, 'a long value shrinks');
      assert.ok(long.text.length * 0.6 * long.text_size <= long.w, 'and fits the box it owns');
    }
  });

  test(`${product} every tappable control keeps 6 px from the round edge and clear of the others`, () => {
    const center = 240;
    const margin = 6;
    const clock = watchLayout.EXTENSION_CLOCK_LAYOUT;
    const seen = new Set();
    for (const rpe of [null, 8]) {
      for (const hidden of hiddenCases) {
        for (const warmup of [false, true]) {
          for (const imageStatus of ['unavailable', 'ready']) {
            const label = `${product} rpe=${rpe} hidden=${JSON.stringify(hidden)} warmup=${warmup} image=${imageStatus}`;
            const screen = renderSetScreen(product, { resting: false, warmup, imageStatus, rpe, hidden });
            const controls = stepperRects(screen.widgets);
            assert.ok(controls.length >= 2, `${label}: controls drawn`);
            controls.forEach((control) => seen.add(control.text));
            for (const control of controls) {
              const cx = control.x + control.w / 2;
              const cy = control.y + control.h / 2;
              assert.ok(pillReach(control) <= center - margin, `${label}: ${control.text} within the display with margin (reach ${pillReach(control).toFixed(1)})`);
            }
            const layout = watchLayout.extensionActiveSetLayout({ isWarmup: warmup, targetRpe: rpe }, hidden);
            const action = { x: watchLayout.ACTIVE_SET_ACTION_LAYOUT.x, y: layout.actionY, w: watchLayout.ACTIVE_SET_ACTION_LAYOUT.width, h: layout.actionHeight };
            assert.ok(pillReach(action) <= center - margin, `${label}: action button within the display with margin`);
            const blockers = [...controls.map((control) => ({ name: control.text, rect: control })), { name: 'clock', rect: { x: clock.x, y: clock.y, w: clock.width, h: clock.height } }];
            if (screen.tile) blockers.push({ name: 'image tile', rect: screen.tile });
            for (let a = 0; a < blockers.length; a += 1) {
              for (let b = a + 1; b < blockers.length; b += 1) {
                assert.ok(!overlaps(blockers[a].rect, blockers[b].rect), `${label}: ${blockers[a].name} overlaps ${blockers[b].name}`);
              }
            }
          }
        }
      }
    }
  });
}
