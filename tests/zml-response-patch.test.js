import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { patchZmlSource } from '../tools/zml-patch.js';
import { prepareProjectSync } from '../tools/prepare-dev-project.js';

const root = process.cwd();
const upstreamLookup = 'onResponse(e){const t=this.handlers.get(e.traceId).handler;t&&t(e)}';
const upstreamTask = 'function T(){const e={canceled:!1};return e.promise=new Promise((function(t,s){e.resolve=t,e.reject=s})),e.cancel=()=>{e.canceled=!0,e.reject(new Error("Task canceled"))},e}';
const upstreamClass = `class Plugin{constructor(){this.handlers=new Map()}${upstreamLookup}}`;
const upstreamApp = `${upstreamTask}${upstreamClass}`;

test('the zml response lookup is rewritten to tolerate an unknown traceId', () => {
  const patched = patchZmlSource(upstreamApp, 'dist/zml-app.js');
  assert.equal(patched.slice(patched.indexOf('class')), `class Plugin{constructor(){this.handlers=new Map()}onResponse(e){const t=(this.handlers.get(e.traceId)||{}).handler;t&&t(e)}}`);

  const Plugin = vm.runInNewContext(`${patched}; Plugin`);
  const plugin = new Plugin();
  assert.doesNotThrow(() => plugin.onResponse({ traceId: 'after-restart' }));
  let received = null;
  plugin.handlers.set('known', { handler: (value) => { received = value; } });
  plugin.onResponse({ traceId: 'known' });
  assert.deepEqual(received, { traceId: 'known' });
});

test('the zml response lookup patch fails loudly when the upstream code is not found', () => {
  assert.throws(
    () => patchZmlSource(`${upstreamTask}onResponse(e){return e}`, 'dist/zml-app.js'),
    /zml response lookup not found exactly once in dist\/zml-app\.js \(found 0\)/,
  );
  assert.throws(
    () => patchZmlSource(`${upstreamTask}${upstreamClass}${upstreamClass}`, 'dist/zml-app.js'),
    /found 2/,
  );
});

test('the zml request task no longer holds a cancel closure that pins its reply in a cycle', () => {
  const patched = patchZmlSource(upstreamTask, 'dist/zml-page.js');
  assert.equal(patched.includes('e.cancel='), false);
  const task = vm.runInNewContext(`${patched}; T()`);
  assert.equal(task.canceled, false);
  assert.equal(typeof task.resolve, 'function');
  assert.equal('cancel' in task, false);
  assert.throws(() => patchZmlSource('function T(){}', 'dist/zml-page.js'), /task cancel closure not found exactly once in dist\/zml-page\.js/);
});

test('development staging ships a patched zml runtime that the bundler resolves first', () => {
  const require = createRequire(path.join(root, 'tools', 'prepare-dev-project.js'));
  const packageRoot = path.resolve(path.dirname(require.resolve('@zeppos/zml/base-app')), '..');
  const source = path.join(root, 'build', 'dev', 'zml-patch-test', 'source');
  const destination = path.join(root, 'build', 'dev', 'zml-patch-test', 'destination');
  try {
    fs.rmSync(path.dirname(source), { recursive: true, force: true });
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'app.json'), '{"app":{"appId":1123411}}');

    prepareProjectSync(source, destination);

    const stagedRoot = path.join(destination, 'node_modules', '@zeppos', 'zml');
    for (const file of ['dist/zml-app.js', 'dist/zml-side.js']) {
      assert.equal(fs.readFileSync(path.join(stagedRoot, file), 'utf8').includes('e.cancel='), false, file);
      const staged = fs.readFileSync(path.join(stagedRoot, file), 'utf8');
      assert.equal(staged.includes('this.handlers.get(e.traceId).handler'), false, file);
      assert.equal(staged.includes('this.handlers.get(e.traceId)||{}).handler'), true, file);
      assert.equal(fs.readFileSync(path.join(packageRoot, file), 'utf8').includes('this.handlers.get(e.traceId).handler'), true, `${file} in node_modules stays untouched`);
    }
    assert.equal(fs.readFileSync(path.join(stagedRoot, 'dist/zml-page.js'), 'utf8').includes('e.cancel='), false, 'dist/zml-page.js');
  } finally {
    fs.rmSync(path.join(root, 'build', 'dev', 'zml-patch-test'), { recursive: true, force: true });
  }
});
