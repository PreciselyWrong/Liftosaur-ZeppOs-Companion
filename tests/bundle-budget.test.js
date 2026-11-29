import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { MINIFY_OPTIONS } from '../tools/prepare-dev-project.js';

const root = path.resolve(import.meta.dirname, '..');

// Minified bytes of each bundle Zeus compiles, with the options every build uses. The watch keeps the
// compiled page in its 3 MiB of system memory, so raising a ceiling is a decision, not a side effect:
// measure on the watch, then raise it in the same change. Ceilings leave about 3% over the measured size.
const BUDGETS = [
  { product: 'companion', entry: 'page/common/index.js', measured: 196_490, ceiling: 202_400 },
  { product: 'workout', entry: 'data-widget/common/index.js', measured: 198_261, ceiling: 204_200 },
  { product: 'both', entry: 'app-side/index.js', measured: 122_519, ceiling: 126_200 },
  { product: 'both', entry: 'setting/index.js', measured: 24_300, ceiling: 25_000 },
  { product: 'both', entry: 'app.js', measured: 20_410, ceiling: 21_100 },
];

async function buildBundle(entry) {
  const result = await build({
    ...MINIFY_OPTIONS,
    entryPoints: [path.join(root, entry)],
    bundle: true,
    write: false,
    metafile: true,
    // Device modules are provided by the watch firmware at run time.
    external: ['@zos/*'],
    logLevel: 'silent',
  });
  return {
    bytes: result.outputFiles[0].contents.length,
    text: result.outputFiles[0].text,
    inputs: Object.keys(result.metafile.inputs),
  };
}

for (const { product, entry, measured, ceiling } of BUDGETS) {
  test(`${product} ${entry} stays within its minified size budget`, async (t) => {
    const { bytes } = await buildBundle(entry);
    t.diagnostic(`${entry}: ${bytes} bytes (measured ${measured}, ceiling ${ceiling})`);
    assert.ok(bytes <= ceiling, `${entry} grew to ${bytes} bytes, above its ${ceiling} byte budget`);
  });
}

// Property names unique to shared/workout-api-plan.js that survive minification.
const RAW_MAPPER_MARKERS = ['horns', 'addOn'];

test('Workout widget bundle excludes shared/workout-api-plan.js while Companion keeps it', async (t) => {
  const [workout, companion] = await Promise.all([
    buildBundle('data-widget/common/index.js'),
    buildBundle('page/common/index.js'),
  ]);
  t.diagnostic(`workout=${workout.bytes} B, companion=${companion.bytes} B`);

  assert.equal(
    workout.inputs.some((input) => input.endsWith('shared/workout-api-plan.js')),
    false,
    'Workout widget bundle must not import shared/workout-api-plan.js'
  );
  for (const marker of RAW_MAPPER_MARKERS) {
    assert.equal(
      workout.text.includes(`.${marker}`),
      false,
      `Workout widget bundle must not contain raw mapper identifier ".${marker}"`
    );
  }

  assert.equal(
    companion.inputs.some((input) => input.endsWith('shared/workout-api-plan.js')),
    true,
    'Companion bundle must still include shared/workout-api-plan.js'
  );
  for (const marker of RAW_MAPPER_MARKERS) {
    assert.equal(
      companion.text.includes(`.${marker}`),
      true,
      `Companion bundle must still contain raw mapper identifier ".${marker}"`
    );
  }
});
