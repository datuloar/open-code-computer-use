import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { macCapacity, MacBrowser } from '../src/mac-browser.js';
import { BrowserReviewError } from '../src/tool-error.js';
import { waitForMacBrowser } from './mac-browser-ready.mjs';

process.env.OPENCODE_CU_PREVIEW = 'off';
const local = createServer((req,res) => {
  res.setHeader('Content-Type','text/html; charset=UTF-8');
  res.end(req.url === '/done' ? '<title>Second page</title>' :
    '<!doctype html><title>Local probe</title><input aria-label="Example"><input aria-label="Category">' +
    '<button onclick="document.title=document.querySelector(\'input\').value">Save</button>' +
    '<button onclick="document.querySelector(\'input[readonly]\').value++">Idle</button><input readonly aria-label="Clicks" value="0">');
});
local.listen(0,'127.0.0.1');
await once(local,'listening');
const url = 'http://127.0.0.1:' + local.address().port;
const browser = new MacBrowser();
const run = (action,args={}) => browser.run({action,...args});
try {
  await waitForMacBrowser();
  const capacity = await macCapacity(1, { jobs: 1, wait_ms: 10000 });
  assert.equal(capacity.recommended, 1);
  console.time('First disposable Mac browser');
  const {text} = await run('open',{url,wait_ms:10000});
  console.timeEnd('First disposable Mac browser');
  const field = text.match(/\[([^\]]+)\] \w+ "Example"/)[1];
  const button = text.match(/\[([^\]]+)\] Button "Save"/)[1];
  assert.equal(JSON.parse((await run('inspect',{ref:field})).text).value,'');
  assert.match((await run('set',{ref:field,value:'Проверка'})).text,/VERIFIED/);
  const short = (await run('tree',{compact:true})).text;
  assert(!short.includes(' @') && short.includes(field));
  const category = short.match(/\[([^\]]+)\] Edit "Category"/)[1];
  const fields = [{ref:field,value:'Проверка'},{ref:category,value:'Draft'}];
  const filled = await run('fill',{fields,query:'Save',wait_ms:3000});
  assert.deepEqual(JSON.parse(filled.text),{status:'verified',completed:2,changed:1,confirmed:true});
  const idle = short.match(/\[([^\]]+)\] Button "Idle"/)[1];
  const counter = short.match(/\[([^\]]+)\] Edit "Clicks"/)[1];
  for(let i=0;i<2;i++)await run('click',{ref:idle});
  await assert.rejects(run('click',{ref:idle}),BrowserReviewError);
  assert.equal(JSON.parse((await run('inspect',{ref:counter})).text).value,'2');
  console.log('PASS capacity, compact form verification and repeated click prevention');
  await run('click',{ref:button});
  assert.match((await run('tree')).text,/TREE Проверка/);
  assert.match((await run('navigate',{url:url+'/done'})).text,/Second page/);
  await assert.rejects(run('click',{ref:button}),/stale/);
  await assert.rejects(run('navigate',{url:'file:///test'}),/HTTP/);
  const profile = browser.session.pipe.profile;
  await assert.rejects(run('tree',{signal:AbortSignal.abort()}),/abort/i);
  assert(!existsSync(profile));
  console.log('PASS local browser open, set, click, tree, navigation, stale references, abort, profile removal');
} finally {
  await browser.close();
  local.closeAllConnections();
  local.close();
}
