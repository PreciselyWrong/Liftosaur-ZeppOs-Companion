import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'esbuild';

import { plateLabelFromGrid } from '../shared/plate-grid.js';
import { workoutToDayPlan } from '../shared/workout-api-plan.js';
import { encodeCompactPlan, decodeCompactPlan } from '../shared/compact-plan.js';
import { createWorkoutService, projectWorkout } from '../app-side/workout-service.js';
import { createSideRouter } from '../app-side/router.js';
import { MESSAGE_TYPES, createMessage } from '../shared/protocol.js';
import { isExpectedReply, isValidReply } from '../shared/protocol-schema.js';
import { MINIFY_OPTIONS } from '../tools/prepare-dev-project.js';
import { createFakeCloud } from './helpers/phone-harness.js';

const root = path.resolve(import.meta.dirname, '..');

const EQUIPMENT = [
  {
    id: 'barbell',
    isDeleted: false,
    bar: { kg: '20kg', lb: '45lb' },
    multiplier: 2,
    isFixed: false,
    plates: [
      { weight: '20kg', num: 4 },
      { weight: '10kg', num: 2 },
      { weight: '5kg', num: 2 },
      { weight: '2.5kg', num: 2 },
      { weight: '1.25kg', num: 2 },
    ],
    fixed: [],
  },
  {
    id: 'dumbbell',
    isDeleted: false,
    bar: { kg: '0kg', lb: '0lb' },
    multiplier: 1,
    isFixed: true,
    plates: [],
    fixed: ['8kg', '10kg', '12.5kg', '15kg', '17.5kg', '20kg'],
  },
];

function makeRealisticDayWorkout(startTime = 1_738_274_512_000) {
  const longDesc = 'Garder la poitrine haute, gainer fort avant la descente, contrôler la phase excentrique pendant deux secondes et pousser de façon explosive.';
  const makeBarbellSet = (id, index, isWarmup, weight, perSide, extra = {}) => ({
    setId: id,
    index,
    isWarmup,
    reps: isWarmup ? 5 : 8,
    minReps: isWarmup ? null : 6,
    isAmrap: false,
    weight: `${weight}kg`,
    originalWeight: `${weight}kg`,
    originalReps: isWarmup ? 5 : 8,
    percentage: isWarmup ? 0.5 : 0.8,
    plates: perSide.map(([w, num]) => ({ weight: `${w}kg`, num })),
    loading: {
      total: `${weight}kg`,
      unit: 'kg',
      exact: true,
      instruction: {
        type: 'plates',
        sides: 2,
        horns: [{ plates: perSide.map(([w, num]) => ({ weight: w, num })) }],
      },
    },
    rpe: isWarmup ? null : 8,
    logRpe: !isWarmup,
    askWeight: false,
    isUnilateral: false,
    timer: isWarmup ? 60 : 120,
    setTimer: null,
    completed: null,
    isCompleted: false,
    ...extra,
  });

  const makeDumbbellSet = (id, index, weight, extra = {}) => ({
    setId: id,
    index,
    isWarmup: false,
    reps: 12,
    minReps: 10,
    isAmrap: false,
    weight: `${weight}kg`,
    originalWeight: `${weight}kg`,
    plates: [],
    loading: {
      total: `${weight}kg`,
      unit: 'kg',
      exact: true,
      instruction: { type: 'fixed', value: weight, addOn: [] },
    },
    rpe: null,
    logRpe: false,
    askWeight: false,
    isUnilateral: false,
    timer: 90,
    setTimer: null,
    completed: null,
    isCompleted: false,
    ...extra,
  });

  return {
    id: 'raw-workout-realistic',
    programId: 'prog-ul-2026',
    programName: 'Haut / Bas Hypertrophie',
    programVersion: 42,
    dayName: 'Haut Force & Épaules',
    dayData: { week: 3, dayInWeek: 2, day: 2 },
    startTime,
    createdAt: startTime,
    updatedAt: startTime,
    state: 'running',
    gymEquipment: [
      { unit: 'kg', bar: 20, sides: 2, plates: [[20, 4], [10, 2], [5, 2], [2.5, 2], [1.25, 2]] },
      { unit: 'kg', fixed: [8, 10, 12.5, 15, 17.5, 20] },
    ],
    entries: [
      {
        entryId: 'bench_barbell',
        exerciseId: 'bench_barbell',
        name: 'Développé couché',
        equipment: 'barbell',
        gymEquipment: 0,
        superset: null,
        notes: 'Pause 1s en bas, omoplates serrées.',
        exerciseNotes: 'Pieds ancrés au sol, légère cambrure naturelle, trajectoire en J.',
        historyNotes: 'Past sessions\n- 2026-10-01: Facile à 80kg, monter à 82.5kg\n- 2026-09-24: Épaule gauche tendue sur la dernière série',
        description: longDesc,
        imageUrl: '/externalimages/exercises/single/small/bench_barbell_single_small.png',
        hasUpdateScript: true,
        promptedVars: ['rpe'],
        warmupSets: [
          makeBarbellSet('bench-w0', 0, true, 20, []),
          makeBarbellSet('bench-w1', 1, true, 50, [[10, 1], [5, 1]]),
          makeBarbellSet('bench-w2', 2, true, 70, [[20, 1], [5, 1]]),
        ],
        sets: [
          makeBarbellSet('bench-s0', 0, false, 80, [[20, 1], [10, 1]]),
          makeBarbellSet('bench-s1', 1, false, 80, [[20, 1], [10, 1]]),
          makeBarbellSet('bench-s2', 2, false, 80, [[20, 1], [10, 1]]),
          makeBarbellSet('bench-s3', 3, false, 80, [[20, 1], [10, 1]], { isAmrap: true }),
        ],
      },
      {
        entryId: 'row_barbell',
        exerciseId: 'row_barbell',
        name: 'Rowing barre',
        equipment: 'barbell',
        gymEquipment: 0,
        superset: 'A',
        notes: 'Tirer vers le nombril.',
        exerciseNotes: 'Buste à 45 degrés, ne pas tricher avec le bas du dos.',
        historyNotes: 'Past sessions\n- 2026-10-01: Bonne congestion dorsale',
        description: longDesc,
        imageUrl: '/externalimages/exercises/single/small/row_barbell_single_small.png',
        hasUpdateScript: false,
        promptedVars: [],
        warmupSets: [
          makeBarbellSet('row-w0', 0, true, 40, [[10, 1]]),
        ],
        sets: [
          makeBarbellSet('row-s0', 0, false, 70, [[20, 1], [5, 1]]),
          makeBarbellSet('row-s1', 1, false, 70, [[20, 1], [5, 1]]),
          makeBarbellSet('row-s2', 2, false, 70, [[20, 1], [5, 1]]),
          makeBarbellSet('row-s3', 3, false, 70, [[20, 1], [5, 1]]),
        ],
      },
      {
        entryId: 'incline_dumbbell',
        exerciseId: 'incline_dumbbell',
        name: 'Développé incliné haltères',
        equipment: 'dumbbell',
        gymEquipment: 1,
        superset: 'A',
        notes: 'Banc à 30°.',
        exerciseNotes: 'Coudes à 45 degrés, étirement complet en bas.',
        historyNotes: '',
        description: longDesc,
        imageUrl: '/externalimages/exercises/single/small/incline_dumbbell_single_small.png',
        hasUpdateScript: false,
        warmupSets: [],
        sets: [
          makeDumbbellSet('inc-s0', 0, 20),
          makeDumbbellSet('inc-s1', 1, 20),
          makeDumbbellSet('inc-s2', 2, 20),
        ],
      },
      {
        entryId: 'lat_raise_dumbbell',
        exerciseId: 'lat_raise_dumbbell',
        name: 'Élévations latérales',
        equipment: 'dumbbell',
        gymEquipment: 1,
        superset: 'B',
        notes: 'Contrôler la descente.',
        exerciseNotes: 'Légère flexion des coudes, monter au niveau des épaules.',
        historyNotes: '',
        description: longDesc,
        imageUrl: null,
        warmupSets: [],
        sets: [
          makeDumbbellSet('lat-s0', 0, 10, { isUnilateral: true }),
          makeDumbbellSet('lat-s1', 1, 10, { isUnilateral: true }),
          makeDumbbellSet('lat-s2', 2, 10, { isUnilateral: true }),
          makeDumbbellSet('lat-s3', 3, 10, { isUnilateral: true, isAmrap: true }),
        ],
      },
      {
        entryId: 'curl_dumbbell',
        exerciseId: 'curl_dumbbell',
        name: 'Curl biceps alterné',
        equipment: 'dumbbell',
        gymEquipment: 1,
        superset: 'B',
        notes: 'Supination en haut.',
        exerciseNotes: 'Coudes fixes le long du corps.',
        historyNotes: '',
        description: longDesc,
        warmupSets: [],
        sets: [
          makeDumbbellSet('curl-s0', 0, 12.5, { isUnilateral: true, askWeight: true }),
          makeDumbbellSet('curl-s1', 1, 12.5, { isUnilateral: true }),
          makeDumbbellSet('curl-s2', 2, 12.5, { isUnilateral: true }),
        ],
      },
      {
        entryId: 'cable_fly',
        exerciseId: 'cable_fly',
        name: 'Écarté poulie',
        equipment: 'cable',
        superset: null,
        notes: 'Tension continue.',
        exerciseNotes: 'Poulies réglées à hauteur des épaules.',
        historyNotes: '',
        description: longDesc,
        warmupSets: [],
        sets: [
          {
            setId: 'fly-s0', index: 0, isWarmup: false, reps: 15, minReps: 12,
            weight: '15kg', plates: [{ weight: '10kg', num: 1 }],
            loading: { total: '15kg', unit: 'kg', exact: true, instruction: { type: 'plates', sides: 1, horns: [{ plates: [{ weight: 10, num: 1 }] }] } },
            rpe: 9, logRpe: true, askWeight: false, isUnilateral: false, timer: 60, setTimer: null, completed: null,
          },
          {
            setId: 'fly-s1', index: 1, isWarmup: false, reps: 15, minReps: 12,
            weight: '15kg', plates: [{ weight: '10kg', num: 1 }],
            loading: { total: '15kg', unit: 'kg', exact: true, instruction: { type: 'plates', sides: 1, horns: [{ plates: [{ weight: 10, num: 1 }] }] } },
            rpe: 9, logRpe: true, askWeight: false, isUnilateral: false, timer: 60, setTimer: null, completed: null,
          },
          {
            setId: 'fly-s2', index: 2, isWarmup: false, reps: 15, minReps: 12,
            weight: '15kg', plates: [{ weight: '10kg', num: 1 }],
            loading: { total: '15kg', unit: 'kg', exact: true, instruction: { type: 'plates', sides: 1, horns: [{ plates: [{ weight: 10, num: 1 }] }] } },
            rpe: 9, logRpe: true, askWeight: false, isUnilateral: false, timer: 60, setTimer: null, completed: null,
          },
        ],
      },
      {
        entryId: 'plank_bodyweight',
        exerciseId: 'plank_bodyweight',
        name: 'Gainage planche (体幹)',
        equipment: 'bodyweight',
        superset: null,
        notes: 'Rétroversion du bassin.',
        exerciseNotes: 'Respirer calmement sans creuser les lombaires.',
        historyNotes: '',
        description: 'Planche frontale sur avant-bras.',
        warmupSets: [],
        sets: [
          { setId: 'plank-s0', index: 0, isWarmup: false, reps: 1, minReps: null, weight: '0kg', plates: [], rpe: null, logRpe: false, askWeight: false, isUnilateral: false, timer: 60, setTimer: 45, completed: null },
          { setId: 'plank-s1', index: 1, isWarmup: false, reps: 1, minReps: null, weight: '0kg', plates: [], rpe: null, logRpe: false, askWeight: false, isUnilateral: false, timer: 60, setTimer: 45, completed: null },
          { setId: 'plank-s2', index: 2, isWarmup: false, reps: 1, minReps: null, weight: '0kg', plates: [], rpe: null, logRpe: false, askWeight: false, isUnilateral: true, timer: 60, setTimer: 30, completed: null },
        ],
      },
    ],
  };
}

describe('Compact plan codec round-trip', () => {
  const apiPlanFixtures = [
    {
      name: 'full workout with warmups, work sets, supersets, promptedVars, plates',
      raw: {
        programId: 'prog-123',
        programName: 'Upper Lower Hypertrophy',
        dayName: 'Upper Power',
        dayData: { day: 1, week: 2, dayInWeek: 1 },
        startTime: 1738274512000,
        entries: [{
          entryId: 'bench_press_barbell',
          exerciseId: 'bench_press',
          name: 'Bench Press',
          equipment: 'barbell',
          superset: 'A',
          notes: 'Pause 1s on chest',
          description: 'Barbell bench press on flat bench',
          hasUpdateScript: true,
          promptedVars: ['rpe', 'fatigue'],
          warmupSets: [{
            setId: 'w1', index: 0, isWarmup: true, reps: 10, minReps: null, isAmrap: false,
            weight: '40kg', plates: [{ weight: '20kg', num: 1 }], rpe: null, logRpe: false,
            askWeight: false, isUnilateral: false, timer: 60, setTimer: null, completed: null,
          }],
          sets: [{
            setId: 's1', index: 1, isWarmup: false, reps: 8, minReps: 6, isAmrap: false,
            weight: '80kg', plates: [{ weight: '20kg', num: 2 }, { weight: '10kg', num: 1 }],
            rpe: 8, logRpe: true, askWeight: true, isUnilateral: false, timer: 120, setTimer: 45, completed: null,
          }],
        }],
      },
    },
    {
      name: 'rep ranges, zero reps, null reps, missing serverIndex',
      raw: {
        entries: [{
          entryId: 'ex1',
          name: 'Exercise 1',
          sets: [
            { setId: 's1', reps: 8, minReps: 6 },
            { setId: 's2', reps: 8, minReps: 8 },
            { setId: 's3', reps: 10, minReps: null },
            { setId: 's4', reps: 12, minReps: undefined },
            { setId: 's5', reps: 5, minReps: 0 },
            { setId: 's6', reps: null, minReps: null },
          ],
        }],
      },
    },
    {
      name: 'explicit units override (lb vs kg weights)',
      raw: {
        entries: [{ entryId: 'ex1', sets: [{ setId: 's1', weight: '100kg' }] }],
      },
      options: { units: 'lb' },
    },
    {
      name: 'inferred lb unit from warmup',
      raw: {
        entries: [{
          entryId: 'ex1',
          warmupSets: [{ setId: 'w1', weight: '45lb' }],
          sets: [{ setId: 's1', weight: '135lb' }],
        }],
      },
    },
    {
      name: 'no unit and numeric weight',
      raw: {
        entries: [{ entryId: 'ex1', sets: [{ setId: 's1', weight: 100 }, { setId: 's2', weight: null }] }],
      },
    },
    {
      name: 'zero weight string vs numeric zero weight',
      raw: {
        entries: [{
          entryId: 'bodyweight_pullup',
          name: 'Pull Up',
          sets: [
            { setId: 's1', reps: 0, weight: '0kg' },
            { setId: 's2', reps: 5, weight: 0 },
          ],
        }],
      },
    },
    {
      name: 'empty workout and missing sets arrays',
      raw: {},
    },
    {
      name: 'entry with missing warmupSets and sets',
      raw: { entries: [{ entryId: 'e1', name: 'Ex' }] },
    },
    {
      name: 'current workout with completed set and null timed fields',
      raw: {
        startTime: 1,
        entries: [{
          entryId: 'row', exerciseId: 'row', name: 'Row', equipment: 'cable',
          warmupSets: [
            {
              setId: 'w1', index: 0, isWarmup: true, reps: 10, minReps: null, isAmrap: false,
              weight: '10kg', plates: [], rpe: null, logRpe: false, askWeight: false, isUnilateral: false,
              timer: 45, setTimer: null,
              completed: { reps: 10, repsLeft: null, rpe: null, setTimer: null, setTimerLeft: null, weight: '10kg', userVars: { tempo: 3 } },
            },
            {
              setId: 'w2', index: 1, isWarmup: true, reps: 10, minReps: null, isAmrap: false,
              weight: '10kg', plates: [], rpe: null, logRpe: false, askWeight: false, isUnilateral: false,
              timer: 30, setTimer: null, completed: null,
            },
          ],
          sets: [
            { setId: 's1', index: 0, isWarmup: false, reps: 10, weight: '10kg', plates: [], restSeconds: 120, completed: null },
          ],
        }],
      },
      options: { isCurrent: true },
    },
    {
      name: 'realistic 7-exercise day with non-ASCII, supersets, warmups, timed, AMRAP, RPE, unilateral, fixed & inferred equipment',
      raw: makeRealisticDayWorkout(),
      options: { isCurrent: true },
    },
  ];

  for (const fixture of apiPlanFixtures) {
    test(`round-trips: ${fixture.name}`, () => {
      const expected = workoutToDayPlan(fixture.raw, fixture.options);
      const encoded = encodeCompactPlan(expected);
      assert.equal(encoded.v, 1);
      // Simulate BLE JSON transport.
      const wire = JSON.parse(JSON.stringify(encoded));
      const decoded = decodeCompactPlan(wire);
      assert.deepEqual(decoded, expected);
    });
  }

  test('precomputes plateLabel on the phone for prescribed weights', () => {
    const plan = workoutToDayPlan(makeRealisticDayWorkout(), { isCurrent: true });
    const wire = JSON.parse(JSON.stringify(encodeCompactPlan(plan)));
    const decoded = decodeCompactPlan(wire, { includePlateLabel: true });

    // Barbell empty bar warmup (20kg)
    assert.equal(decoded.exercises[0].warmupSets[0].plateLabel, 'EMPTY BAR · 20 KG');
    // Barbell loaded work set (80kg: 1x20 + 1x10 per side)
    assert.equal(decoded.exercises[0].sets[0].plateLabel, '1×20 + 1×10 KG');
    // Fixed dumbbell set (20kg)
    assert.equal(decoded.exercises[2].sets[0].plateLabel, 'USE 20 KG');
    // Bodyweight 0kg set has no plate label
    assert.equal(decoded.exercises[6].sets[0].plateLabel, null);
  });
});

describe('Compact plan size budgets', () => {
  test('realistic 7-exercise day without details is under 3 KB', (t) => {
    const raw = makeRealisticDayWorkout();
    const rawBytes = Buffer.byteLength(JSON.stringify({ workout: raw }), 'utf8');
    const slimFullBytes = Buffer.byteLength(JSON.stringify({ workout: projectWorkout(raw, 0) }), 'utf8');

    const plan = workoutToDayPlan(raw, { isCurrent: true });
    const withDetails = encodeCompactPlan(plan);
    const withDetailsBytes = Buffer.byteLength(JSON.stringify({ plan: withDetails }), 'utf8');

    const withoutDetails = encodeCompactPlan(plan, { includeDetails: false });
    const withoutDetailsBytes = Buffer.byteLength(JSON.stringify({ plan: withoutDetails }), 'utf8');

    t.diagnostic(
      `sizes (bytes): raw=${rawBytes}, slimFull=${slimFullBytes}, compactWithDetails=${withDetailsBytes}, compactWithoutDetails=${withoutDetailsBytes}`
    );

    assert.ok(withoutDetailsBytes < 3072, `compact without details (${withoutDetailsBytes} B) must be under 3072 B`);
    assert.ok(withDetailsBytes < slimFullBytes, `compact with details (${withDetailsBytes} B) should beat slim full (${slimFullBytes} B)`);
  });

  test('minified decodeCompactPlan alone is under 2.5 KB', async (t) => {
    const result = await build({
      ...MINIFY_OPTIONS,
      stdin: {
        contents: `export { decodeCompactPlan } from './shared/compact-plan.js';`,
        resolveDir: root,
        loader: 'js',
      },
      bundle: true,
      write: false,
      logLevel: 'silent',
    });
    const bytes = result.outputFiles[0].contents.length;
    t.diagnostic(`decodeCompactPlan minified: ${bytes} bytes`);
    assert.ok(bytes < 2560, `decodeCompactPlan minified (${bytes} B) must be under 2560 B`);
  });
});

describe('Compact plan protocol & router contracts', () => {
  function setupPhone(template = makeRealisticDayWorkout(null)) {
    const cloud = createFakeCloud(template, {
      account: {
        currentGymId: 'gym-1',
        equipment: EQUIPMENT,
        exerciseData: template.entries.map((e) => ({ key: e.exerciseId, notes: e.exerciseNotes || '' })),
      },
    });
    const service = createWorkoutService({ client: cloud.client, catalogService: null });
    const router = createSideRouter({ workoutService: service });
    const send = (type, payload) => router.handle(createMessage({ type, payload }));
    return { cloud, service, router, send };
  }

  test('requests without accept get exact legacy replies byte for byte', async () => {
    const template = makeRealisticDayWorkout(null);
    const a = setupPhone(structuredClone(template));
    const b = setupPhone(structuredClone(template));

    const nextA = await a.send(MESSAGE_TYPES.GET_WORKOUT_NEXT, {});
    const nextB = await b.send(MESSAGE_TYPES.GET_WORKOUT_NEXT, {});
    assert.equal(nextA.payload.plan, undefined);
    assert.ok(Array.isArray(nextA.payload.workout.entries));
    assert.equal(JSON.stringify(nextA.payload), JSON.stringify(nextB.payload));

    const startA = await a.send(MESSAGE_TYPES.START_WORKOUT, { startTime: 1_000_000 });
    const startB = await b.send(MESSAGE_TYPES.START_WORKOUT, { startTime: 1_000_000 });
    assert.equal(startA.payload.plan, undefined);
    assert.equal(JSON.stringify(startA.payload), JSON.stringify(startB.payload));

    const curA = await a.send(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { startTime: 1_000_000, signature: null });
    const curB = await b.send(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { startTime: 1_000_000, signature: null });
    assert.equal(curA.payload.plan, undefined);
    assert.equal(typeof curA.payload.signature, 'string');
    assert.equal(JSON.stringify(curA.payload), JSON.stringify(curB.payload));
  });

  test('accept: 1 returns tagged compact plan, unchanged poll returns { unchanged: true }, edits omit d', async () => {
    const { cloud, send } = setupPhone();

    // 1. GET_WORKOUT_NEXT with accept: 1 returns compact plan with details.
    const next = await send(MESSAGE_TYPES.GET_WORKOUT_NEXT, { accept: 1 });
    assert.equal(next.type, MESSAGE_TYPES.WORKOUT_NEXT_DATA);
    assert.equal(next.payload.workout, undefined);
    assert.equal(next.payload.plan.v, 1);
    assert.equal(typeof next.payload.plan.rev, 'string');
    assert.ok(Array.isArray(next.payload.plan.d));
    assert.equal(next.payload.plan.d.length, 7);

    // 2. START_WORKOUT with accept: 1 returns compact plan (same entries -> d omitted).
    const started = await send(MESSAGE_TYPES.START_WORKOUT, { accept: 1, startTime: 1_000_000 });
    assert.equal(started.type, MESSAGE_TYPES.START_WORKOUT_DATA);
    assert.equal(started.payload.workout, undefined);
    assert.equal(started.payload.plan.v, 1);
    assert.equal(started.payload.plan.t, 1_000_000);
    assert.equal(started.payload.plan.d, undefined);

    // 3. First GET_WORKOUT_CURRENT with rev from START_WORKOUT -> unchanged!
    const poll1 = await send(MESSAGE_TYPES.GET_WORKOUT_CURRENT, {
      accept: 1,
      startTime: 1_000_000,
      signature: started.payload.plan.rev,
    });
    assert.deepEqual(poll1.payload, { unchanged: true });

    // 4. Weight edit on the phone -> compact reply without d, new rev.
    const edited = cloud.current();
    edited.entries[0].sets[0].weight = '85kg';
    cloud.setCurrent(edited);

    const poll2 = await send(MESSAGE_TYPES.GET_WORKOUT_CURRENT, {
      accept: 1,
      startTime: 1_000_000,
      signature: started.payload.plan.rev,
    });
    assert.equal(poll2.payload.plan.v, 1);
    assert.equal(poll2.payload.plan.d, undefined);
    assert.notEqual(poll2.payload.plan.rev, started.payload.plan.rev);
    const decoded2 = decodeCompactPlan(poll2.payload.plan);
    assert.equal(decoded2.exercises[0].sets[0].targetWeight, 85);

    // 5. Subsequent poll with new rev -> unchanged again.
    const poll3 = await send(MESSAGE_TYPES.GET_WORKOUT_CURRENT, {
      accept: 1,
      startTime: 1_000_000,
      signature: poll2.payload.plan.rev,
    });
    assert.deepEqual(poll3.payload, { unchanged: true });
  });

  test('entry list change, exerciseId swap, or notes change returns complete details for every exercise', async () => {
    const { cloud, send } = setupPhone();

    await send(MESSAGE_TYPES.GET_WORKOUT_NEXT, { accept: 1 });
    const started = await send(MESSAGE_TYPES.START_WORKOUT, { accept: 1, startTime: 1_000_000 });
    let rev = started.payload.plan.rev;

    // 1. Exercise swap (same entryId, different exerciseId) -> full details returned.
    const swapped = cloud.current();
    swapped.entries[1].exerciseId = 'pendlay_row_barbell';
    swapped.entries[1].name = 'Pendlay Row';
    cloud.setCurrent(swapped);

    const afterSwap = await send(MESSAGE_TYPES.GET_WORKOUT_CURRENT, {
      accept: 1,
      startTime: 1_000_000,
      signature: rev,
    });
    assert.ok(Array.isArray(afterSwap.payload.plan.d), 'swap must return full details');
    assert.equal(afterSwap.payload.plan.d.length, 7);
    rev = afterSwap.payload.plan.rev;

    // 2. Entry list change (added exercise) -> full details returned for all 8 exercises.
    const added = cloud.current();
    const extra = structuredClone(added.entries[0]);
    extra.entryId = 'overhead_press_barbell';
    extra.exerciseId = 'overhead_press_barbell';
    extra.name = 'Overhead Press';
    added.entries.push(extra);
    cloud.setCurrent(added);

    const afterAdd = await send(MESSAGE_TYPES.GET_WORKOUT_CURRENT, {
      accept: 1,
      startTime: 1_000_000,
      signature: rev,
    });
    assert.ok(Array.isArray(afterAdd.payload.plan.d), 'entry list change must return full details');
    assert.equal(afterAdd.payload.plan.d.length, 8);
    rev = afterAdd.payload.plan.rev;

    // 3. Session notes changed -> full details returned.
    const noteEdit = cloud.current();
    noteEdit.entries[0].notes = 'New cue: pause 2s';
    cloud.setCurrent(noteEdit);

    const afterNote = await send(MESSAGE_TYPES.GET_WORKOUT_CURRENT, {
      accept: 1,
      startTime: 1_000_000,
      signature: rev,
    });
    assert.ok(Array.isArray(afterNote.payload.plan.d), 'notes edit must return full details');
    assert.equal(decodeCompactPlan(afterNote.payload.plan).exercises[0].notes, 'New cue: pause 2s');
  });

  test('every full plan reply carries the plate grids, also when the details are left out', async () => {
    const { send } = setupPhone();
    const next = await send(MESSAGE_TYPES.GET_WORKOUT_NEXT, { accept: 1 });
    assert.ok(Array.isArray(next.payload.plan.g) && next.payload.plan.g.length > 0);
    assert.ok(Array.isArray(next.payload.plan.gl));

    const started = await send(MESSAGE_TYPES.START_WORKOUT, { accept: 1, startTime: 1_000_000 });
    assert.equal(started.payload.plan.d, undefined);
    assert.deepEqual(started.payload.plan.g, next.payload.plan.g);
    const decoded = decodeCompactPlan(started.payload.plan, { includePlateGrid: true });
    assert.equal(plateLabelFromGrid(decoded, decoded.exercises[0], 82.5, 'kg'), '1×20 + 1×10 + 1×1.25 KG');
    assert.equal(plateLabelFromGrid(decoded, decoded.exercises[0], 83, 'kg'), undefined);
  });

  test('protocol schema validates compact replies and rejects malformed ones', () => {
    const validCompact = { v: 1, rev: '10:1:2', t: 1000, x: [] };
    assert.equal(isExpectedReply(MESSAGE_TYPES.GET_WORKOUT_NEXT, { plan: { v: 1, x: [] } }), true);
    assert.equal(isExpectedReply(MESSAGE_TYPES.GET_WORKOUT_NEXT, { plan: null }), true);
    assert.equal(isExpectedReply(MESSAGE_TYPES.START_WORKOUT, { plan: validCompact }), true);
    assert.equal(isExpectedReply(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { plan: validCompact }), true);
    assert.equal(isExpectedReply(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { unchanged: true }), true);

    // Malformed compact replies
    assert.equal(isExpectedReply(MESSAGE_TYPES.GET_WORKOUT_NEXT, { plan: { v: 2, x: [] } }), false);
    assert.equal(isExpectedReply(MESSAGE_TYPES.GET_WORKOUT_NEXT, { plan: { v: 1, x: {} } }), false);
    assert.equal(isExpectedReply(MESSAGE_TYPES.START_WORKOUT, { plan: { v: 1, x: [] } }), false); // missing finite t
    assert.equal(isExpectedReply(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { plan: { v: 1, x: [] } }), false); // missing finite t
    assert.equal(isExpectedReply(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { unchanged: true, plan: validCompact }), false);

    assert.equal(
      isValidReply(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { type: MESSAGE_TYPES.WORKOUT_CURRENT_DATA, payload: { plan: validCompact } }),
      true
    );
    assert.equal(
      isValidReply(MESSAGE_TYPES.GET_WORKOUT_CURRENT, { type: MESSAGE_TYPES.WORKOUT_CURRENT_DATA, payload: { plan: { v: 1 } } }),
      false
    );
  });
});
