const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {PGlite}=require('@electric-sql/pglite');
(async()=>{
 const db=new PGlite();
 try{
  const client={query:(sql,args)=>db.query(sql,args),release(){}};
  require('../../db/postgres').getPool=()=>({connect:async()=>client});
  const {importBackup}=require('../../lib/importCompanyBackup');
  const dir=__dirname+'/../../db/migrations/';
  for(const f of fs.readdirSync(dir).filter(f=>f.endsWith('.sql')).sort())
   await db.exec(fs.readFileSync(dir+f,'utf8').replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;',''));
  const html=fs.readFileSync(__dirname+'/../../public/index.html','utf8'),ctx={};
  for(const name of ['recordBelongsToWorkspace','companyBackupRecords']){
   const start=html.indexOf('function '+name+'(');
   vm.runInNewContext(html.slice(start,html.indexOf('\nfunction ',start+1)),ctx);
  }
  const read=async sql=>(await db.query(sql)).rows;
  const settings={companyName:'Pilot',nextJobNum:18,nextEstNum:39,companyPaymentInstructions:'By check',logoData:'sample'};
  const deposit={name:'Deposit',amount:600,isPaid:true,paidAt:1700000000000};
  const project={userId:'crew',ownerUid:'alpha',client:'Sample',archived:true,paymentMilestones:[deposit],dailyLogs:[{date:'2026-12-28',work:'Blocking',photos:['sample-photo']}],changeOrders:[{id:'credit',title:'Return',status:'Approved',budgetImpact:-125}]};
  const estimate={userId:'alpha',client:'Sample',converted:true,paymentMilestones:[{name:'First',amount:600,status:'Paid'}],lineItems:[{desc:'Work',qty:1,total:600,unitCost:600}]};
  const exportRows=row=>ctx.companyBackupRecords([{id:'one',data:()=>row},{id:'foreign',data:()=>({userId:'other'})}],'alpha','alpha',['crew']);
  const backup=JSON.parse(JSON.stringify({schemaVersion:2,workspaceUid:'alpha',settings,projects:exportRows(project),estimates:exportRows(estimate)}));
  await importBackup(backup);
  await importBackup(backup);
  assert.deepEqual(await read('select legacy_payload from projects'),[{legacy_payload:{...project,id:'one'}}]);
  assert.deepEqual(await read('select legacy_payload from estimates'),[{legacy_payload:{...estimate,id:'one'}}]);
  assert.equal((await read('select count(*) as n from daily_logs'))[0].n,1);
  const restored=await read('select settings_payload from company_settings');
  const payments=await read('select paid from project_payment_milestones union all select paid from estimate_payment_milestones');
  console.log('Settings rows',restored.length,'paid flags',payments.map(x=>x.paid));
  assert.deepEqual(restored,[{settings_payload:settings}]);
  assert.deepEqual(payments,[{paid:true},{paid:true}]);
  await db.query("update company_settings set settings_payload=$1::jsonb",[JSON.stringify({...settings,nextJobNum:25})]);
  await importBackup(backup);
  assert.equal((await read('select settings_payload from company_settings'))[0].settings_payload.nextJobNum,25);
  await assert.rejects(importBackup({...backup,projects:[{...project,id:'extra'},{...project,id:null}]}));
  await assert.rejects(importBackup({...backup,projects:[{...project,id:'extra'},{...project,id:'broken',dailyLogs:[null]}]}));
  assert.equal((await read('select count(*) as n from projects'))[0].n,1);
 }finally{await db.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
