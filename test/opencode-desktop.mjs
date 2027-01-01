import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { brokerIsUp, humanStopSeconds, indicatorIsUp } from '../src/backend.js';
import { installOpenCode } from '../src/install-opencode.js';
import { diagnose } from '../src/doctor.js';

const bin = process.argv[2];
assert(bin, 'Pass the absolute OpenCode Desktop V2 CLI path');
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
const marker = 'Note-' + randomUUID().slice(0, 8);
let visits = 0, submissions = 0, service, failure, base, task, tail = '';
const temporary = () => readdirSync(tmpdir()).filter(name => /^opencode-cu-(web-|temp)|^opencode-cu\.lease-/.test(name));
const previous = new Set(temporary());
const clear = () => !indicatorIsUp() && temporary().every(name => previous.has(name));
const listen = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
};
const page = createServer((req, res) => {
  if (req.url === '/saved/' + marker) { submissions++; res.end('ok'); return; }
  if (req.url !== '/') { res.writeHead(404); res.end(); return; }
  visits++;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>Isolated draft</title><input aria-label="Note" id="draft"><button id="save">Save</button><h2>Waiting</h2>
    <script>save.onclick = async () => {
      const answer = await fetch('/saved/' + encodeURIComponent(draft.value));
      if (answer.ok) setTimeout(() => document.querySelector('h2').textContent = 'Saved ' + draft.value, 650);
    }</script>`);
});
const url = await listen(page);

function next(body) {
  if (!task || task.done || !body.tools?.length) return;
  const names = body.tools.map(item => item.function?.name).filter(name => name?.startsWith('computer_')).sort();
  assert.deepEqual(names, ['computer_background', 'computer_indicator', 'computer_status', 'computer_windows']);
  const last = JSON.stringify(body.messages.findLast(m => m.role === 'tool')?.content ?? '');
  const step = task.calls.length - task.probes;
  const bg = args => ['computer_background', args];
  if (step === 0) return ['computer_status', {}];
  if (step === 1) {
    assert.match(last, /BackgroundOnly/);
    assert.match(last, /chrome/);
    if (task.mode !== 'deny') return bg({ action: 'capacity', jobs: 1 });
    return bg({ action: 'chrome', url });
  }
  if (step === 2) {
    const text = last.replaceAll('\\"', '"');
    if (task.waiting) {
      if (/"additional"\s*:\s*[1-9]/.test(text)) {
        task.waiting = false;
        task.probes++;
        return bg({ action: 'chrome', url });
      }
      assert.match(text, /"additional"\s*:\s*0/);
      assert(task.probes < 20, 'No browser capacity in the Desktop fixture');
      task.probes++;
      return bg({ action: 'capacity', jobs: 1 });
    }
    task.target = /TARGET (chrome:[a-f0-9]{32})/.exec(text)?.[1];
    task.field = /\[([\w-]+)\] Edit "Note"/.exec(text)?.[1];
    task.button = /\[([\w-]+)\] Button "Save"/.exec(text)?.[1];
    assert(task.target && task.field && task.button, last.slice(0, 450));
    if (task.mode === 'idle') return;
    return bg({ action: 'set', target: task.target, ref: task.field, value: marker });
  }
  if (step === 3) {
    assert.match(last, /VERIFIED set/);
    return bg({ action: 'invoke', target: task.target, ref: task.button });
  }
  if (step === 4) {
    assert.match(last, /DELIVERED invoke/);
    return bg({ action: 'tree', target: task.target, query: 'Saved ' + marker, wait_ms: 5000 });
  }
  if (step === 5) {
    assert(last.includes('Heading') && last.includes('Saved ' + marker), last.slice(0, 450));
    return ['computer_indicator', { action: 'stop' }];
  }
  assert.match(last, /STOPPED/);
}

const provider = createServer(async (req, res) => {
  try {
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    if (task?.waiting && task.calls.length >= 2) await delay(500);
    const pair = next(body);
    const call = pair && { id: 'call_' + randomUUID(), type: 'function', function: { name: pair[0], arguments: JSON.stringify(pair[1]) } };
    if (call) task.calls.push(pair[0]);
    else if (body.tools?.length && task) task.done = true;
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

async function run(mode) {
  const session = await api('session', { title: 'Desktop fixture ' + mode, location: { directory: work },
    agent: 'build', model: { providerID: 'fixture', id: 'local' } });
  const path = 'session/' + session.id;
  task = { mode, calls: [], decisions: 0, waiting: mode !== 'deny', probes: 0 };
  await api(path + '/prompt', { text: 'Synthetic fixture ' + mode, delivery: 'queue' });
  await until(async () => {
    for (const prompt of await api(path + '/permission')) {
      assert.equal(prompt.sessionID, session.id);
      assert.equal(prompt.action, 'computer_background');
      assert.equal(prompt.action, task.calls.at(-1));
      assert(!JSON.stringify(prompt.metadata).includes('"_cu"'));
      const decision = mode === 'deny' ? 'reject' : 'once';
      await api(path + '/permission/' + prompt.id + '/reply', { decision });
      task.decisions++;
      if (decision === 'reject') task.done = true;
    }
    return task.done;
  }, mode + ' tool journey', 55000);
  assert.equal(task.decisions, mode === 'edit' ? 4 : 1);
  await until(clear, mode + ' target cleanup', 12000);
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
  await run('deny');
  assert.equal(visits, 0);
  pass('status without window access and rejected navigation without a page visit');
  await run('edit');
  assert.equal(visits, 1);
  assert.equal(submissions, 1);
  pass('approved edit, single button activation, asynchronous receipt and explicit stop');
  await run('idle');
  assert.equal(visits, 2);
  assert.equal(submissions, 1);
  pass('end of turn retired the forgotten browser and lease');
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  console.error('Calls', task?.calls, 'decisions', task?.decisions);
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
