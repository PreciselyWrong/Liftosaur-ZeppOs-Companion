import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

test('local agent instructions cannot enter a published Git tree', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0');
  // `zeus dev` rewrites .gitignore, so the tracked files are the gate and the ignore rules only a convenience.
  const local = /(^|\/)(\.claude|\.agents)\/|(^|\/)(TODO|AGENTS|CLAUDE)\.md$/i;
  assert.deepEqual(tracked.filter((file) => local.test(file)), []);

  const gitignore = read('.gitignore');
  for (const rule of ['AGENTS.md', 'CLAUDE.md', 'TODO.md', '.claude/', '.agents/']) {
    assert.equal(gitignore.split(/\r?\n/).includes(rule), true, `${rule} is missing from .gitignore`);
  }
});

test('release surfaces agree on version 0.5.16 and code 52', () => {
  const manifest = JSON.parse(read('package.json'));
  const app = JSON.parse(read('app.json'));
  const publicDocs = [
    read('README.md'),
    read('docs/active-2-workout-integration-test.md'),
    read('docs/store-listing.md'),
    read('docs/tester-guide.md'),
    read('docs/workout-extension-hardware-test-plan.md'),
  ];

  assert.equal(manifest.version, '0.5.16');
  assert.equal(app.app.version.name, manifest.version);
  assert.equal(app.app.version.code, 52);
  for (const document of publicDocs) assert.match(document, /0\.5\.16/);
});

test('runtime logs contain no workout names or completed-set counts', () => {
  const sideSource = read('app-side/index.js');
  const watchSource = read('page/common/index.js');

  assert.doesNotMatch(sideSource, /console\.log\([^\n]*dayName/);
  assert.doesNotMatch(watchSource, /console\.log\([^\n]*view\.dayName/);
  // Diagnostics and the always-on health summary keep codes and counters, never a log line.
  assert.doesNotMatch(read('shared/workout-diagnostics.js'), /console\./);
});

test('the npm lockfile is publishable for reproducible installs', () => {
  const gitignore = read('.gitignore');
  const manifest = JSON.parse(read('package.json'));
  const lockfile = JSON.parse(read('package-lock.json'));
  const lockedProject = lockfile.packages[''];

  assert.doesNotMatch(gitignore, /^package-lock\.json$/m);
  assert.equal(lockfile.name, manifest.name);
  assert.equal(lockfile.version, manifest.version);
  assert.equal(lockedProject.name, manifest.name);
  assert.equal(lockedProject.version, manifest.version);
  assert.equal(lockedProject.license, manifest.license);
});

test('gitleaks exemptions cover only reviewed historical test fixtures', () => {
  const entries = read('.gitleaksignore')
    .split(/\r?\n/)
    .filter(Boolean);

  assert.deepEqual(entries, [
    'd7fc2b35ac2cef7a8a0241e3d08e7d9792b61ed0:tests/liftosaur-api-client.test.js:generic-api-key:36',
    'd7fc2b35ac2cef7a8a0241e3d08e7d9792b61ed0:tests/liftosaur-api-client.test.js:generic-api-key:54',
    'c9aff143a955a418b8c294e24f28bc82d62c07f9:tests/liftosaur-workout-api-client.test.js:generic-api-key:30',
    'c9aff143a955a418b8c294e24f28bc82d62c07f9:tests/liftosaur-workout-api-client.test.js:generic-api-key:252',
    'c9aff143a955a418b8c294e24f28bc82d62c07f9:tests/liftosaur-workout-api-client.test.js:generic-api-key:258',
    'c9aff143a955a418b8c294e24f28bc82d62c07f9:tests/liftosaur-workout-api-client.test.js:generic-api-key:286',
    '403f77a43c3fbaa7dbec2f36b5ded381eb2c851b:tests/side-abuse.test.js:generic-api-key:11',
    // The same fixtures under the commit ids they got when the history was rewritten on 2026-11-28.
    '64dad671d95e32b0976cc7cfcecb559a05e2f5ca:tests/side-abuse.test.js:generic-api-key:11',
    'b35eb2c3a5d8db12d0beacf2de6777b925668721:tests/liftosaur-workout-api-client.test.js:generic-api-key:30',
    'b35eb2c3a5d8db12d0beacf2de6777b925668721:tests/liftosaur-workout-api-client.test.js:generic-api-key:252',
    'b35eb2c3a5d8db12d0beacf2de6777b925668721:tests/liftosaur-workout-api-client.test.js:generic-api-key:258',
    'b35eb2c3a5d8db12d0beacf2de6777b925668721:tests/liftosaur-workout-api-client.test.js:generic-api-key:286',
  ]);
});

test('current API client tests use short non-secret sentinels', () => {
  const source = read('tests/liftosaur-workout-api-client.test.js');

  assert.doesNotMatch(source, /apiKey:\s*['"]lftsk_/);
});

test('program integration coverage uses an explicitly synthetic fixture', () => {
  assert.equal(fs.existsSync(path.join(root, 'tests', 'user-program.test.js')), false);

  const source = read('tests/synthetic-program.test.js');
  assert.match(source, /const SYNTHETIC_PROGRAM/);
  assert.doesNotMatch(source, /Semaine|Mardi|Mercredi|Jeudi|Vendredi|Samedi|Dimanche/);
});

test('the README reports live CI status instead of a hard-coded test count', () => {
  const readme = read('README.md');

  assert.match(readme, /actions\/workflows\/ci\.yml\/badge\.svg/);
  assert.doesNotMatch(readme, /badge\/tests-[0-9]+/);
});

test('public documentation sends testers to GitHub releases for fresh QR codes', () => {
  const readme = read('README.md');
  const testerGuide = read('docs/tester-guide.md');

  for (const document of [readme, testerGuide]) {
    assert.match(document, /github\.com\/PreciselyWrong\/Liftosaur-ZeppOs-Companion\/releases/);
    assert.doesNotMatch(document, /docs\/test-build-qr\.png|test-build-qr\.png/);
    assert.doesNotMatch(document, /2026-09-18/);
  }
});

test('expiring preview QR assets are not committed to the repository', () => {
  const readme = read('README.md');

  for (const asset of ['docs/test-build-qr.png', 'docs/workout-extension-preview-qr.png']) {
    assert.equal(fs.existsSync(path.join(root, asset)), false, `${asset} belongs in a GitHub release`);
    assert.doesNotMatch(readme, new RegExp(asset.replace(/[./-]/g, '\\$&')));
  }
  assert.match(readme, /Lifto Companion/);
  assert.match(readme, /Lifto Workout/);
});

test('published icon assets stay below the repository audit threshold', () => {
  for (const relativePath of ['assets/common.r/icon.png', 'assets/square.s/icon.png']) {
    assert.ok(fs.statSync(path.join(root, relativePath)).size <= 500 * 1024, `${relativePath} exceeds 500 KB`);
  }
});

test('the production tree contains no abandoned phase-zero prototype', () => {
  assert.equal(fs.existsSync(path.join(root, 'page', 'common', 'state.js')), false);
  assert.equal(fs.existsSync(path.join(root, 'tests', 'widget-state.test.js')), false);
});

test('the production tree contains only the maintained preview QR builder', () => {
  assert.equal(fs.existsSync(path.join(root, 'tools', 'qr-ascii-to-png.mjs')), false);
});
