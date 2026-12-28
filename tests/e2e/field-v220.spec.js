const {test,expect}=require('@playwright/test'),fs=require('fs'),path=require('path');
const F=require('../../public/financial-rules'),{applyRecordPatch}=require('../../lib/recordPatch');
const {projection,applyPortalAction}=require('../../lib/publicPortalApi');
const root=path.join(__dirname,'../../public');
function dataset(){return{projects:{qa:{id:'qa',client:'Bellevue QA',type:'Addition',jobNum:'JOB01122',address:'123 Bellevue Drive',pm:'QA Manager',poNum:'PO-TEST',userId:'cd_qa',ownerUid:'cd_qa',budget:10000,clientTotal:12500,spent:0,status:'Planning',scopeItems:[],choices:[],costs:[],changeOrders:[],paymentMilestones:[{id:'deposit',name:'Deposit',amount:5000,paid:false}],punchList:[],notesLog:[],dailyLogs:[]}},estimates:{},settings:{companyName:'QA Contractor',companyPhone:'4345550100',companyEmail:'qa@example.invalid',gettingStartedVersion:1,team:[],nextJobNum:2,nextEstNum:2},writes:0};}
async function fixture(page,data){
 await page.context().route('https://cd-qa.invalid/**',async route=>{
  const req=route.request(),u=new URL(req.url()),url=u.pathname;let out={},status=200;
  if(!url.startsWith('/api/')){const file=path.join(root,url==='/'?'index.html':url);return route.fulfill({status:200,body:fs.readFileSync(file),contentType:url.endsWith('.js')?'application/javascript':'text/html'});}
  const profile={id:'cd_qa',uid:'cd_qa',name:'QA Owner',email:'qa@example.invalid',plan:data.plan||'paid',trialEnd:Date.now()+86400000,agreedToTerms:true};
  if(data.rejectSave&&req.method()==='PATCH'&&url==='/api/data/projects/qa')return route.abort('internetdisconnected');if(url==='/api/auth/session')out={user:profile};
  else if(url==='/api/data/session')out={session:{companyId:'company',workspaceOwnerUid:'cd_qa',role:'owner',status:'active'}};
  else if(url==='/api/data/identity/self')out={document:profile};
  else if(url==='/api/data/identity/invitation')out={document:null};
  else if(url.includes('/support/settings'))out={document:data.settings,documents:[{id:'cd_qa',...data.settings}]};
  else if(url.includes('/support/userProfiles'))out={document:profile,documents:[profile]};
  else if(url.includes('/support/'))out={documents:[],id:'notification',document:{}};
  else if(url==='/api/data/share'){
    const b=req.postDataJSON(),params=new URLSearchParams({[b.mode]:b.id,token:'qa'});
    for(const [k,v] of Object.entries(b.scope||{}))if(['ms','scope','scopes'].includes(k))params.set(k,String(v));
    out={query:params.toString()};
  }
  else if(url==='/api/estimate'&&data.onEstimate)out=await data.onEstimate(req.postDataJSON());
  else if(url.startsWith('/api/public/actions/projects/')){
    const project=data.projects[url.split('/').at(-1)];
    try{applyPortalAction(project,{mode:'portal'},req.postDataJSON());out={document:projection(project,'projects','portal',{})};}
    catch(err){status=409;out={error:err.message};}
  }
  else if(url.startsWith('/api/public/records/projects/')){
    const project=data.projects[url.split('/').at(-1)],mode=u.searchParams.get('mode');
    out={document:mode==='invoice'?projection(project,'projects',mode,{ms:u.searchParams.get('ms')}):projection(project,'projects',mode,{})};
  }
  else if(url.match(/^\/api\/data\/(projects|estimates)/)){
    const [,kind,id]=url.match(/^\/api\/data\/(projects|estimates)(?:\/([^/]+))?/),store=data[kind];
    if(req.method()==='GET')out=id?{document:store[id]}:{documents:Object.values(store)};
    else{await new Promise(r=>setTimeout(r,100));data.writes++;const body=req.postDataJSON();try{const prior=store[id]||{};let doc=req.method()==='PATCH'?applyRecordPatch(prior,body.patch,body.expected):body;F.validate(kind,doc,prior);if(kind==='projects')F.reconcileApprovals(doc,prior);store[id]=JSON.parse(JSON.stringify(doc));out={document:store[id]};}catch(e){status=400;out={error:e.message};}}
  }else out={ok:true};
  return route.fulfill({status,json:{ok:status===200,...out}});
 });
 await page.goto('https://cd-qa.invalid/');await expect(page.locator('#cards')).toContainText('Bellevue QA');
}
test.use({viewport:{width:390,height:844},isMobile:true,hasTouch:true,deviceScaleFactor:2,timezoneId:'America/New_York',serviceWorkers:'block'});
async function section(page,label){
 await page.locator('#projectSectionSelect').selectOption({label});
}
test('trial onboarding pauses and resumes at the right step',async({page})=>{
 const d=dataset();d.plan='trial';delete d.settings.gettingStartedVersion;
 await fixture(page,d);await page.locator('#gettingStartedNext').tap();
 const step=await page.locator('#gettingStartedTitle').innerText();
 await page.getByText('Do this later').tap();await page.locator('#gettingStartedResume').tap();
 await expect(page.locator('#gettingStartedTitle')).toHaveText(step);
});
test('mobile lost connection, retained text, retry and reload',async({page})=>{
 const d=dataset();await fixture(page,d);await page.locator('#cards .card').tap();await section(page,'Daily Log');
 await page.locator('#logWork').fill('Deck finished');await section(page,'Notes');await section(page,'Daily Log');
 await expect(page.locator('#logWork')).toHaveValue('Deck finished');
 d.rejectSave=true;await page.getByText('+ Save Log').tap();
 await expect(page.locator('#dailyDraft [role=status]')).toContainText('Draft kept');
 await expect(page.locator('#logWork')).toHaveValue('Deck finished');
 d.rejectSave=false;await page.getByText('+ Save Log').tap();
 await expect.poll(()=>d.projects.qa.dailyLogs.length).toBe(1);
 await expect(page.locator('#logWork')).toHaveValue('');
 await page.reload();await page.locator('#cards .card').tap();await section(page,'Daily Log');
 await expect(page.locator('#tabBody')).toContainText('Deck finished');expect(d.projects.qa.dailyLogs.length).toBe(1);
});
test('rapid checklist taps survive reload',async({page})=>{
 const d=dataset();d.projects.qa.punchList=['trim','paint','door'].map(text=>({text,done:false}));
 await fixture(page,d);await page.locator('#cards .card').tap();await section(page,'Punch List');
 await page.locator('.punch-cb').evaluateAll(nodes=>[0,1,2,0].forEach(i=>nodes[i].click()));
 await expect.poll(()=>d.projects.qa.punchList.map(p=>p.done)).toEqual([false,true,true]);
 await page.reload();await page.locator('#cards .card').tap();await section(page,'Punch List');
 await expect(page.locator('.punch-cb[aria-checked=true]')).toHaveCount(2);
});
test('unreadable photo is removable without losing log text',async({page})=>{
 const d=dataset();await fixture(page,d);await page.locator('#cards .card').tap();await section(page,'Daily Log');
 await page.locator('#logWork').fill('Photo report');
 await page.locator('#logPhoto').setInputFiles({name:'bad.jpg',mimeType:'image/jpeg',buffer:Buffer.from('broken')});
 await page.getByText('+ Save Log').tap();await expect(page.locator('#dailyDraft [role=status]')).toContainText('bad.jpg');
 await page.getByText('Remove bad.jpg').tap();await expect(page.locator('#logWork')).toHaveValue('Photo report');
 await page.getByText('+ Save Log').tap();await expect.poll(()=>d.projects.qa.dailyLogs.length).toBe(1);
});
test('mobile positive credit, negative credit and alert navigation',async({page})=>{
 const d=dataset();Object.assign(d.projects.qa.paymentMilestones[0],{dueDate:'2020-01-01'});d.projects.qa.paymentMilestones.push({name:'Credit',amount:-100,paid:false,dueDate:'2020-01-01'});
 await fixture(page,d);await page.locator('#navDashboard').tap();await page.getByText(/1 payment milestone overdue/).tap();await page.locator('[data-alert-job]').tap();
 await page.getByText('+ Create line-item invoice').tap();const fields=page.locator('#projectInvoiceItems input[type=number]');
 await fields.first().fill('1400.55');await page.locator('#projectInvoiceEditor').getByText('+ Add line item').tap();
 await page.locator('#projectInvoiceItems input[type=checkbox]').last().check();
 for(const v of ['125','-125']){await fields.last().fill(v);await expect(page.locator('#projectInvoiceTotal')).toContainText('1,275.55');}
});
