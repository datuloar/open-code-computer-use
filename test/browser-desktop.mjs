import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { indicatorIsUp, indicatorOwner, indicatorMode, brokerIsUp, humanStopSeconds, powershell, root,
  requestIndicatorStop, sleep } from '../src/backend.js';
import { sourceFingerprint } from '../src/selftest.js';

assert.equal(process.platform, 'win32');
assert(!indicatorIsUp() && !brokerIsUp() && !Number.isFinite(humanStopSeconds()), 'finish the existing session first');
const app = process.argv[2] ?? 'edge';
assert(['edge', 'chrome'].includes(app));
const folder = mkdtempSync(join(tmpdir(), 'opencode-cu-browser-test-'));
console.log('Browser report folder', folder);
const report = { version: JSON.parse(readFileSync(join(root, 'package.json'))).version,
  sourceSha256: sourceFingerprint(root), app, status: 'running', checks: [] };
const save = () => writeFileSync(join(folder, 'report.json'), JSON.stringify(report, null, 2) + '\n');
const profiles = () => readdirSync(tmpdir()).filter(file => file.startsWith('opencode-cu-web-'));
const existing = new Set(profiles());
const remaining = () => profiles().filter(file => !existing.has(file));
save();
function pass(name) {
  assert(!Number.isFinite(humanStopSeconds()), 'physical ESC interrupted the check');
  report.checks.push(name);
  console.log('PASS', name);
  save();
}
const html = [
  '<!doctype html><meta charset="utf-8"><title>OpenCode browser check</title>',
  '<label>Note <input aria-label="Note" value="Draft"></label>',
  '<input type="password" aria-label="Password" value="test-private-field">',
  '<button id="check">Check note</button><button id="counter" style="width:160px;height:60px">Count</button>',
  '<input type="checkbox" aria-label="Enabled"><button id="stale">Change note</button>',
  '<select aria-label="Color"><option>Green</option><option>Red</option><option disabled>Locked</option></select>',
  '<h2 id="permissions">Waiting</h2>',
  '<input aria-label="Verification" autocomplete="one-time-code" value="test-protected-code">',
  '<input aria-label="Card" autocomplete="cc-number" value="synthetic-card">',
  '<input aria-label="Partial" id="partial" type="checkbox">',
  '<input aria-label="Choice" type="radio" name="choices">',
  '<div aria-disabled="true"><button>Unavailable</button></div>',
  '<button>Duplicate</button><button disabled>Duplicate</button><button disabled>Not yet</button>',
  '<div style="opacity:0"><button>Invisible</button></div><script>',
  'const note=document.querySelector("input");',
  'document.getElementById("partial").indeterminate=true;',
  'check.onclick=()=>check.textContent="Result "+note.value;',
  'counter.onclick=()=>counter.textContent="Counted";',
  'stale.onclick=()=>note.value="Changed by page";',
  'Promise.all(["clipboard-read","clipboard-write"].map(name=>navigator.permissions.query({name})))',
  '.then(entries=>document.getElementById("permissions").textContent=entries.map(e=>e.state).join(" "));',
  '</script>',
].join('');
const form = [
  '<!doctype html><meta charset="utf-8"><title>Form check</title>',
  '<input id="one" aria-label="First"><input id="two" aria-label="Second"><textarea id="three" aria-label="Third"></textarea>',
  '<input type="password" aria-label="Password"><h2 id="statusLine">Waiting</h2>',
  '<button id="left">Left</button><button id="right">Right</button><button id="advance">Progress</button>',
  '<button id="count">Show counts</button><script>',
  'let clicks=0, edits=0, progress=0;',
  'one.oninput=two.oninput=three.oninput=e=>{',
  'edits++;if(one.value==="race")two.value="peer";',
  'if(one.value==="shift")two.style.transform="translateX(10px)";',
  'if(e.target===two&&two.value==="🐳")two.style.transform="translateY(-1px)";',
  'if(e.target===three&&three.value==="rewrite")one.value="replaced";',
  'if(e.target===three&&three.value==="done")setTimeout(()=>statusLine.textContent="Draft ready",80);};',
  'left.onclick=right.onclick=()=>clicks++;',
  'advance.onclick=()=>statusLine.textContent="Progress "+(++progress);',
  'count.onclick=()=>statusLine.textContent="Counts "+clicks+" "+edits;</script>',
].join('');
let slow;
const startedSlow = new Promise(resolve => { slow = resolve; });
const http = createServer((request, response) => {
  if (request.url === '/slow') { slow(); return; }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(request.url === '/form' ? form : html);
});
await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + http.address().port + '/';
const owner = 'web-test:' + randomUUID();
const server = spawn(process.execPath, [join(root, 'opencode/mcp.js')], {
  env: { ...process.env, OPENCODE_CU_OWNER: owner, OPENCODE_CU_BACKGROUND_ONLY: '1', OPENCODE_CU_ANNOUNCE_SECONDS: '5' },
  windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
});
const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
let id = 0;
async function tool(name, args, refuse) {
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  let timer;
  try {
    const response = await Promise.race([lines.next(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('MCP request timeout')), 55000);
    })]);
    const msg = JSON.parse(response.value);
    assert.equal(msg.id, id);
    const text = msg.result.content[0].text;
    assert.equal(Boolean(msg.result.isError), Boolean(refuse), text);
    if (refuse) assert.match(text, refuse);
    return { text, data: msg.result.content[1]?.data };
  } finally { clearTimeout(timer); }
}
const observer = spawn(powershell(), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'test', 'focus-monitor.ps1')],
  { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
const readings = createInterface({ input: observer.stdout })[Symbol.asyncIterator]();

try {
  assert.equal((await readings.next()).value, 'READY');
  await tool('background', { action: app, url: 'file:///test' }, /HTTP/);
  assert(!indicatorIsUp());
  const start = Date.now();
  const { text } = await tool('background', { action: app, url, wait_ms: 10000 });
  const target = /^TARGET (\S+)/.exec(text)?.[1];
  assert(target?.startsWith(app + ':'), text);
  assert.equal(remaining().length, 1);
  assert(Date.now() - start >= 5000 && indicatorOwner() === owner && indicatorMode() === 'background ' + target);
  pass('start an isolated browser with a five-second gate');
  const bg = (action, extra = {}, refuse) => tool('background', { action, target, ...extra }, refuse);
  const tree = async () => (await bg('tree')).text;
  const row = (source, name) => {
    const line = source.split('\n').find(l => l.includes('"' + name + '"'));
    assert(line, 'missing ' + name + ' in ' + source);
    return { ref: /\[([^\]]+)\]/.exec(line)[1], xy: /@(\d+),(\d+)/.exec(line) };
  };
  const page = await tree();
  assert(!page.includes('test-private-field'));
  assert(page.includes('denied denied'), page);
  const note = row(page, 'Note').ref;
  const secret = row(page, 'Password').ref;
  const inspect = async ref => JSON.parse((await bg('inspect', { ref })).text);
  assert.equal((await inspect(secret)).valueStatus, 'protected');
  await bg('set', { ref: secret, value: 'blocked' }, /protected/);
  assert.equal((await inspect(row(page, 'Verification').ref)).valueStatus, 'protected');
  const card = row(page, 'Card').ref;
  assert.equal((await inspect(card)).valueStatus, 'protected');
  assert(!page.includes('synthetic-card'));
  await bg('set', { ref: card, value: 'blocked' }, /protected/);
  assert.equal((await inspect(row(page, 'Partial').ref)).toggle, 'Indeterminate');
  await bg('invoke', { ref: row(page, 'Unavailable').ref }, /disabled/);
  assert(!page.includes('Invisible') && !page.includes('test-protected-code'));
  await bg('tree', { query: 'Duplicate', wait_ms: 1000 }, /ambiguous/);
  await bg('tree', { query: 'Not yet', wait_ms: 300 }, /timed out/);
  await bg('tree', { query: 'not', wait_ms: 300 }, /timed out/);
  assert.equal(row((await bg('tree', { query: 'note', wait_ms: 2000 })).text, 'Note').ref, note);
  pass('refuse ambiguous, partial and disabled matches; hide protected fields and invisible controls');
  await bg('tree', { target: app + ':' + '0'.repeat(32) }, /blocked/);
  pass('deny clipboard permissions, password access and another session');
  assert.equal((await inspect(note)).value, 'Draft');
  await bg('append', { ref: note, value: ' Бета 42' });
  assert.equal((await inspect(note)).value, 'Draft Бета 42');
  await bg('invoke', { ref: row(page, 'Check note').ref });
  assert((await tree()).includes('Result Draft Бета 42'));
  pass('verify a Unicode edit and a button result on the local page');
  const beforeFrame = await bg('capture');
  assert(Buffer.from(beforeFrame.data, 'base64').subarray(1, 4).toString() === 'PNG');
  const frame = beforeFrame.text.split(' ')[1];
  const [, x, y] = row(await tree(), 'Count').xy;
  await bg('click', { frame, x: Number(x), y: Number(y) });
  assert((await tree()).includes('Counted'));
  await bg('click', { frame, x: Number(x), y: Number(y) }, /stale browser frame/);
  pass('click a current window frame and refuse stale pixels');
  const toggle = row(await tree(), 'Enabled').ref;
  await bg('toggle', { ref: toggle });
  await bg('toggle', { ref: toggle }, /inspect before/);
  assert.equal((await inspect(toggle)).toggle, 'On');
  assert.match(await tree(), /CheckBox "Enabled" .* checked/);
  const radio = row(await tree(), 'Choice').ref;
  await bg('select', { ref: radio });
  await bg('select', { ref: radio }, /inspect before/);
  assert.equal((await inspect(radio)).selected, true);
  const list = row(await tree(), 'Color').ref;
  await bg('select', { ref: list, value: 'Locked' }, /enabled option/);
  await bg('select', { ref: list, value: 'Red' });
  assert.equal((await inspect(list)).value, 'Red');
  pass('select by exact option label and reject a disabled option');
  await bg('invoke', { ref: row(await tree(), 'Change note').ref });
  await bg('set', { ref: note, value: 'do not overwrite' }, /field changed/);
  assert.equal((await inspect(note)).value, 'Changed by page');
  await bg('navigate', { url: url + 'next' });
  await bg('inspect', { ref: note }, /stale/);
  pass('verify toggle, preserve a concurrent edit and invalidate previous document refs');
  const opened = (await bg('navigate', { url: url + 'form', compact: true })).text;
  assert(opened.startsWith('TARGET ' + target) && !opened.includes(' @'));
  let compact = (await bg('tree', { compact: true })).text;
  assert(!compact.includes(target) && compact.length < (await tree()).length);
  const ref = name => row(compact, name).ref;
  const fields = ['First', 'Second', 'Third'].map((name, i) => ({ ref: ref(name), value: ['  α ', '🐳', 'done'][i] }));
  const fill = (fields, extra, refusal) => bg('fill', { fields, ...extra }, refusal);
  await fill([fields[0], { ref: ref('Password'), value: 'blocked' }], {}, /field 2.*protected/);
  assert.equal((await inspect(ref('First'))).value, '');
  const receipt = (await fill(fields, { query: 'Draft ready', wait_ms: 2000 })).text;
  assert.deepEqual(JSON.parse(receipt), { status: 'verified', completed: 3, changed: 3, confirmed: true });
  await fill(fields, {}, /field 2.*stale/);
  compact = await tree();
  fields[1].ref = ref('Second');
  assert.equal(JSON.parse((await fill(fields)).text).changed, 0);
  for (const field of fields) assert.equal((await inspect(field.ref)).value, field.value);
  const invoke = (name, refusal) => bg('invoke', { ref: ref(name) }, refusal);
  await invoke('Show counts');
  assert.match(await tree(), /Counts 0 3/);
  pass('preflight all fields, verify Unicode once and return compact results without values');
  await fill([{ ...fields[0], value: 'race' }, fields[1], { ...fields[2], value: 'blocked' }], {}, /step 2.*1\/3.*Do not replay/);
  await fill(fields, {}, /Prior fill/);
  compact = await tree();
  assert.equal((await inspect(ref('Second'))).value, 'peer');
  assert.equal((await inspect(fields[2].ref)).value, 'done');
  await fill([fields[0], { ...fields[2], value: 'rewrite' }], {}, /confirmation.*field 1/);
  assert.equal((await inspect(fields[0].ref)).value, 'replaced');
  await fill([fields[0]], { query: 'Never here', wait_ms: 250 }, /confirmation.*1\/1.*timed out/);
  assert.equal((await inspect(fields[0].ref)).value, fields[0].value);
  pass('preserve a concurrent edit and stop on partial, reverted or unconfirmed fills');
  for (const label of ['Left', 'Left']) { await invoke(label); await tree(); }
  await invoke('Left', /No observed progress/);
  await invoke('Show counts');
  assert.match(await tree(), /Counts 2 7/);
  for (const label of ['Left', 'Right', 'Left', 'Right']) await invoke(label);
  await invoke('Left', /No observed progress/);
  await invoke('Show counts');
  assert.match(await tree(), /Counts 6 7/);
  for (let i = 0; i < 4; i++) await invoke('Progress');
  assert.match(await tree(), /Progress 4/);
  pass('stop repeated and alternating no-op clicks, allow repeated clicks with progress');
  await fill([{ ref: ref('First'), value: 'shift' }, { ref: ref('Second'), value: 'blocked' }], {}, /step 2.*stale/);
  compact = await tree();
  assert.equal((await inspect(ref('Second'))).value, 'peer');
  pass('verify a moved field by identity but require fresh geometry for another write');
  await tool('indicator', { action: 'stop' });
  await sleep(350);
  assert(!indicatorIsUp() && !indicatorMode());
  assert.equal(remaining().length, 0);
  await bg('tree', {}, /unknown browser session/);
  pass('stop and retire the isolated target');
  const cancelled = tool('background', { action: app, url: url + 'slow' }, /cancel|stopp|closed/i);
  const signal = await Promise.race([startedSlow.then(() => true), cancelled.then(() => false, () => false),
    new Promise(resolve => setTimeout(resolve, 25000, false).unref())]);
  assert(signal, 'the second, isolated navigation must start');
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }) + '\n');
  await cancelled;
  for (let attempt = 0; attempt < 60 && (indicatorIsUp() || remaining().length); attempt++) await sleep(100);
  assert(!indicatorIsUp() && !indicatorMode());
  assert.equal(remaining().length, 0);
  pass('cancel an in-flight browser navigation and verify profile cleanup');
  observer.stdin.end('stop\n');
  report.monitor = JSON.parse((await readings.next()).value);
  assert(report.monitor.samples > 100);
  assert.equal(report.monitor.clipboardChanges, 0, 'clipboard sequence changed during the test');
  assert.equal(report.monitor.foregroundChanges, 0, 'the foreground window changed during the test');
  pass('foreground window and clipboard sequence remain stable');
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  report.error = error.message;
  throw error;
} finally {
  save();
  requestIndicatorStop(owner);
  server.stdin.end();
  if (!observer.stdin.writableEnded) observer.stdin.end();
  http.closeAllConnections();
  http.close();
  if (server.exitCode === null) await new Promise(resolve => server.once('exit', resolve));
}
