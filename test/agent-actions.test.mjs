import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backgroundCli } from '../src/background.js';
import { BrowserCapacity, capacityFor } from '../src/browser-capacity.js';
import { BrowserPool } from '../src/browser-pool.js';
import { BrowserSession } from '../src/browser-session.js';
import { browserTask, MacBrowser, MacPipe } from '../src/mac-browser.js';
import { browserAlias } from '../src/mac-compat.js';
import { features, validate } from '../src/mac-tools.js';
import { session } from '../src/macos.js';
import { BrowserReviewError } from '../src/tool-error.js';
import { publishedTools, validateArguments } from '../src/mcp.js';

const target = 'edge:' + '1'.repeat(32);
const fields = [1, 2, 3].map(i => ({ ref: i + '-1-' + String(i).repeat(16), value: ' field ' + i }));
const fill = { action: 'fill', fields, query: 'Ready', wait_ms: 500 };
const schema = publishedTools().find(tool => tool.name === 'background').inputSchema;

test('isolated fill validates the entire plan and Mac aliases before dispatch', () => {
  const task = { ...fill, target };
  validateArguments(schema, task);
  validate('browser', fill);
  assert.deepEqual(browserTask(browserAlias(task, target).args, target), fill);
  for (const bad of [[], null, {}, [null], Array(9).fill(fields[0]), [...fields, fields[0]],
    [{ ref: '1', value: '' }], ...[{ value: 3 }, { value: '\0' }, { value: 'x'.repeat(2001) },
      { action: 'invoke' }, { target }].map(extra => [...fields, { ...fields[0], ...extra }])]) {
    assert.throws(() => backgroundCli({ ...task, fields: bad }));
    assert.throws(() => validate('browser', { ...fill, fields: bad }));
  }
  for (const extra of [{ target: '1:2:3' }, { target: 'edge_tab:' + '1'.repeat(32) }, { offset: 1 },
    { query: '' }, { wait_ms: 0 }, { ref: fields[0].ref }, { frame: '1'.repeat(24) }])
    assert.throws(() => backgroundCli({ ...task, ...extra }));
  assert.throws(() => backgroundCli({ action: 'fill', target, fields, query: 'No wait' }));
  assert.throws(() => backgroundCli({ action: 'tree', target: '1:2:3', compact: false }));
  assert.throws(() => backgroundCli({ action: 'tree', target, compact: 'true' }));
});

test('fill stops on cancellation, changed documents and readback failure without replay', async () => {
  for (const mode of ['abort', 'navigate', 'changed', 'confirm']) {
    const controller = new AbortController();
    const session = new BrowserSession('edge', 'fixture', {}, { check() {}, ready: () => 'READY' });
    const sent = [];
    session.frame = async () => ({ id: 'tab', loaderId: mode === 'navigate' && sent.length ? 'new' : 'old', url: 'https://example.org/' });
    session.page = async (method, params) => {
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      assert.equal(method, 'Runtime.callFunctionOn');
      const step = params.arguments[0].value;
      const value = { text: 'READY' };
      if (step.action === 'set') {
        sent.push(step.ref);
        value.text = 'VERIFIED set 8 chars';
        if (mode === 'abort') controller.abort(new Error('cancelled'));
        if (mode === 'changed' && sent.length === 2) value.error = 'changed';
      }
      if (mode === 'confirm' && step.verify) value.error = 'reverted';
      return { result: { value } };
    };
    await assert.rejects(session.run(fill, controller.signal), err =>
      err instanceof BrowserReviewError && /Do not replay/.test(err.message));
    await assert.rejects(session.run(fill), /Prior fill/);
    const n = mode === 'confirm' ? 3 : mode === 'changed' ? 2 : 1;
    assert.deepEqual(sent, fields.slice(0, n).map(f => f.ref));
  }
});

test('capacity wait parameters are scoped, bounded and consistent on macOS', () => {
  const input = { action: 'capacity', jobs: 4, min_slots: 2, wait_ms: 9000 };
  validateArguments(schema, input);
  backgroundCli(input);
  validate('browser', input);
  for (const change of [{ min_slots: 0 }, { min_slots: 7 }, { jobs: 1 }, { jobs: 0 }, { wait_ms: 10001 },
    { wait_ms: -1 }, { target }, { query: 'x' }, { resource: 'form' }]) {
    assert.throws(() => backgroundCli({ ...input, ...change }));
    assert.throws(() => validate('browser', { ...input, ...change }));
  }
  assert.throws(() => backgroundCli({ action: 'capacity', min_slots: 1 }));
  const start = { action: 'edge', url: 'https://example.org/', wait_ms: 750 };
  assert.equal(browserAlias(start).args.wait_ms, 750);
  assert.deepEqual(browserTask(browserAlias(start).args), { action: 'navigate', url: start.url });
  validate('browser', browserAlias(start).args);
  for (const wait_ms of [0, -1, 1.1, 10001]) {
    assert.throws(() => backgroundCli({ ...start, wait_ms }));
    assert.throws(() => validate('browser', { ...start, action: 'open', wait_ms }));
  }
  for (const action of ['edge_tab', 'chrome_tab', 'navigate'])
    assert.throws(() => backgroundCli({ ...start, action, ...(action === 'navigate' && { target }) }));
});

test('a Mac launch uses the remaining wait after a CPU spike without retrying a browser', async t => {
  const task = { action: 'open', url: 'https://example.org/' };
  let busy = Infinity;
  const controller = new AbortController();
  t.mock.method(BrowserCapacity.prototype, 'measure', () => busy-- > 0
    ? { limit: 1, additional: 0, reason: 'cpu' } : { limit: 1, additional: 1, reason: 'available' });
  const launch = t.mock.method(MacPipe.prototype, 'start', async () => { throw Error('reached launch'); });
  await assert.rejects(new MacBrowser().run(task), /unavailable: cpu/);
  await assert.rejects(new MacBrowser().run({ ...task, wait_ms: 40 }), /timed out.*cpu/);
  const pending = new MacBrowser().run({ ...task, signal: controller.signal, wait_ms: 2000 });
  setTimeout(() => controller.abort(Error('cancelled launch')), 250);
  await assert.rejects(pending, /cancelled launch/);
  assert.equal(launch.mock.callCount(), 0);
  const worker = features(async () => { busy = 2; });
  t.after(() => worker.close());
  busy = 0;
  await assert.rejects(worker.run('browser', { ...task, wait_ms: 3000 }, new AbortController().signal), /reached launch/);
  assert.equal(launch.mock.callCount(), 1);
  assert.equal((await worker.run('browser', { action: 'sessions' })).active, 0);
});

test('opening waits only before reservation and stops on cancellation, timeout or lease loss', async t => {
  const pool = new BrowserPool('test');
  t.after(() => pool.closeAll());
  pool.budget.firstSample = Promise.resolve();
  let valid = true, attempts = 0, free = 0;
  const lease = { id: 'alpha', require() { if (!valid) throw Error('ended'); }, revoke() { valid = false; } };
  pool.capacity = () => ({ additional: free, recommended: free, limit: 1, reason: free ? 'available' : 'cpu' });
  pool.reserve = () => { attempts++; throw Error('reserved once'); };
  const start = (signal, wait_ms = 1000) => pool.run(lease, { action: 'edge', wait_ms }, signal);
  const controller = new AbortController();
  const wait = start(controller.signal);
  assert(pool.active);
  await assert.rejects(start(controller.signal), /previous browser/);
  controller.abort(new Error('cancelled'));
  await assert.rejects(wait, /cancelled/);
  assert(!pool.active);
  const signal = new AbortController().signal;
  await assert.rejects(start(signal, 30), /timed out/);
  const revoked = start(signal);
  await pool.stop(lease);
  await assert.rejects(revoked, /cancelled|ended/);
  assert.equal(attempts, 0);
  assert(!pool.active);
  valid = true;
  free = 1;
  await assert.rejects(start(signal), /reserved once/);
  assert.equal(attempts, 1);
});

test('capacity respects load, stop, conflicts, simultaneous waits and cancellation', async () => {
  const owner = {};
  const options = { jobs: 1, resource: 'alpha', wait_ms: 2200 };
  const slot = () => ({ additional: 1, recommended: 1, reason: 'available', limit: 2 });
  let busy = true;
  const wait = () => capacityFor(owner, options, undefined, slot, () => busy);
  const first = wait(), second = wait();
  setTimeout(() => { busy = false; }, 25);
  const times = (await Promise.all([first, second])).map(plan => plan.waited_ms);
  assert(Math.min(...times) >= 100 && Math.abs(times[0] - times[1]) >= 180);
  await assert.rejects(capacityFor({}, { wait_ms: 40 }, null, () => ({ ...slot(), additional: 0, reason: 'cpu' })), /timed out.*cpu/);
  await assert.rejects(capacityFor({}, { wait_ms: 20 }, null, () => new Promise(() => {})), /timed out/);
  await assert.rejects(capacityFor({}, { wait_ms: 1000 }, null, () => ({ ...slot(), reason: 'human stop' })), /ESC/);
  await assert.rejects(capacityFor({}, { wait_ms: 1000, min_slots: 3 }, null, slot), /limit/);
  const controller = new AbortController();
  const waiting = capacityFor({}, options, controller.signal, () => new Promise(() => {}), () => true);
  controller.abort(new Error('cancel test'));
  await assert.rejects(waiting, /cancel test/);
});

test('independent waiters can share available capacity without claiming the same slot', async () => {
  const pool = {}, sample = Object.freeze({ additional: 3, limit: 3, recommended: 2, reason: 'available' });
  const wait = () => capacityFor(pool, { jobs: 2, wait_ms: 2000 }, undefined, () => sample);
  const plans = await Promise.all([wait(), wait()]);
  assert.deepEqual(plans.map(p => p.recommended), [2, 1]);
  assert.deepEqual(plans.map(p => p.additional), [3, 1]);
  const forced = await capacityFor({}, { jobs: 7, min_slots: 5, wait_ms: 500 }, undefined,
    () => ({ limit: 6, additional: 6, recommended: 4 }));
  assert.equal(forced.recommended, 5);
  const resources = {};
  let samples = 0;
  const distinct = resource => capacityFor(resources, { jobs: 1, resource, wait_ms: 1000 }, undefined,
    () => { samples++; return sample; }, () => false);
  await Promise.all([distinct('alpha'), distinct('beta'), distinct('gamma')]);
  assert.equal(samples, 3);
});

test('cancelling a macOS capacity check leaves the session available', async t => {
  const worker = session();
  t.after(() => worker.close());
  const wait = worker.execute(1, 'browser', { action: 'capacity', jobs: 1, wait_ms: 5000 });
  await worker.cancel();
  await assert.rejects(wait, /cancel/i);
  assert.equal((await worker.execute(2, 'browser', { action: 'sessions' })).current, false);
});
