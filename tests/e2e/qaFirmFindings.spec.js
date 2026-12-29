const {test,expect}=require('@playwright/test'),fs=require('fs'),path=require('path');
const F=require('../../public/financial-rules'),{applyRecordPatch}=require('../../lib/recordPatch');
const {projection,applyPortalAction}=require('../../lib/publicPortalApi');
const root=path.join(__dirname,'../../public');
function dataset(){return{projects:{qa:{id:'qa',client:'Bellevue QA',type:'Addition',jobNum:'JOB01122',address:'123 Bellevue Drive',pm:'QA Manager',poNum:'PO-TEST',userId:'cd_qa',ownerUid:'cd_qa',budget:10000,clientTotal:12500,spent:0,status:'Planning',scopeItems:[],choices:[],costs:[],changeOrders:[],paymentMilestones:[{id:'deposit',name:'Deposit',amount:5000,paid:false}],punchList:[],notesLog:[],dailyLogs:[]}},estimates:{},settings:{companyName:'QA Contractor',companyPhone:'4345550100',companyEmail:'qa@example.invalid',gettingStartedVersion:1,team:[],nextJobNum:2,nextEstNum:2},writes:0};}
async function fixture(page,data){
 await page.context().route('https://cd-qa.invalid/**',async route=>{
  const req=route.request(),u=new URL(req.url()),url=u.pathname;let out={},status=200;
  if(!url.startsWith('/api/')){const file=path.join(root,url==='/'?'index.html':url);return route.fulfill({status:200,body:fs.readFileSync(file),contentType:url.endsWith('.js')?'application/javascript':'text/html'});}
  const profile={id:'cd_qa',uid:'cd_qa',name:'QA Owner',email:'qa@example.invalid',plan:'paid',agreedToTerms:true};
  if(data.access==='expired')Object.assign(profile,{plan:'trial',trialEnd:Date.now()-86400000});
  if(data.access==='revoked')profile.status='revoked';
  if(data.access==='offline'&&url==='/api/data/identity/self')return route.fulfill({status:503,json:{error:'Temporarily offline'}});
  if(url==='/api/auth/session')out={user:profile};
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
 await page.goto('https://cd-qa.invalid/');if(data.access)return;await expect(page.locator('#cards')).toContainText('Bellevue QA');
}
for(const width of [390,1280]){
 test('financial workflow, repeated taps, and invoice navigation at '+width+'px',async({page})=>{
  await page.setViewportSize({width,height:844});const data=dataset();const errors=[];page.on('pageerror',e=>errors.push(e.message));await fixture(page,data);
  await page.locator('#searchInput').fill('JOB01122');await expect(page.locator('#cards .card')).toHaveCount(1);await page.locator('#searchInput').fill('Bellevue');await expect(page.locator('#cards .card')).toHaveCount(1);await page.locator('#cards .card').click();
  await page.getByRole('button',{name:'+ Add Scope Item',exact:false}).count().then(async n=>{if(n)await page.getByRole('button',{name:'+ Add Scope Item',exact:false}).click();else await page.evaluate(()=>showForm('scopeForm'));});
  await page.locator('#siSel').selectOption('__c__');await page.locator('#siCustom').fill('Demo');await page.locator('#siBud').fill('10000');await page.locator('#siAct').fill('1400');
  await page.evaluate(()=>{var b=document.querySelector('#scopeForm button[onclick="addScopeItem()"]');b.click();b.click();});
  await expect.poll(()=>data.projects.qa.scopeItems.length).toBe(1);await expect.poll(()=>data.projects.qa.spent).toBe(1400);expect(data.projects.qa.costs.length).toBe(1);await expect(page.locator('#tabBody')).toContainText('1,400');
  await page.evaluate(()=>{currentTab='payments';renderTabBody(gpr());});await expect(page.locator('#tabBody')).toContainText('12,500.00');await expect(page.locator('#tabBody')).toContainText('differs from the contract');
  await page.getByRole('button',{name:'Mark Paid'}).click();await expect(page.locator('#tabBody')).toContainText('PAID');expect(data.projects.qa.paymentMilestones[0].paid).toBe(true);
  await page.getByRole('button',{name:'Preview',exact:true}).click();await expect(page.locator('#invoicePreviewDialog')).toBeVisible();await expect(page.frameLocator('#invoicePreviewDialog iframe').locator('#invoiceWrapper')).toContainText('$0.00');await page.getByRole('button',{name:'Back to project'}).click();await expect(page.locator('#invoicePreviewDialog')).toHaveCount(0);await expect(page.locator('#detailPage')).toHaveClass(/show/);
  await page.evaluate(()=>{currentTab='change-orders';renderTabBody(gpr());showForm('coForm');});await page.locator('#coTitle').fill('Extra work');await page.locator('#coBudget').fill('1500');await page.locator('#coFinalOverride').check();await page.locator('#coStatus').selectOption('Approved');await page.locator('#coForm button[onclick="addCO()"]').click();await expect.poll(()=>data.projects.qa.clientTotal).toBe(14000);expect(data.projects.qa.budget).toBe(11500);expect(data.projects.qa.paymentMilestones.length).toBe(2);
  await page.reload();await page.locator('#cards .card').click();expect(await page.evaluate(()=>gpr().clientTotal)).toBe(14000);expect(await page.evaluate(()=>gpr().spent)).toBe(1400);expect(errors).toEqual([]);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 });
}
test('Preview opens the selected milestone with its own balance and due date',async({page})=>{
 const data=dataset(),milestones=data.projects.qa.paymentMilestones;
 milestones[0].paid=true;
 milestones.push({id:'progress',name:'Progress Payment',amount:5500,dueDate:'2026-12-15',paid:false},
   {id:'final',name:'Final Payment',amount:2000,paid:false});
 const before=JSON.stringify(milestones);
 await page.setViewportSize({width:390,height:844});
 await fixture(page,data);
 await page.locator('#cards .card').click();
 await page.getByRole('combobox',{name:'Project section'}).selectOption({label:'Payments'});
 const invoice=page.frameLocator('#invoicePreviewDialog iframe').locator('#invoiceWrapper');
 for(const [name,number,balance,due] of [['Progress Payment','2','$5,500.00','Dec 15, 2026'],['Final Payment','3','$2,000.00',null],['Deposit','1','$0.00',null],['Progress Payment','2','$5,500.00','Dec 15, 2026']]){
   await page.locator('#tabBody .item-card').filter({hasText:name}).getByRole('button',{name:'Preview',exact:true}).click();
   await expect(invoice).toContainText('INV-JOB01122-'+number);
   await expect(invoice).toContainText(name);
   await expect(invoice).toContainText(balance);
   if(due)await expect(invoice).toContainText(due);
   await page.getByRole('button',{name:'Back to project'}).click();
 }
 expect(JSON.stringify(milestones)).toBe(before);
 expect(data.writes).toBe(0);
});
test('required fields, invalid input, paid preview and support tools for ordinary owners',async({page})=>{
 const data=dataset();await fixture(page,data);await page.evaluate(()=>openAdd());await page.locator('#addPage button').filter({hasText:'Save'}).click();await expect(page.locator('#fClientError')).toContainText('required');await page.locator('#fClient').fill('New client');await page.locator('#fType').fill('Garage');await page.locator('#fClientEmail').fill('not-an-email');await page.locator('#addPage button').filter({hasText:'Save'}).click();await expect(page.locator('#fClientEmailError')).toContainText('valid email');expect(data.writes).toBe(0);
 await page.evaluate(()=>{closePage('addPage');openSettings();});await expect(page.locator('#settingsDiagnostics')).toBeHidden();await expect(page.locator('#adminCardPhase')).toBeHidden();await expect(page.locator('#adminCardTag')).toBeHidden();
});
test('estimate, explicit credit, project conversion, itemized invoice, and paid reload',async({page})=>{
 const data=dataset();await fixture(page,data);await page.evaluate(()=>openNewEstimate());await page.locator('#efClient').fill('Workflow QA');await page.locator('#efType').fill('Garage');await page.locator('#efProjectClass').selectOption('residential');await page.locator('#efTax').fill('5.3');await page.evaluate(()=>window.saveEstimate());await expect.poll(()=>Object.keys(data.estimates).length).toBe(1);const id=Object.keys(data.estimates)[0];await page.evaluate(id=>openEstDetail(id),id);
 await page.evaluate(()=>openAddLineItem());await page.locator('#liDesc').fill('Materials and installation labor');await page.locator('#liUnitCost').fill('-500');await page.locator('#liMarkup').fill('-200');await page.locator('#addLineItemModal button[onclick="saveLineItem()"]').click();await expect(page.locator('#liUnitCostError')).toContainText('at least 0');expect(data.estimates[id].lineItems.length).toBe(0);
 await page.locator('#liUnitCost').fill('1000');await page.locator('#liMarkup').fill('20');await page.locator('#addLineItemModal button[onclick="saveLineItem()"]').click();await expect.poll(()=>data.estimates[id].lineItems.length).toBe(1);await expect(page.locator('#addLineItemModal')).not.toHaveClass(/show/);
 await page.evaluate(()=>openAddLineItem());await page.locator('#liDesc').fill('Client credit');await page.locator('#liCredit').check();await page.locator('#liUnitCost').fill('-50');await page.locator('#liMarkup').fill('0');await page.locator('#addLineItemModal button[onclick="saveLineItem()"]').click();await expect.poll(()=>data.estimates[id].lineItems.length).toBe(2);await expect(page.locator('#addLineItemModal')).not.toHaveClass(/show/);expect(data.estimates[id].lineItems[1].isCredit).toBe(true);
 expect(await page.evaluate(()=>calcEstimate(ger()).grandTotal)).toBe(1210.95);expect(await page.evaluate(()=>getCanonicalCustomerScope(ger()).workIncluded.join(' '))).toContain('labor');
 page.on('dialog',d=>d.accept());await page.evaluate(()=>convertToProject());const projectId='project-from-'+id;await expect.poll(()=>!!data.projects[projectId]).toBe(true);await page.evaluate(id=>openDetail(id),projectId);expect(data.projects[projectId].budget).toBe(1000);expect(data.projects[projectId].clientTotal).toBe(1210.95);
 await page.evaluate(()=>{currentTab='payments';renderTabBody(gpr());openProjectInvoiceItems(-1);});await page.evaluate(()=>importProjectInvoiceEstimate());await expect(page.locator('#projectInvoiceTotal')).toContainText('1,210.95');await page.evaluate(()=>saveProjectInvoiceItems());await expect.poll(()=>data.projects[projectId].paymentMilestones.length).toBe(1);expect(data.projects[projectId].paymentMilestones[0].lineItems.length).toBe(3);
 await page.getByRole('button',{name:'Mark Paid'}).click();await expect.poll(()=>data.projects[projectId].paymentMilestones[0].paid).toBe(true);await page.reload();await expect(page.locator('#cards')).toContainText('Workflow QA');await page.evaluate(id=>openDetail(id),projectId);await page.evaluate(()=>{currentTab='payments';renderTabBody(gpr());});await expect(page.locator('#tabBody')).toContainText('PAID');expect(data.projects[projectId].spent).toBe(0);
});

test('new change orders isolate scope, add markup once and carry the same price through signing and payments',async({page,context})=>{
 const data=dataset(),calls=[];
 data.settings.aiProfile={markup:40,laborRate:85};
 data.projects.qa.clientEmail='customer@example.invalid';
 data.onEstimate=async payload=>{
   calls.push(payload);
   if(payload.mode==='change-order-intake'){
     return payload.title==='Add a set of shelves'&&!payload.questionContext.history.length
       ?{action:'questions',questions:['How many shelves?']}:{action:'ready'};
   }
   const shelves=payload.title==='Add a set of shelves';
   const item={category:'Materials',desc:shelves?'Shelf brackets':'New exterior casing',qty:1,unit:'LS',unitCost:100,total:100,markup:40};
   return {title:payload.title,description:payload.description,lineItems:[item],baseCost:100,markupPct:40,markupAmount:40,finalTotal:140,clientTotal:140,budgetImpact:140};
 };
 await page.setViewportSize({width:390,height:844});await fixture(page,data);
 await page.locator('#cards .card').click();
 await page.getByRole('combobox',{name:'Project section'}).selectOption({label:'Change Orders'});
 const add=()=>page.getByRole('button',{name:'+ Add Change Order',exact:true}).click();
 const generate=()=>page.getByRole('button',{name:/AI Draft Change Order/}).click();
 await add();
 await page.locator('#coTitle').fill('Add a set of shelves');await page.locator('#coDesc').fill('Supply and install new shelves in the closet.');
 await generate();await page.locator('#coQuestionAnswer').fill('Three');await page.getByRole('button',{name:'Continue',exact:true}).click();
 await expect(page.locator('#coPreviewCard')).toContainText('Overhead & profit');await expect(page.locator('#coPreviewCard')).toContainText('$140.00');
 await page.locator('#coForm button[onclick="addCO()"]').click();await expect.poll(()=>data.projects.qa.changeOrders.length).toBe(1);
 expect(data.projects.qa.changeOrders[0].budgetImpact).toBe(140);
 expect(calls[2].questionContext.history[0].answer).toBe('Three');
 await add();
 await expect(page.locator('#coDesc')).toHaveValue('');await expect(page.locator('#coBudget')).toHaveValue('');
 await page.locator('#coTitle').fill('Replace exterior casing');await page.locator('#coDesc').fill('Replace trim around one exterior window.');
 await generate();await expect(page.locator('#coLinesEditor')).toContainText('New exterior casing');
 expect(calls.slice(-2).every(p=>p.questionContext.history.length===0&&!JSON.stringify(p).includes('shelves'))).toBe(true);
 await page.locator('#coForm button[onclick="addCO()"]').click();await expect.poll(()=>data.projects.qa.changeOrders.length).toBe(2);
 expect(data.projects.qa.changeOrders.map(co=>co.budgetImpact)).toEqual([140,140]);
 expect(data.projects.qa.clientTotal).toBe(12500);
 const target=page.locator('.item-card').filter({hasText:'Replace exterior casing'});
 await target.getByRole('button',{name:'Edit Change Order'}).click();
 await page.getByRole('button',{name:'Edit line 1'}).click();
 await page.getByLabel('Unit cost ($)',{exact:true}).fill('80');
 await page.getByLabel('Markup (%)',{exact:true}).fill('25');
 await page.getByRole('button',{name:'Save Line',exact:true}).click();
 await expect(page.locator('#coPreviewCard')).toContainText('$100.00');
 await page.getByRole('button',{name:'+ Add Line Item',exact:true}).click();
 await page.getByLabel('Line description',{exact:true}).fill('Install the new trim');
 await page.getByLabel('Quantity',{exact:true}).fill('2');
 await page.getByLabel('Unit cost ($)',{exact:true}).fill('10');
 await page.getByRole('button',{name:'Save Line',exact:true}).click();
 await expect(page.locator('#coPreviewCard')).toContainText('$128.00');
 await page.getByRole('button',{name:'+ Add Line Item',exact:true}).click();
 await page.getByLabel('Line description',{exact:true}).fill('Remove me');
 await page.getByLabel('Unit cost ($)',{exact:true}).fill('500');
 await page.getByRole('button',{name:'Save Line',exact:true}).click();
 await page.getByRole('button',{name:'Remove line 3'}).click();
 await page.locator('#coDesc').fill('Replace trim around one exterior window. Match existing profile.');
 await page.getByRole('button',{name:'Save Change Order',exact:true}).click();
 await expect.poll(()=>data.projects.qa.changeOrders[1].budgetImpact).toBe(128);
 expect(data.projects.qa.changeOrders.length).toBe(2);
 expect(data.projects.qa.changeOrders[0].budgetImpact).toBe(140);
 expect(data.projects.qa.changeOrders[1].lineItems.map(li=>li.desc)).toEqual(['New exterior casing','Install the new trim']);
 await add();await page.locator('#coTitle').fill('Manual cost');await page.locator('#coBudget').fill('125.25');
 await expect(page.locator('#coPreviewCard')).toContainText('$175.35');
 await page.locator('#coForm button[onclick="addCO()"]').click();await expect.poll(()=>data.projects.qa.changeOrders.length).toBe(3);
 expect(data.projects.qa.changeOrders[2].budgetImpact).toBe(175.35);
 await page.reload();await page.locator('#cards .card').click();
 await page.getByRole('combobox',{name:'Project section'}).selectOption({label:'Change Orders'});
 await expect(target).toContainText('$128.00');
 await page.evaluate(()=>sendCOToClient(1));
 await expect.poll(()=>data.projects.qa.changeOrders[1].status).toBe('Ready for Client Review');
 const client=await context.newPage();
 await client.goto('https://cd-qa.invalid/?portal=qa&token=qa');
 await expect(client.getByText('Replace exterior casing',{exact:true})).toBeVisible();
 await expect(client.locator('#clientWrapper')).toContainText('$128.00');
 await expect(client.locator('#clientWrapper')).not.toContainText('Add a set of shelves');
 await expect(client.getByText('New exterior casing',{exact:true}).locator('..')).toContainText('$100.00');
 await expect(client.getByText('Install the new trim',{exact:true}).locator('..')).toContainText('$28.00');
 await expect(client.locator('#clientWrapper')).not.toContainText('markup');
 await expect(client.locator('#clientWrapper')).not.toContainText('$80.00');
 await expect(target.getByRole('button',{name:'Edit Change Order'})).toHaveCount(0);
 await client.locator('#coSigName1').fill('Example Customer');
 await client.locator('#coSigActivate1').click();
 const canvas=client.locator('#coSigCanvas1'),box=await canvas.boundingBox();
 await client.mouse.move(box.x+20,box.y+30);await client.mouse.down();await client.mouse.move(box.x+90,box.y+55,{steps:8});await client.mouse.up();
 await client.getByRole('button',{name:/Sign & Approve/}).click();
 await expect.poll(()=>data.projects.qa.changeOrders[1].status).toBe('Approved');
 await expect(client.getByText('Approved Changes',{exact:false})).toBeVisible();
 expect(data.projects.qa.clientTotal).toBe(12628);
 expect(data.projects.qa.paymentMilestones.filter(m=>m.isCO).map(m=>m.amount)).toEqual([128]);
});

test('a cancelled draft cannot overwrite the next change order when its AI reply arrives late',async({page})=>{
 const data=dataset(); let release;
 const waiting=new Promise(resolve=>{release=resolve;});
 const calls=[];
 data.onEstimate=async payload=>{
   calls.push(payload);
   await waiting;
   return {action:'questions',questions:['Question from the cancelled draft']};
 };
 await page.setViewportSize({width:390,height:844});await fixture(page,data);
 await page.locator('#cards .card').click();
 await page.getByRole('combobox',{name:'Project section'}).selectOption({label:'Change Orders'});
 const add=()=>page.getByRole('button',{name:'+ Add Change Order',exact:true}).click();
 await add();await page.locator('#coTitle').fill('Old scope');
 await page.getByRole('button',{name:/AI Draft Change Order/}).click();
 await expect.poll(()=>calls.length).toBe(1);
 await page.locator('#coForm').getByRole('button',{name:'Cancel'}).click();
 await add();await page.locator('#coTitle').fill('New scope');await page.locator('#coDesc').fill('Replace door trim.');
 const oldResponse=page.waitForResponse(res=>res.url().endsWith('/api/estimate'));
 release();await oldResponse;
 await expect(page.locator('#coTitle')).toHaveValue('New scope');
 await expect(page.locator('#coQuestionCard')).toHaveCount(0);
 await expect(page.locator('#coBudget')).toHaveValue('');
});

test('owner can prepare an export and email draft without contacting anyone',async({page})=>{
 await page.setViewportSize({width:390,height:844});
 await fixture(page,dataset());
 await page.evaluate(()=>openSettings());
 await expect(page.getByRole('link',{name:/one-page estimate guide/})).toHaveAttribute('href','/Contractor_Desk_Quick_Start.pdf');
 await page.getByText('What does Contractor Desk cost?',{exact:true}).click();
 await expect(page.getByText(/The plan is .100 per month per company for up to 3 users, including the owner. Crew/)).toBeVisible();
 await page.getByText('Report a problem',{exact:true}).click();
 await expect(page.getByRole('link',{name:'Open a support email draft'})).toHaveAttribute('href',/^mailto:phillip@spencecontracting\.net\?/);
 await page.locator('#adminCardBackup button').click();
 await expect(page.locator('#backupStatus a')).toHaveText('Save backup file');
 await page.locator('#settingsAccessGroup summary').first().click();
 await page.locator('#inviteEmail').fill('crew@example.invalid');
 await page.getByRole('button',{name:'Save invite',exact:true}).click();
 await expect(page.locator('#inviteStatus')).toContainText('No email has been sent');
 await expect(page.locator('#inviteStatus a')).toHaveAttribute('href',/^mailto:crew@example.invalid\?/);
});
test('company export stays hidden if the session is not the workspace owner',async({page})=>{
 await fixture(page,dataset());
 await page.route('**/api/data/session',route=>route.fulfill({json:{ok:true,session:{role:'field',workspaceOwnerUid:'other',status:'active'}}}));
 await page.evaluate(async()=>{openSettings();await backupAllData();});
 await expect(page.locator('#adminCardBackup')).toBeHidden();
 await expect(page.locator('#backupStatus')).toContainText('Only the company owner');
 await expect(page.locator('#backupStatus a')).toHaveCount(0);
});

for(const width of [375,1280]){
 for(const access of ['expired','revoked','offline']){
  test('account notice '+access+' at '+width+'px',async({page})=>{
   const data=dataset();data.access=access;
   await page.setViewportSize({width,height:730});
   await fixture(page,data);
   const screen=page.locator('#trialExpiredScreen');
   await expect(screen).toBeVisible();
   await expect(page.locator('#mainView')).toBeHidden();
   await expect(screen).not.toContainText('$79');
   await expect(screen).toContainText({expired:'without an automatic charge',revoked:'company administrator',offline:'Check your connection'}[access]);
   if(access==='expired')await expect(screen).toContainText('$100 per month per company for up to 3 users');
   if(access==='revoked')await expect(screen.locator('a')).toBeHidden();
   else await expect(screen.locator('a')).toHaveAttribute('href',/^mailto:phillip@spencecontracting\.net\?/);
   expect(await screen.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBeTruthy();
   if(access==='offline'){
    data.access=null;
    await screen.getByRole('button',{name:'Try again'}).click();
    await expect(page.locator('#cards')).toContainText('Bellevue QA');
   }else await expect(page.locator('#accessRetry')).toBeHidden();
  });
 }
}
