const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const html=fs.readFileSync(require.resolve('../public/index.html'),'utf8');
const noop=()=>{},tick=()=>new Promise(r=>setImmediate(r));
function load(names,c={}){
 c.window=c;vm.createContext(c);
 for(const name of names.split(' ')){
  const a=html.indexOf('function '+name+'('),b=html.indexOf('\nfunction ',a+1);
  assert(a>0&&b>a,name);
  vm.runInContext(html.slice(a,b),c);
 }
 return c;
}
describe('field reliability',()=>{
 it('uses local December 28 even when UTC has moved to the 29th',()=>{
  const c=load('localDay');
  assert.equal(c.localDay({getFullYear:()=>2026,getMonth:()=>11,getDate:()=>28}),'2026-12-28');
  assert.equal(c.localDay({getFullYear:()=>2027,getMonth:()=>0,getDate:()=>2}),'2027-01-02');
 });
 it('subtracts positive or negative credit inputs once and balances cents',()=>{
  const c=load('signedInvoiceAmount validateProjectInvoiceItems');
  for(const input of [125,-125]){
   const amount=c.signedInvoiceAmount(input,true);
   assert.equal(c.validateProjectInvoiceItems([{desc:'Work',amount:1400.55},{desc:'Credit',amount,isCredit:true}],null).amount,1275.55);
  }
 });
 it('counts converted jobs once at their current approved value',()=>{
  const c=load('projectContractSummary');
  const result=c.projectContractSummary([{clientTotal:10500,estimateTotal:10000},{estimateTotal:450},{budget:200}]);
  assert.equal(result.total,10950);assert.equal(result.count,2);
 });
 it('drains rapid taps in order, including a reopened item',async()=>{
  const p={id:'p',punchList:['A','B','C'].map(text=>({text,done:false}))};let writes=0,active=0;
  const c=load('togglePunch',{gpr:()=>p,projects:[p],punchGeneration:1,punchPending:0,punchQueue:Promise.resolve(),T:noop,setSS:noop,
   saveP:async job=>{assert.equal(++active,1);const copy=JSON.stringify(job);await tick();Object.assign(job,JSON.parse(copy));active--;writes++;}});
  for(const i of [0,1,2,0])c.togglePunch(i);
  await c.punchQueue;assert.equal(writes,4);assert.equal(c.punchPending,0);assert.deepEqual(p.punchList.map(x=>x.done),[false,true,true]);
 });
 it('isolates slow estimate refreshes and ignores reads started before an edit',async()=>{
  const requests={projects:[],estimates:[]};
  const c=load('startSync',{CD_USE_POSTGRES:true,currentUser:{uid:'u'},syncEpoch:0,punchPending:0,pendingRecordSaves:0,mainTabMode:'work',
   unsubProjects:null,unsubEstimates:null,setInterval:fn=>{c.poll=fn;},setTimeout:noop,clearTimeout:noop,clearInterval:noop,addEventListener:noop,removeEventListener:noop,
   AbortController,renderAll:noop,setSS:noop,rememberProjectSnapshot:p=>p,rememberRecordSnapshot:e=>e,maybeStartGettingStarted:noop,
   pgFetchJson:path=>new Promise(resolve=>requests[path.split('/').pop()].push(resolve))});
  c.startSync();requests.projects[0]({documents:[{id:'current'}]});await tick();
  assert.equal(c.projects[0].id,'current');c.poll();c.poll();
  assert.equal(requests.projects.length,2);assert.equal(requests.estimates.length,1);
  c.syncEpoch++;requests.projects[1]({documents:[{id:'obsolete'}]});await tick();
  assert.equal(c.projects[0].id,'current');c.unsubProjects();
 });
 it('keeps a failed log draft for retry including its original attachment selection',async()=>{
  const job={id:'one'},fields={logWork:{value:'Trim'},logPhoto:{files:[]}},note={};
  const form={dataset:{entry:'e1'},querySelector:s=>s==='[role=status]'?note:fields[s.slice(1)]||{value:''},querySelectorAll:()=>[]};
  const c=load('logKey addLog',{projects:[job],currentUser:{uid:'u'},logDrafts:new Map(),gpr:()=>job,punchPending:0,T:noop,retryRefresh:null,
   document:{getElementById:()=>form},saveP:async p=>{p.dailyLogs=[];throw Error('Conflict');}});
  await c.addLog();assert.equal(c.logDrafts.get(c.logKey('one')),form);assert.equal(fields.logWork.value,'Trim');assert.match(note.textContent,/retry/);assert(!form.dataset.saving);
 });
 it('reports unreadable attachments instead of hanging',async()=>{
  const c=load('readAttachment',{FileReader:class{readAsDataURL(){this.onerror();}},setTimeout,clearTimeout});
  await assert.rejects(c.readAttachment({name:'roof.jpg'},noop),/roof.jpg/);
 });
});
describe('record list transfer',()=>{
 it('returns compressed lists, skips unchanged data and delivers fresh changes',async()=>{
  const app=require('express')();
  let rows=[{legacy_id:'x',legacy_payload:{notes:'project '.repeat(8000)}}];
  const ctx={process:{env:{}},module:{exports:{}},console,require(name){
   if(name.startsWith('node:'))return require(name);
   return {getPool:()=>({query:async()=>({rows})}),requireAppUser:(_q,_r,next)=>next(),
     requireCompany(req,_r,next){req.cdCompany={id:'demo',legacy_owner_uid:'qa'};next();},
     installPublicPortalRoutes:noop,installShareRoutes:noop,installSupportRoutes:noop,installIdentityRoutes:noop,
     installBatchRoutes:noop,platformAdmin:noop};
  }};
  vm.runInNewContext(fs.readFileSync(require.resolve('../lib/dataApi'),'utf8'),ctx);
  ctx.module.exports.installDataRoutes(app);
  const server=app.listen(0,'127.0.0.1');
  await require('node:events').once(server,'listening');
  try{
   const url='http://127.0.0.1:'+server.address().port+'/api/data/estimates';
   const headers={'X-CD-Sync':'1'};
   const first=await fetch(url,{headers});
   assert.equal(first.headers.get('content-encoding'),'gzip');
   const data=await first.json();
   assert.equal(data.documents[0].notes.length,64000);
   assert.ok(Number(first.headers.get('content-length'))<64000);
   headers['X-CD-Revision']=data.revision;
   const same=await fetch(url,{headers});assert.deepEqual(await same.json(),{ok:true,unchanged:true});
   rows[0].legacy_payload.notes='changed';
   assert.equal((await (await fetch(url,{headers})).json()).documents[0].notes,'changed');
   assert.equal((await (await fetch(url)).json()).documents[0].notes,'changed');
   const logo='abcdefgh'.repeat(500);
   rows=[logo,logo,'different',logo].map((logoData,i)=>({legacy_id:'row'+i,legacy_payload:{logoData}}));
   const packed=await (await fetch(url,{headers:{'X-CD-Sync':'2'}})).json();
   assert.equal(packed.documents[1].logoData,undefined);
   load('restoreListLogos').restoreListLogos(packed);
   const full=await (await fetch(url,{headers:{'X-CD-Sync':'1'}})).json();
   assert.deepEqual(packed.documents,full.documents);
   assert.equal(rows[1].legacy_payload.logoData,logo);
  }finally{server.close();}
 });
});
