import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { loadWatchPage } from './helpers/watch-page.js';
import { createFakeZosFs } from './helpers/fake-zos-fs.js';
import { buildApiWorkout, createFakeCloud, createPhoneLink, flush } from './helpers/phone-harness.js';
import { createWorkoutService } from '../app-side/workout-service.js';
import { createDummyProgramService } from '../app-side/dummy-program-service.js';
import { MEMORY_LEVELS, createMemoryGovernor } from '../shared/memory-governor.js';
import { extensionActiveSetLayout } from '../shared/watch-layout.js';
import { createRestAlertTracker } from '../shared/rest-alert.js';
import { WATCH_OPTIONS } from '../shared/watch-options.js';
import { MENU_LABEL } from '../shared/workout-extension-nav.js';

// Each option, on the whole watch page: the default leaves what the lifter sees and hears as it was,
// the other value has the effect the settings page promises.
const START = 1_700_000_000_000;
const KB = 1024;
const TOTAL = 3 * 1024 * KB;
const widgetSource = readFileSync(new URL('../data-widget/common/index.js', import.meta.url), 'utf8');
const settingsSource = readFileSync(new URL('../setting/index.js', import.meta.url), 'utf8');

function memoryApp(freeKb) {
  return {
    getPackageInfo: () => ({ appId: 12345 }),
    getPerformance: () => ({ memory: { app: [{ appid: 12345, used: 800 * KB, peak: 900 * KB }], system: { total: TOTAL, used: TOTAL - freeKb() * KB } } }),
  };
}

async function boot({ opts = {}, images = false, restSeconds = 60, freeKb = () => 500, fs = null, cloud = null, link = null, setExtra = {} } = {}) {
  const template = buildApiWorkout([[0, 2, setExtra], [0, 2, setExtra]], { restSeconds });
  template.entries.forEach((entry, index) => {
    entry.imageUrl = `https://www.liftosaur.com/externalimages/exercises/single/small/exercise-${index}.png`;
  });
  cloud ||= createFakeCloud(template);
  if (!link) {
    await cloud.client.startRunningWorkout({ startTime: START - 60_000 });
    const catalogService = { ...createDummyProgramService(), mode: 'CLOUD' };
    const workoutService = createWorkoutService({ client: cloud.client, catalogService, getLocalSettings: () => ({ exerciseImages: images, ...opts }) });
    link = createPhoneLink(cloud, { workoutService });
    link.setAuto(true);
  }
  const watch = await loadWatchPage('workout', { link, start: START, app: memoryApp(freeKb), fs });
  await settle(watch);
  return { ...watch, cloud, link };
}

async function settle(watch, ms = 0) {
  await flush();
  watch.clock.advance(ms);
  await flush();
}

const count = (watch, type) => watch.events.filter((event) => event.type === type).length;
const imageRequests = (watch) => count(watch, 'GET_EXERCISE_IMAGE');
const shows = (watch, text) => watch.screen.texts().some((shown) => shown.includes(text));
const arcs = (watch) => watch.screen.widgets.filter((w) => w.type === 'ARC').length;
const stepperButtons = (watch) => watch.screen.widgets.filter((w) => w.visible && w.props.text === '-').length;
const press = (watch, text) => watch.tapText(text);
const openMenu = (watch) => watch.tap((w) => w.props.text === '≡' || w.props.text === 'Sync!');
// The image client waits for the set sync reply and for the drawing to be quiet before it asks.
const quiet = (watch) => settle(watch, 6000);

function spyOnVibration(watch) {
  watch.context.__vibrations = [];
  vm.runInContext('vibrator = { setMode() {}, start() { __vibrations.push(Date.now()); }, stop() {}, getType() { return 0; } };', watch.context);
  return watch.context.__vibrations;
}

// --- memoryMode -----------------------------------------------------------------------------------

test('memoryMode: the governor follows the memory by default, light acts as Red and full as Green for good', () => {
  const reading = (freeKb) => ({ systemTotal: TOTAL, systemUsed: TOTAL - freeKb * KB });
  let freeKb = 500;
  const changes = [];
  const governor = createMemoryGovernor({ readMemory: () => reading(freeKb), onLevelChange: (next, previous) => changes.push([previous, next]) });
  governor.sample({ force: true });
  assert.equal(governor.level(), MEMORY_LEVELS.GREEN, 'auto starts as before');
  assert.equal(governor.allowsImageDecode(), true);

  governor.setMode('light');
  assert.equal(governor.level(), MEMORY_LEVELS.RED);
  assert.equal(governor.allowsImageDecode(), false);
  assert.equal(governor.allowsImagePreload(), false);
  assert.equal(governor.allowsDecorativeHalos(), false);
  assert.equal(governor.pollIntervalMultiplier(), 2);
  assert.equal(governor.allowsPolling(), true);

  freeKb = 100;
  governor.sample({ force: true });
  assert.equal(governor.level(), MEMORY_LEVELS.CRITICAL, 'light never protects less than auto: a measured Critical wins');
  assert.equal(governor.allowsPolling(), false);

  governor.setMode('full');
  assert.equal(governor.level(), MEMORY_LEVELS.GREEN);
  assert.equal(governor.allowsDecorativeHalos(), true);
  assert.equal(governor.pollIntervalMultiplier(), 1);
  assert.equal(governor.showsLowMemoryChip(), false);

  governor.setMode('auto');
  assert.equal(governor.level(), MEMORY_LEVELS.CRITICAL, 'auto resumes from what the watch really measured');
  governor.setMode('bogus');
  assert.equal(governor.level(), MEMORY_LEVELS.CRITICAL);
  assert.deepEqual(changes.map(([, next]) => next), [MEMORY_LEVELS.RED, MEMORY_LEVELS.CRITICAL, MEMORY_LEVELS.GREEN, MEMORY_LEVELS.CRITICAL]);
});

test('memoryMode on the watch: light sends no image request and draws no halos, full keeps both under low memory', async () => {
  const run = async (opts, freeKb = 500) => {
    const watch = await boot({ opts, images: true, freeKb: () => freeKb });
    watch.clock.advance(1000);
    await settle(watch);
    press(watch, 'Done');
    await quiet(watch);
    return { requests: imageRequests(watch), arcs: arcs(watch) };
  };
  const auto = await run({});
  assert.ok(auto.requests >= 1, 'default: Prepare asks for its image');
  assert.equal(auto.arcs, 5, 'default: the halo layers');
  const light = await run({ memoryMode: 'light' });
  assert.equal(light.requests, 0);
  assert.equal(light.arcs, 1);
  const lowAuto = await run({}, 200);
  assert.equal(lowAuto.requests, 0, 'auto under Red is as before');
  const lowFull = await run({ memoryMode: 'full' }, 200);
  assert.ok(lowFull.requests >= 1);
  assert.equal(lowFull.arcs, 5);
});

// --- exercise image places and preload ------------------------------------------------------------

test('imagesInList: the overview asks for pictures by default and not when the list has none', async () => {
  const run = async (opts) => {
    const watch = await boot({ opts: { imagePreload: 'false', ...opts }, images: true });
    const before = imageRequests(watch);
    openMenu(watch);
    await quiet(watch);
    return imageRequests(watch) - before;
  };
  assert.ok(await run({}) >= 1);
  assert.equal(await run({ imagesInList: 'false' }), 0);
});

test('imagesInInfo: the Info page asks for its picture by default and not when switched off', async () => {
  const run = async (opts) => {
    const watch = await boot({ opts: { imagePreload: 'false', ...opts }, images: true });
    const before = imageRequests(watch);
    press(watch, 'Info');
    await quiet(watch);
    return imageRequests(watch) - before;
  };
  assert.ok(await run({}) >= 1);
  assert.equal(await run({ imagesInInfo: 'false' }), 0);
});

test('imagesInPrepare: the Prepare view asks for its picture by default and not when switched off', async () => {
  const run = async (opts) => {
    const watch = await boot({ opts: { imagePreload: 'false', ...opts }, images: true });
    const before = imageRequests(watch);
    press(watch, 'Done');
    await quiet(watch);
    return imageRequests(watch) - before;
  };
  assert.ok(await run({}) >= 1);
  assert.equal(await run({ imagesInPrepare: 'false' }), 0);
});

test('imagePreload: the day pictures are fetched ahead by default and not when switched off', async () => {
  const run = async (opts) => {
    const watch = await boot({ opts: { imagesInPrepare: 'false', imagesInInfo: 'false', imagesInList: 'false', ...opts }, images: true });
    press(watch, 'Done');
    await quiet(watch);
    return imageRequests(watch);
  };
  assert.ok(await run({}) >= 1);
  assert.equal(await run({ imagePreload: 'false' }), 0);
});

test('imagePreload: the Home screen preloads the next workout by default and not when switched off', () => {
  const homePreloads = (imagePreload) => {
    const preloads = [];
    const state = {
      isEditLastSetOpen: false, isSyncDetailsOpen: false, isWorkoutTimerControlsOpen: false,
      discardConfirmationRequested: false, phoneRequiredReason: null, isNotesModalOpen: false,
      screen: 'HOME', isBusy: false, watchOptions: { imagePreload },
      EXTENSION_SCREENS: { HOME: 'HOME', CONNECTION: 'CONNECTION', SETUP: 'SETUP', EMPTY: 'EMPTY', LOADING: 'LOADING' },
      defaultWorkoutPlan: { exercises: [{ imageUrl: 'https://example.com/a.png' }] },
      exerciseImages: { preload: (urls) => preloads.push(urls) },
      memoryGovernor: { allowsImagePreload: () => true },
      renderHomeScreen: () => 'home', renderLoadingScreen: () => 'loading',
    };
    const start = widgetSource.indexOf('function renderScreen(');
    const body = widgetSource.slice(start, widgetSource.indexOf('\n}', start) + 2);
    const scope = new Proxy(state, { has: (target, key) => key in target });
    new Function('scope', `with (scope) { ${body}; return renderScreen; }`)(scope)();
    return preloads.length;
  };
  assert.equal(homePreloads('true'), 1);
  assert.equal(homePreloads('false'), 0);
});

// --- rest ------------------------------------------------------------------------------------------

test('restHalo: the rest view has its glow layers by default and only the ring when switched off', async () => {
  const run = async (opts) => {
    const watch = await boot({ opts });
    press(watch, 'Done');
    await settle(watch);
    return arcs(watch);
  };
  assert.equal(await run({}), 5);
  assert.equal(await run({ restHalo: 'false' }), 1);
});

test('smoothCountdown: the rest ticks four times a second by default, once a second when off, and the end still sounds on time', async () => {
  const run = async (opts) => {
    const watch = await boot({ opts, restSeconds: 4 });
    const vibrations = spyOnVibration(watch);
    watch.clock.advance(333);
    press(watch, 'Done');
    await settle(watch);
    const interval = vm.runInContext('clockInterval', watch.context);
    const endsAt = watch.clock.now() + vm.runInContext('workoutController.view().rest.remaining', watch.context) * 1000;
    for (let i = 0; i < 700 && vibrations.length === 0; i++) watch.clock.advance(10);
    return { interval, lateBy: vibrations[0] - endsAt };
  };
  const smooth = await run({});
  assert.equal(smooth.interval, 250);
  assert.ok(smooth.lateBy >= 0 && smooth.lateBy <= 250, `smooth lateBy ${smooth.lateBy}`);
  const slow = await run({ smoothCountdown: 'false' });
  assert.equal(slow.interval, 1000);
  assert.ok(slow.lateBy >= 0 && slow.lateBy <= 50, `slow lateBy ${slow.lateBy}`);
});

test('restVibration: the rest end vibrates by default and stays silent when switched off', async () => {
  const run = async (opts) => {
    const watch = await boot({ opts: { restWarning: 'off', ...opts }, restSeconds: 3 });
    const vibrations = spyOnVibration(watch);
    press(watch, 'Done');
    await settle(watch);
    watch.clock.advance(5000);
    await settle(watch);
    return vibrations.length;
  };
  assert.equal(await run({}), 1);
  assert.equal(await run({ restVibration: 'false' }), 0);
});

test('restWarning: 8 seconds before the end by default, 5 or 10 when chosen, never when off', async () => {
  const run = async (opts) => {
    const watch = await boot({ opts: { restVibration: 'false', ...opts }, restSeconds: 20 });
    const vibrations = spyOnVibration(watch);
    press(watch, 'Done');
    await settle(watch);
    const startedAt = watch.clock.now();
    watch.clock.advance(21_000);
    await settle(watch);
    return vibrations.map((at) => Math.round((startedAt + 20_000 - at) / 1000));
  };
  assert.deepEqual(await run({}), [8]);
  assert.deepEqual(await run({ restWarning: '5' }), [5]);
  assert.deepEqual(await run({ restWarning: '10' }), [10]);
  assert.deepEqual(await run({ restWarning: 'off' }), []);
});

test('restWarning: the tracker only warns when the rest is longer than the warning', () => {
  const tracker = createRestAlertTracker({ warningSeconds: 0 });
  assert.equal(tracker.checkTick({ rest: { endsAt: 5000, duration: 60 }, now: 1000 }).shouldAlert, false);
});

// --- set screen ------------------------------------------------------------------------------------

test('showWeightStepper and showRepsStepper: a hidden stepper leaves no gap and the other keeps working', async () => {
  const defaults = await boot({});
  assert.equal(stepperButtons(defaults), 2);

  const cases = [
    [await boot({ opts: { showWeightStepper: 'false' } }), 'REPS', '60'],
    [await boot({ opts: { showRepsStepper: 'false' } }), 'KG', '5'],
  ];
  for (const [watch, kept, hidden] of cases) {
    assert.equal(stepperButtons(watch), 1);
    assert.equal(shows(watch, kept), true, 'the other stepper is still there');
    assert.equal(watch.screen.texts().includes(hidden), false, 'the hidden stepper is gone');
    const buttons = watch.screen.widgets.filter((w) => w.visible && (w.props.text === '-' || w.props.text === '+'));
    const done = watch.screen.widgets.find((w) => w.visible && w.props.text === 'Done');
    assert.ok(buttons.every((button) => button.props.y + button.props.h <= done.props.y), 'no stepper under the action');
    assert.equal(buttons[0].props.y, buttons[1].props.y, 'minus and plus share one row');
    watch.tapText('+');
    watch.tapText('Done');
    await settle(watch);
    assert.ok(shows(watch, 'Start set'), 'the set completes without the hidden stepper');
  }
});

test('steppers: geometry for every combination, and a required input keeps its stepper', () => {
  const plain = { targetRpe: 8, logRpe: false, isAmrap: false, askWeight: false };
  const same = extensionActiveSetLayout(plain);
  assert.deepEqual(same.rows.map((row) => row.key), ['weight', 'reps', 'rpe']);
  assert.deepEqual(extensionActiveSetLayout(plain, {}), same, 'nothing hidden leaves the layout untouched');
  const noRpe = extensionActiveSetLayout(plain, { rpe: true });
  assert.deepEqual(noRpe.rows.map((row) => row.key), ['weight', 'reps']);
  assert.deepEqual(noRpe.rows, extensionActiveSetLayout({ targetRpe: null }).rows, 'the two-row screen it already had');
  const onlyReps = extensionActiveSetLayout(plain, { weight: true, rpe: true });
  assert.deepEqual(onlyReps.rows.map((row) => row.key), ['reps']);
  const none = extensionActiveSetLayout(plain, { weight: true, reps: true, rpe: true });
  assert.deepEqual(none.rows, []);
  for (const layout of [noRpe, onlyReps, none, same]) {
    layout.rows.forEach((row) => assert.ok(row.y + layout.rowHeight <= layout.actionY, 'rows end above the action'));
  }

  const hideAll = { weight: true, reps: true, rpe: true };
  assert.deepEqual(extensionActiveSetLayout({ isAmrap: true, targetRpe: null }, hideAll).rows.map((row) => row.key), ['reps'], 'AMRAP reps stay');
  assert.deepEqual(extensionActiveSetLayout({ askWeight: true, targetRpe: null }, hideAll).rows.map((row) => row.key), ['weight'], 'asked weight stays');
  assert.deepEqual(extensionActiveSetLayout({ logRpe: true }, hideAll).rows.map((row) => row.key), ['rpe'], 'a logged RPE stays');
});

test('showRpeStepper: a set with a target RPE shows its stepper by default and not when hidden', async () => {
  assert.equal(stepperButtons(await boot({ setExtra: { rpe: 8 } })), 3);
  const hidden = await boot({ setExtra: { rpe: 8 }, opts: { showRpeStepper: 'false' } });
  assert.equal(stepperButtons(hidden), 2);
  assert.equal(shows(hidden, 'RPE'), false);
  hidden.tapText('Done');
  await settle(hidden);
  assert.ok(shows(hidden, 'Start set'));
  const logged = await boot({ setExtra: { rpe: 8, logRpe: true }, opts: { showRpeStepper: 'false' } });
  assert.equal(stepperButtons(logged), 3, 'a set that logs its RPE keeps the stepper');
});

test('showInfoButton: the Info button is there by default and gone when switched off', async () => {
  assert.equal(shows(await boot({}), 'Info'), true);
  assert.equal(shows(await boot({ opts: { showInfoButton: 'false' } }), 'Info'), false);
});

test('showClock: the footer shows the time by default and only the sync status when switched off', async () => {
  const withClock = await boot({});
  const footer = (watch) => watch.screen.widgets.map((w) => w.props.text).filter((text) => typeof text === 'string' && /\d\d:\d\d|Synced|On watch|pending|sync/i.test(text));
  assert.ok(footer(withClock).some((text) => text.includes('10:30')), JSON.stringify(footer(withClock)));
  const without = await boot({ opts: { showClock: 'false' } });
  assert.equal(footer(without).some((text) => text.includes('10:30')), false);
  assert.ok(without.screen.widgets.some((w) => typeof w.props.text === 'string' && /Synced|On watch|Saved|sync/i.test(w.props.text)), 'the recording status stays');
});

// --- sync and start ------------------------------------------------------------------------------

test('syncMode: normal polls the phone every two minutes, rare every ten, only when I tap never by itself', async () => {
  const polls = async (opts, seconds) => {
    const watch = await boot({ opts });
    const before = count(watch, 'GET_WORKOUT_CURRENT');
    for (let elapsed = 0; elapsed < seconds; elapsed += 10) await settle(watch, 10_000);
    return { watch, polls: count(watch, 'GET_WORKOUT_CURRENT') - before };
  };
  assert.ok((await polls({}, 130)).polls >= 1, 'normal');
  assert.equal((await polls({ syncMode: 'rare' }, 130)).polls, 0, 'rare waits longer than two minutes');
  assert.equal((await polls({ syncMode: 'rare' }, 590)).polls, 0, 'rare waits for ten minutes');
  assert.ok((await polls({ syncMode: 'rare' }, 620)).polls >= 1, 'rare still polls');
  const manual = await polls({ syncMode: 'manual' }, 900);
  assert.equal(manual.polls, 0, 'manual never polls by itself');
  openMenu(manual.watch);
  await settle(manual.watch);
  const before = count(manual.watch, 'GET_WORKOUT_CURRENT');
  press(manual.watch, 'Sync');
  await settle(manual.watch);
  assert.equal(count(manual.watch, 'GET_WORKOUT_CURRENT') - before, 1, 'the Sync button still asks');
});

test('syncMode manual keeps the pending set writes going', async () => {
  const watch = await boot({ opts: { syncMode: 'manual' } });
  const before = count(watch, 'SYNC_WORKOUT_SETS');
  press(watch, 'Done');
  await settle(watch, 1500);
  assert.equal(count(watch, 'SYNC_WORKOUT_SETS') - before, 1);
});

test('startOnNextWorkout: without a current program the launch lists programs, or opens the next workout when asked', async () => {
  const run = async (startOnNextWorkout) => {
    const sent = [];
    const state = {
      screen: 'LOADING', programs: null, accountSettings: null, defaultWorkoutPlan: null, defaultWorkoutFetchedAt: null,
      isBusy: false, statusMessage: '', errorMessage: '', selectedProgram: null, outline: null, listPage: 0,
      isTearingDown: false, console: { log() {} }, Date,
      watchOptions: { startOnNextWorkout },
      EXTENSION_SCREENS: { CONNECTION: 'CONNECTION', EMPTY: 'EMPTY', SETUP: 'SETUP', SESSION: 'SESSION', PROGRAMS: 'PROGRAMS', HOME: 'HOME', LOADING: 'LOADING', WEEKS: 'WEEKS', DAYS: 'DAYS' },
      MESSAGE_TYPES: { GET_SETTINGS: 'GET_SETTINGS', GET_WORKOUT_CURRENT: 'GET_WORKOUT_CURRENT', GET_WORKOUT_NEXT: 'GET_WORKOUT_NEXT', LIST_PROGRAMS: 'LIST_PROGRAMS', GET_PROGRAM_OUTLINE: 'GET_PROGRAM_OUTLINE' },
      PHONE_CONNECTING_MESSAGE: 'Connecting',
      programForSavedPlan: () => null,
      suggestedProgramIndex: (programs) => programs.findIndex((program) => program.isCurrent),
      renderUI() {}, resetConnectionRetry() {}, logRecoverableError() {}, scheduleConnectionRetry() {},
      isTemporaryPhoneError: () => false,
      workoutController: { markAuthoritativeResponse() {} },
      memoryProbe: { probe() {} },
      planAdapter: { read: (reply) => reply.workout || null, dayPlan: (workout) => ({ ...workout, unit: 'kg' }), signature: () => null },
      loadDisplaySettings: () => Promise.resolve({}),
      send(type, payload) {
        sent.push(type);
        const replies = {
          GET_WORKOUT_CURRENT: { payload: { workout: null } },
          GET_WORKOUT_NEXT: { payload: { workout: { programId: 'p2', week: 1, dayInWeek: 2, exercises: [{}] } } },
          LIST_PROGRAMS: { payload: { programs: [{ id: 'p1' }, { id: 'p2' }] } },
          GET_PROGRAM_OUTLINE: { payload: { programId: payload?.programId, weeks: [{ number: 1, days: [{ number: 2 }] }] } },
        };
        return Promise.resolve(replies[type]);
      },
    };
    const names = ['startInitialNetworkLoad', 'planFromReply', 'loadOutline', 'beginRequest', 'failRequest', 'handleInitialLoadFailure', 'clearBrowseState'];
    const extract = (name) => {
      const start = widgetSource.indexOf(`function ${name}(`);
      return widgetSource.slice(start, widgetSource.indexOf('\n}', start) + 2);
    };
    const scope = new Proxy(state, { has: (target, key) => key in target });
    const launch = new Function('scope', `with (scope) { ${names.map(extract).join('\n')}; return startInitialNetworkLoad; }`)(scope);
    launch();
    await flush();
    await flush();
    return { screen: state.screen, program: state.selectedProgram?.id, sent };
  };
  const browsing = await run('false');
  assert.equal(browsing.screen, 'PROGRAMS');
  assert.equal(browsing.program, undefined);
  const next = await run('true');
  assert.equal(next.screen, 'HOME');
  assert.equal(next.program, 'p2');
});

// --- the options reach a restored session ---------------------------------------------------------

test('a restored session takes the options from the settings reply that follows the restore', async () => {
  const fs = createFakeZosFs();
  const first = await boot({ fs });
  press(first, 'Done');
  await settle(first, 1500);
  assert.equal(shows(first, 'Info'), true);
  first.page.onPause();

  const cloud = first.cloud;
  const catalogService = { ...createDummyProgramService(), mode: 'CLOUD' };
  const workoutService = createWorkoutService({ client: cloud.client, catalogService, getLocalSettings: () => ({ exerciseImages: false, showInfoButton: 'false', restHalo: 'false' }) });
  const link = createPhoneLink(cloud, { workoutService });
  link.setAuto(true);
  const restored = await boot({ fs, cloud, link });
  await settle(restored, 1500);
  assert.equal(shows(restored, 'Start set'), true, 'the rest was restored');
  assert.equal(shows(restored, 'Info'), false);
  assert.equal(arcs(restored), 1);
});

// --- the settings page lists exactly the wired options ----------------------------------------------

test('every option is wired on the watch and listed on the settings page', () => {
  const listed = settingsSource.match(/const WIRED_OPTIONS = \[([^\]]*)\]/)[1].split(',').map((name) => name.trim().replace(/['"]/g, '')).filter(Boolean);
  assert.deepEqual([...listed].sort(), WATCH_OPTIONS.map(({ key }) => key).sort());
  for (const { key } of WATCH_OPTIONS) {
    assert.ok(widgetSource.includes(`watchOptions.${key}`) || widgetSource.includes(`options.${key}`) || ['memoryMode', 'restWarning', 'syncMode'].includes(key), `${key} is read by the watch`);
  }
});

test('the Prepare view during rest keeps the menu, which opens the overview to pick another exercise', async () => {
  const watch = await boot();
  press(watch, 'Done');
  await settle(watch);
  const texts = () => watch.screen.texts().join(' | ');
  const menu = watch.screen.widgets.find((w) => w.visible && (w.props.text === MENU_LABEL || w.props.text === 'Sync!'));
  assert.equal(menu?.type, 'BUTTON', `menu button on the Prepare view, got: ${texts()}`);
  openMenu(watch);
  await settle(watch);
  assert.ok(shows(watch, 'Exercise 2') && shows(watch, 'Finish'), `expected the overview, got: ${texts()}`);
});
