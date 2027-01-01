import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { brokerIsUp, humanStopSeconds, indicatorIsUp, indicatorOwner } from '../src/backend.js';
import { ControlLease } from '../src/control-lease.js';
import { installOpenCode } from '../src/install-opencode.js';
import { diagnose } from '../src/doctor.js';

const bin = process.argv[2];
const paired = process.argv[3] === '--pair';
assert(bin && process.argv.length === (paired ? 4 : 3), 'Pass the OpenCode Desktop V2 CLI path and optional --pair');
assert.equal(process.platform, 'win32');
assert(!indicatorIsUp() && !brokerIsUp() && !Number.isFinite(humanStopSeconds()), 'Desktop currently unavailable');
const folder = mkdtempSync(join(tmpdir(), 'opencode-cu-desktop-test-'));
const work = join(folder, 'project');
const home = join(folder, 'home');
const configDir = join(folder, 'config', 'opencode');
const env = {};
for (const key of ['Path', 'WINDIR', 'SystemRoot', 'COMSPEC', 'PATHEXT', 'SYSTEMDRIVE', 'ProgramFiles',
  'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'OS', 'PROCESSOR_ARCHITECTURE', 'TMP', 'TEMP', 'TMPDIR'])
  if (process.env[key]) env[key] = process.env[key];
Object.assign(env, {
  HOME: home, USERPROFILE: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2),
  APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
  XDG_CONFIG_HOME: join(folder, 'config'), XDG_DATA_HOME: join(folder, 'data'),
  XDG_STATE_HOME: join(folder, 'state'), XDG_CACHE_HOME: join(folder, 'cache'),
  OPENCODE_TEST_HOME: home, OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
  OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_WARMING: '1',
  OPENCODE_PASSWORD: randomUUID(), LOCAL_FIXTURE_KEY: 'test-only', NO_PROXY: '127.0.0.1,localhost',
  HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
});
for (const path of [work, configDir, env.APPDATA, env.LOCALAPPDATA]) mkdirSync(path, { recursive: true });
const report = { status: 'running', checks: [] };
const save = () => writeFileSync(join(folder, 'report.json'), JSON.stringify(report, null, 2));
const pass = label => { report.checks.push(label); save(); console.log('PASS', label); };
console.log('Desktop report folder', folder);
save();
const tasks = new Map();
let service, failure, base, tail = '';
const temporary = () => readdirSync(tmpdir()).filter(name => /^opencode-cu-(web-|temp)|^opencode-cu\.lease-/.test(name));
const previous = new Set(temporary());
const clear = () => !indicatorIsUp() && temporary().every(name => previous.has(name));
const listen = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
};
const page = createServer((req, res) => {
  const task = tasks.get(req.url.split('/')[1]);
  if (!task) { res.writeHead(404).end(); return; }
  if (req.url === '/' + task.marker + '/saved/' + task.marker) { task.submissions++; res.end('ok'); return; }
  if (req.url !== '/' + task.marker) { res.writeHead(404).end(); return; }
  task.visits++;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(`<!doctype html><title>Isolated draft</title><input aria-label="Note" id="draft"><button id="save">Save</button><h2>Waiting ${task.marker}</h2>
    <script>save.onclick = async () => {
      const answer = await fetch(location.pathname + '/saved/' + encodeURIComponent(draft.value));
      if (answer.ok) setTimeout(() => document.querySelector('h2').textContent = 'Saved ' + draft.value, 650);
    }</script>`);
});
const url = await listen(page);

function next(body, task) {
  if (!task || task.done || !body.tools?.length) return;
  const { marker } = task;
  const names = body.tools.map(item => item.function?.name).filter(name => name?.startsWith('computer_')).sort();
  assert.deepEqual(names, ['computer_background', 'computer_indicator', 'computer_status', 'computer_windows']);
  const last = JSON.stringify(body.messages.findLast(m => m.role === 'tool')?.content ?? '');
  const bg = args => ['computer_background', args];
  const open = () => bg({ action: 'chrome', url: url + '/' + marker, compact: true, wait_ms: 10000 });
  if (!task.action) return ['computer_status', {}];
  if (task.action === 'computer_status') {
    assert.match(last, /BackgroundOnly/);
    assert.match(last, /chrome/);
    if (task.mode !== 'deny') return bg({ action: 'capacity', jobs: 1, wait_ms: 10000 });
    return open();
  }
  if (task.action === 'capacity') {
    const text = last.replaceAll('\\"', '"');
    assert.match(text, /"additional"\s*:\s*[1-9]/);
    assert.match(text, /waited_ms/);
    return open();
  }
  if (task.action === 'chrome') {
    const text = last.replaceAll('\\"', '"');
    task.target = /TARGET (chrome:[a-f0-9]{32})/.exec(text)?.[1];
    task.field = /\[([\w-]+)\] Edit "Note"/.exec(text)?.[1];
    task.button = /\[([\w-]+)\] Button "Save"/.exec(text)?.[1];
    assert(task.target && task.field && task.button && text.includes('Waiting ' + marker), last.slice(0, 450));
    if (task.mode === 'idle') return;
    if (paired) return bg({ action: 'fill', target: task.target, fields: [{ ref: task.field, value: marker }] });
    return bg({ action: 'set', target: task.target, ref: task.field, value: marker });
  }
  if (task.action === 'set' || task.action === 'fill') {
    assert.match(last, paired ? /verified.*completed.*1.*changed.*1/ : /VERIFIED set/);
    return bg({ action: 'invoke', target: task.target, ref: task.button });
  }
  if (task.action === 'invoke') {
    assert.match(last, /DELIVERED invoke/);
    return bg({ action: 'tree', target: task.target, query: 'Saved ' + marker, wait_ms: 5000 });
  }
  if (task.action === 'tree') {
    assert(last.includes('Heading') && last.includes('Saved ' + marker), last.slice(0, 450));
    task.verified = true;
    if (task.mode === 'second') return bg({ action: 'inspect', target: task.target, ref: task.field });
    return ['computer_indicator', { action: 'stop' }];
  }
  if (task.action === 'inspect') {
    assert(last.includes(marker) && last.includes('available'), last.slice(0, 450));
    task.readBack = true;
    return;
  }
  assert.equal(task.action, 'stop');
  assert.match(last, /STOPPED/);
}

const provider = createServer(async (req, res) => {
  try {
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    const user = JSON.stringify(body.messages?.find(message => message.role === 'user') ?? {});
    const task = [...tasks.values()].find(item => user.includes(item.marker));
    const pair = next(body, task);
    const call = pair && { id: 'call_' + randomUUID(), type: 'function', function: { name: pair[0], arguments: JSON.stringify(pair[1]) } };
    if (call) {
      task.calls.push(pair[0]);
      task.action = pair[1].action ?? pair[0];
    } else if (body.tools?.length && task) task.done = true;
    const info = { id: 'chatcmpl-' + randomUUID(), model: 'local', created: 1700000000,
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } };
    if (!body.stream) {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ ...info, object: 'chat.completion', choices: [{ index: 0, finish_reason: 'stop',
        message: { role: 'assistant', content: 'Desktop check' } }] }));
    }
    res.setHeader('Content-Type', 'text/event-stream');
    const delta = call ? { role: 'assistant', tool_calls: [{ ...call, index: 0 }] } : { role: 'assistant', content: 'Desktop check' };
    for (const part of [{ delta, finish_reason: null }, { delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }])
      res.write('data: ' + JSON.stringify({ ...info, object: 'chat.completion.chunk', choices: [{ index: 0, ...part }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  } catch (error) {
    failure = error;
    res.writeHead(500);
    res.end('local fixture failed');
  }
});

async function api(path, body) {
  const response = await fetch(base + '/api/' + path, {
    method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(8000),
    body: JSON.stringify(body), headers: { 'Content-Type': 'application/json',
      authorization: 'Basic ' + Buffer.from('opencode:' + env.OPENCODE_PASSWORD).toString('base64') },
  });
  const text = await response.text();
  if (path === 'info' && body === undefined && response.status === 503) return;
  if (!response.ok) throw Error(path + ': ' + response.status + ' ' + text.slice(0, 250));
  const result = text.trim() && JSON.parse(text);
  return result?.data ?? result;
}

async function until(check, label, limit = 30000) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    if (failure) throw failure;
    if (service.exitCode !== null) throw Error('OpenCode exited: ' + service.exitCode);
    const value = await check();
    if (value) return value;
    await delay(80);
  }
  throw Error('Timeout: ' + label);
}

async function begin(mode) {
  const session = await api('session', { title: 'Desktop fixture ' + mode, location: { directory: work },
    agent: 'build', model: { providerID: 'fixture', id: 'local' } });
  const path = 'session/' + session.id;
  const marker = 'Note-' + randomUUID().slice(0, 8);
  const task = { marker, mode, path, sessionID: session.id, calls: [], decisions: 0, visits: 0, submissions: 0 };
  tasks.set(marker, task);
  await api(path + '/prompt', { text: 'Synthetic fixture ' + marker, delivery: 'queue' });
  return task;
}

async function advance(task, hold) {
  const { mode, path } = task;
  await until(async () => {
    for (const prompt of await api(path + '/permission')) {
      assert.equal(prompt.sessionID, task.sessionID);
      assert.equal(prompt.action, 'computer_background');
      assert.equal(prompt.action, task.calls.at(-1));
      assert(!JSON.stringify(prompt.metadata).includes('"_cu"'));
      if (hold && task.action === hold) return true;
      const decision = mode === 'deny' || mode === 'deny-edit' && task.action === 'set' ? 'reject' : 'once';
      if (decision === 'reject') task.done = true;
      await api(path + '/permission/' + prompt.id + '/reply', { decision });
      task.decisions++;
    }
    if (task.done && hold) throw Error(mode + ' ended before ' + hold);
    return task.done;
  }, mode + ' waiting for ' + (hold ?? 'end of turn'), 55000);
}

async function run(mode) {
  const task = await begin(mode);
  if (mode === 'deny-edit') {
    await advance(task, 'set');
    await delay(1200);
    assert(indicatorIsUp() && task.target);
    assert.equal(task.submissions, 0);
  }
  await advance(task);
  await until(clear, mode + ' target cleanup', 12000);
  assert.equal(task.decisions, { deny: 1, 'deny-edit': 2, edit: 4, idle: 1 }[mode]);
  assert.equal(task.visits, mode === 'deny' ? 0 : 1);
  assert.equal(task.submissions, mode === 'edit' ? 1 : 0);
  if (mode === 'edit') assert(task.verified);
}

async function runPair() {
  const a = await begin('first');
  await advance(a, 'fill');
  const owner = indicatorOwner();
  const lease = task => new ControlLease(owner, ControlLease.sessionKey(owner, task.sessionID));
  const active = task => indicatorIsUp() && indicatorOwner() === owner && lease(task).kind() === 'web' && lease(task).active();
  const b = await begin('second');
  await advance(b, 'fill');
  assert.notEqual(a.target, b.target);
  assert.notEqual(a.field, b.field);
  assert(active(a) && active(b));
  pass('two Desktop chats hold distinct Chrome targets at the same time');
  await Promise.all([advance(a, 'tree'), advance(b, 'tree')]);
  assert(active(a) && active(b));
  assert([a, b].every(task => task.visits === 1 && task.submissions === 1));
  pass('both chats submitted their own local forms exactly once');
  await Promise.all([advance(a), advance(b, 'inspect')]);
  await until(() => !lease(a).active() && !lease(a).kind(), 'first chat release', 8000);
  assert(a.verified && b.verified && active(b));
  await advance(b);
  assert(b.readBack);
  pass('the second chat read its field after the first stopped');
  await until(clear, 'both chats cleanup', 12000);
  pass('idle cleanup removed both profiles and bindings');
}

try {
  const baseURL = await listen(provider) + '/v1';
  writeFileSync(join(configDir, 'opencode.json'), JSON.stringify({
    plugins: [], model: 'fixture/local', compaction: { auto: false, background: false },
    providers: { fixture: { env: ['LOCAL_FIXTURE_KEY'], package: '@opencode/ai/providers/openai-compatible', settings: { baseURL },
      models: { local: { name: 'Offline fixture', limit: { input: 120000, context: 128000, output: 8000 },
        capabilities: { tools: true, input: ['text'], output: ['text'] } } } } },
    permissions: ['shell', 'edit', 'webfetch', 'subagent'].map(action => ({ action, resource: '*', effect: 'deny' })),
  }));
  const profile = { configDir, configPath: join(configDir, 'opencode.json') };
  installOpenCode({ ...profile, desktop: true });
  assert(diagnose(profile).ok);
  const probe = createServer();
  base = await listen(probe);
  await new Promise(done => probe.close(done));
  service = spawn(resolve(bin), ['serve', '--hostname', '127.0.0.1', '--port', new URL(base).port, '--print-logs'],
    { env, cwd: work, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  service.on('error', err => { failure = err; });
  for (const stream of [service.stdout, service.stderr]) stream.on('data', chunk => {
    const lines = String(chunk).split('\n').filter(line => /level=(WARN|ERROR)|plugin failed|mcp\.status|computer use (cleanup|stopped)/i.test(line));
    if (lines.length) tail = (tail + lines.join('\n') + '\n').slice(-2400);
  });
  const info = await until(() => api('info').catch(e => { if (e.cause?.code !== 'ECONNREFUSED') throw e; }), 'startup');
  report.host = info.version;
  const where = '?location%5Bdirectory%5D=' + encodeURIComponent(work);
  await until(async () => {
    const plugins = await api('plugin' + where);
    const failed = plugins.filter(p => p.state.status === 'failed');
    assert.equal(failed.length, 0, JSON.stringify(failed).slice(0, 600));
    return plugins.some(p => p.id === 'local.computer-use-desktop' && p.state.status === 'active');
  }, 'V2 plugin activation', 8000);
  const names = ['opencode-computer-use', 'opencode-computer-use-setup'];
  await until(async () => {
    const skills = await api('skill' + where);
    return names.every(name => skills.some(s => s.name === name));
  }, 'skill discovery', 8000);
  await until(async () => {
    const server = (await api('mcp' + where)).find(s => s.name === 'computer');
    if (server?.status.status === 'failed') throw Error(JSON.stringify(server.status));
    return server?.status.status === 'connected';
  }, 'MCP connection');
  pass('V2 ' + report.host + ': plugin active, MCP connected and both skills discovered');
  if (paired) {
    await runPair();
  } else {
    await run('deny');
    pass('status without window access and rejected navigation without a page visit');
    await run('deny-edit');
    pass('declining a pending edit closed the active browser without submitting');
    await run('edit');
    pass('approved edit, single button activation, asynchronous receipt and explicit stop');
    await run('idle');
    pass('end of turn retired the forgotten browser and lease');
  }
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  for (const task of tasks.values()) console.error(task.mode, task.calls, 'decisions', task.decisions);
  console.error(tail.replaceAll(env.OPENCODE_PASSWORD, '[redacted]'));
  console.error(error);
  process.exitCode = 1;
} finally {
  save();
  if (service?.exitCode === null) {
    const stopped = once(service, 'close');
    service.kill();
    await Promise.race([stopped, delay(3000, undefined, { ref: false })]);
  }
  for (const server of [page, provider]) { server.close(); server.closeAllConnections(); }
}
