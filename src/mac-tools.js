import { browserAgents, browserResult } from './mac-indicator.js';
import { describeLocal } from './mac-vision.js';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { MacTab } from './mac-tabs.js';
import { backgroundCli, browserOptions, checkFields, isTabStart } from './background.js';
import { browserLimit } from './browser-capacity.js';

const str={type:'string'}, num={type:'integer',minimum:0};
function tool(name,description,actions,extra={}){
  return {name,description,inputSchema:{type:'object',required:['action'],additionalProperties:false,
    properties:{action:{type:'string',enum:actions},session:str,...extra}}};
}
const browserFields={
  open:['url','engine','query','resource','compact','wait_ms'],chrome_tab:['url'],edge_tab:['url'],
  navigate:['url','query','compact'],tree:['query','offset','wait_ms','compact'],read:[],inspect:['ref'],capture:[],see:['question'],
  fill:['fields','query','wait_ms'],
  click:['ref'],drag:['frame','x','y','toX','toY'],invoke:['ref'],follow:['ref'],
  toggle:['ref'],expand:['ref'],collapse:['ref'],select:['ref','value'],
  scroll:['ref','value'],key:['ref','value'],set:['ref','value'],append:['ref','value'],
  capacity:['jobs','wait_ms','min_slots','resource'],sessions:[],close:[]
};
const resources=new Set();
export async function browserCapacity(input,signal){
  const {macCapacity}=await import('./mac-browser.js');
  return macCapacity(input.jobs,input,signal,key=>resources.has(key));
}
export const extraTools=[
  tool('session','Open an isolated session. Pass returned session to subsequent calls. Close to release resources.',['open','close']),
  tool('vision','model_test checks local vision using synthetic digits only. Other window operations require a bound inactive target. list returns window IDs. capture returns PNG and one-use frame. ocr reads one window. see asks a local model about a bound inactive window using question.',['status','model_test','list','capture','ocr','see'],{target:str,window:num,question:{...str,maxLength:2000}}),
  tool('input','Experimental. Use target + fresh capture frame, PNG pixel x,y and toX,toY for drag. Only one visible app window. Verify effect separately.',['status','click','drag','key'],{target:str,frame:str,x:num,y:num,toX:num,toY:num,key:{enum:['Up','Down','Left','Right','Space','Tab','Enter','Escape','PageUp','PageDown','Home','End'],type:'string'}}),
  tool('browser','Open disposable Chromium with url, optional engine, resource and wait_ms for room. chrome_tab/edge_tab require an explicitly shared origin. tree for refs, read for article, capture for PNG, see with question for local vision on a disposable page only. Isolated tree accepts compact. fill checks fields [{ref,value}], optional query + wait_ms. capacity accepts jobs, wait_ms, min_slots or resource. click with ref or frame+x+y. drag adds toX,toY. Close when done.',Object.keys(browserFields),{url:str,ref:str,value:str,query:str,question:{...str,maxLength:2000},offset:num,wait_ms:{type:'integer',minimum:1,maximum:10000},frame:str,x:num,y:num,toX:num,toY:num,engine:{type:'string',enum:['auto','chrome','edge','chromium']},resource:str,jobs:num,...browserOptions}),
];
const browsers=new Set();
const busy=new Set();
export async function exclusive(key,fn){
  if(busy.has(key))throw Error('Target busy in another session');
  busy.add(key);
  try{return await fn()}finally{busy.delete(key)}
}
function native(name,args,signal,body){
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const proc=execFile(fileURLToPath(new URL('../backends/macos/'+name,import.meta.url)),args.map(String),
      {signal,timeout:15000,maxBuffer:16*1024*1024},(err,out,stderr)=>{
        if(err)return reject(Error(stderr.trim()||err.message));
        try{resolve(JSON.parse(out))}catch{reject(Error('Invalid helper output'))}
      });
    proc.stdin.on('error',()=>{});
    proc.stdin.end(body?JSON.stringify(body):'');
  });
}
export function validate(name,a){
  const schema=extraTools.find(t=>t.name===name)?.inputSchema;
  if(!schema||!Object.hasOwn(a,'action'))throw Error('Expected action');
  const fields={
    input:{status:[],key:['target','frame','key'],click:['target','frame','x','y'],drag:['target','frame','x','y','toX','toY']},
    browser:browserFields,
    vision:{status:[],model_test:[],see:['target','window','question'],list:['target'],capture:['target','window'],ocr:['target','window']},
    session:{open:[],close:[]}
  }[name];
  if(!schema.properties.action.enum.includes(a.action))throw Error('Invalid action');
  if(a.action==='capacity'){
    const {session,...input}=a;
    backgroundCli(input);
  }
  if(a.action==='fill' && (a.query===undefined)!==(a.wait_ms===undefined))throw Error('Use query and wait_ms together');
  if(a.action==='open' && a.wait_ms!==undefined && (!Number.isInteger(a.wait_ms)||a.wait_ms<1||a.wait_ms>10000))
    throw Error('Use wait_ms from 1 to 10000');
  if(!['capacity','open'].includes(a.action) && a.wait_ms!==undefined && (!Number.isInteger(a.wait_ms)||a.wait_ms<1||a.wait_ms>10000||
      typeof a.query!=='string'||!a.query.trim()||a.query.length>100||a.offset!==undefined))
    throw Error('A label wait requires query and wait_ms from 1 to 10000 without offset');
  const allowed=name==='browser'&&a.action==='click'&&!Object.hasOwn(a,'ref')?['frame','x','y']:fields[a.action];
  for(const field of allowed)if(!['query','offset','wait_ms','engine','resource','jobs','compact','min_slots'].includes(field)&&!(a.action==='select'&&field==='value')&&!Object.hasOwn(a,field))throw Error('Missing '+field);
  for(const [k,v] of Object.entries(a)){
    if(!['action','session',...allowed].includes(k))throw Error('Unexpected '+k);
    if(k==='question' && (typeof v!=='string'||!v.trim()||v.length>2000))throw Error('Invalid question');
    const p=Object.hasOwn(schema.properties,k)&&schema.properties[k];
    if(k==='fields'){checkFields(v);continue}
    if(!p || (p.type==='integer'?(!Number.isSafeInteger(v)||v<0):typeof v!==p.type) || (p.enum&&!p.enum.includes(v)))throw Error('Unsupported parameter: '+k);
  }
}
export function boundWindows(binding,windows){
  if(!binding.window)return windows;
  const matches=windows.filter(w=>w.title===binding.window);
  if(matches.length!==1 || (binding.windowID!==undefined && binding.windowID!==matches[0].id))
    throw Error('Bound window is missing, ambiguous or replaced');
  binding.windowID=matches[0].id;
  return matches;
}

export function features(approve,check,slot=()=>undefined){
  let browser,frame;
  async function close(){
    frame=undefined;
    const current=browser;
    browser=undefined;
    if(current)try{await current.close()}finally{browsers.delete(current);resources.delete(current.resource)}
  }
  async function run(name,a,signal){
    validate(name,a);
    const {action,session,...args}=a;
    if(name==='browser'){
      if(action==='close'){await close();return {closed:true}}
      if(action==='capacity')return browserCapacity(a,signal);
      if(action==='sessions')return {active:browsers.size,limit:browserLimit(),current:!!browser,agents:browserAgents()};
      const opening=action==='open'||isTabStart(action);
      if(opening){
        if(browser)throw Error('Close current browser first');
        const {MacBrowser}=await import('./mac-browser.js');
        if(a.wait_ms!==undefined){
          const started=performance.now();
          await browserCapacity({jobs:1,wait_ms:a.wait_ms,resource:a.resource},signal);
          signal.throwIfAborted();
          args.wait_ms=Math.floor(a.wait_ms-(performance.now()-started));
          if(args.wait_ms<1)delete args.wait_ms;
        }
        if(browsers.size>=browserLimit())throw Error('Browser capacity reached');
        if(a.resource!==undefined){
          if(!/^[a-zA-Z0-9._:-]{1,100}$/.test(a.resource))throw Error('Invalid resource key');
          if(resources.has(a.resource))throw Error('Browser resource already reserved');
          resources.add(a.resource);
        }
        browser=isTabStart(action)?new MacTab(action,a.url):new MacBrowser();
        browser.resource=a.resource;
        browser.engine=a.engine||'auto';
        browsers.add(browser);
      }
      if(!browser)throw Error('Open browser first');
      if(browser instanceof MacTab && (a.wait_ms!==undefined || a.compact!==undefined || action==='fill'))
        throw Error('Label waits, compact and fill require an isolated browser');
      let indicatorPID;
      try{
        if(browser instanceof MacTab){
          if(action==='see')throw Error('Local vision is limited to isolated browsers');
          indicatorPID=await approve('tab',-1,['Shared tab',action,browser.origin]);
        }else{
          const url=a.url?new URL(a.url):null;
          if(url&&(!['https:','http:'].includes(url.protocol)||url.username||url.password))throw Error('Invalid URL');
          indicatorPID=await approve('browser',0,[browser.engine,action,url?.origin||browser.label(a.ref)]);
        }
        signal.throwIfAborted();
        browser.displaySlot=slot();
        if(action==='see'){
          const {answer,found,screen_box,screen_point}=await describeLocal(a.question,async signal=>{
            const {png}=await browser.run({action:'capture',signal});
            return {png,width:1280,height:800,x:0,y:0};
          },signal);
          browserResult(indicatorPID,true);
          return {answer,found,browser_box:screen_box,browser_point:screen_point};
        }
        const result=await browser.run({action,...args,signal,indicatorPID});
        browserResult(indicatorPID,true);
        return result;
      }catch(err){
        browserResult(indicatorPID,false);
        if(opening||signal.aborted||browser?.closed)await close();
        throw err;
      }
    }
    if(name==='vision' && action==='model_test'){
      let digits;
      const result=await describeLocal('Read the four digits. Return only these digits in the answer field.',async signal=>{
        const image=await native('vision',['model-test'],signal);
        digits=image.digits;
        return image;
      },signal);
      if(!/^\d{4}$/.test(digits)||result.answer.trim()!==digits)throw Error('Local vision did not recognize the synthetic code');
      return {verified:true,model:'opencode-vision',digits};
    }
    if(action==='status')return native(name,name==='vision'?['status']:['--status'],signal);
    const b=await check(a.target);
    const windows=async signal=>{
      const list=await native('vision',['list',b.pid],signal);
      await check(a.target);
      return boundWindows(b,list.windows);
    };
    const recheck=async(w,signal)=>{
      const current=(await windows(signal)).find(row=>row.id===w.id);
      if(!current||Object.keys(w).some(k=>current[k]!==w[k]))throw Error('Window changed during operation');
    };
    if(name==='vision'){
      const list={windows:await windows(signal)};
      if(action==='list')return list;
      const w=list.windows.find(x=>x.id===a.window);
      if(!w)throw Error('Expected a current window ID from list');
      frame=undefined;
      if(action==='see'){
        const {answer,found,screen_box,screen_point}=await describeLocal(a.question,async signal=>{
          await recheck(w,signal);
          const image=await native('vision',['capture',b.pid,w.id],signal);
          await recheck(w,signal);
          if(!image.bounds||Object.keys(w).some(k=>w[k]!==image.bounds[k])||!image.png)throw Error('Window changed during local vision');
          return {...image,x:0,y:0};
        },signal);
        await recheck(w,signal);
        return {answer,found,window_box:screen_box,window_point:screen_point};
      }
      const result=await native('vision',[action,b.pid,w.id],signal);
      await recheck(w,signal);
      if(action==='ocr')return result;
      const {png,width,height,bounds,...meta}=result;
      if(!bounds||Object.keys(w).some(k=>w[k]!==bounds[k]))throw Error('Window changed during capture');
      if(!png||!width||!height)throw Error('Invalid image');
      frame={id:randomUUID(),target:b.target,w,width,height,time:Date.now()};
      return {png,frame:frame.id,width,height,...meta};
    }
    return exclusive('pid:'+b.pid,async()=>{
      const f=frame;
      frame=undefined;
      if(!f||f.id!==a.frame||f.target!==b.target||Date.now()-f.time>30000)throw Error('Capture a fresh frame');
      await check(a.target,true);
      const {w,width,height}=f;
      if(!w.title)throw Error('Window title required');
      const point=(x,y)=>{
        if(!Number.isInteger(x)||!Number.isInteger(y)||x>=width||y>=height)throw Error('Outside PNG');
        return [Math.floor(x*w.width/width),Math.floor(y*w.height/height)];
      };
      const body={pid:b.pid,action,window:w.id,title:w.title,x:w.x,y:w.y,width:w.width,height:w.height};
      if(action==='key'){
        if(!a.key)throw Error('Key required');
        body.key=a.key;
      }else{
        [body.px,body.py]=point(a.x,a.y);
        if(action==='drag')[body.toX,body.toY]=point(a.toX,a.toY);
      }
      await approve('desktop',b.pid,[b.name,action,a.key||[a.x,a.y,a.toX,a.toY],w.title]);
      await check(a.target,true);
      await recheck(w,signal);
      if(Date.now()-f.time>75000)throw Error('Expired frame');
      const result=await native('input',[],signal,body);
      if(result.before!==result.after)throw Error('Active app changed. Inspect before retrying.');
      await check(a.target,true);
      return result;
    });
  }
  return {run,close,get canReview(){return !!browser?.started&&!browser.closed}};
}
