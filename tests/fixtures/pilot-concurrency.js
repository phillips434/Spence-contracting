const assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),{createHash}=require('crypto'),{PGlite}=require('@electric-sql/pglite');
(async()=>{
 const db=new PGlite();const client={query:async(sql,args)=>{const r=await db.query(sql,args);return{rows:r.rows,rowCount:r.rows.length||r.affectedRows||0};},release(){}};require('../../db/postgres').getPool=()=>({query:client.query,connect:async()=>client});
 for(const file of fs.readdirSync(path.join(__dirname,'../../db/migrations')).filter(x=>x.endsWith('.sql')).sort())await db.exec(fs.readFileSync(path.join(__dirname,'../../db/migrations',file),'utf8').replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;',''));
 process.env.CD_APP_ORIGIN='https://integration.example';
 const profile={name:'QA Owner',plan:'paid',status:'active',agreedToTerms:true};

 const tenants=[];
 for(let i=0;i<10;i++){
 const uid='cd_pilot_'+i;
 const company=(await db.query("insert into companies(legacy_owner_uid,name) values($1,$2) returning id",[uid,uid])).rows[0].id;
 async function user(uid,role,p){const id=(await db.query('insert into users(firebase_uid,email,legacy_payload) values($1,$2,$3::jsonb) returning id',[uid,uid+'@example.invalid',JSON.stringify(p)])).rows[0].id;await db.query("insert into company_memberships(company_id,user_id,role,status) values($1,$2,$3,'active')",[company,id,role]);await db.query('insert into auth_accounts(uid,email,password_hash) values($1,$2,$3)',[uid,uid+'@example.invalid','fixture']);const token=require('crypto').randomBytes(32).toString('hex');await db.query("insert into auth_sessions(token_hash,uid,expires_at) values($1,$2,now()+interval '1 day')",[createHash('sha256').update(token).digest('hex'),uid]);return '__Host-cd_session='+token;}

 tenants.push({uid,owner:await user(uid,'owner',profile)});
 }
 const server=require('../../server').app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const origin='http://127.0.0.1:'+server.address().port;
 async function request(url,method='GET',body,cookie){const r=await fetch(origin+url,{method,headers:{Origin:process.env.CD_APP_ORIGIN,'Content-Type':'application/json',cookie},body:body?JSON.stringify(body):undefined});return{status:r.status,body:await r.json()};}
 try{
 const est='/api/data/estimates/qa1';
 const doc={id:'qa1',estNum:'EST-QA',client:'Field Test',type:'Deck',status:'Draft',projectClass:'Residential',lineItems:[
 {desc:'Labor',qty:10,unit:'hr',unitCost:85,total:850,markup:40},
 {desc:'Materials',qty:1,unitCost:650,total:650,markup:40},
 {desc:'Allowance credit',qty:1,unitCost:-100,total:-100,isCredit:true,markup:0}],
 paymentMilestones:[{name:'Deposit',amount:600},{name:'Progress',amount:800},{name:'Final',amount:600}]};

 // Seed serially because the test database has just one connection.
 for (const {uid,owner} of tenants) {
   const r=await request(est,'PUT',{...doc,client:uid},owner);
   assert.equal(r.status,200,r.body.error);
 }
 for(let round=0;round<10;round++){
   await Promise.all(tenants.map(async ({uid,owner})=>{
     const r=await request(est,'GET',null,owner);
     assert.equal(r.status,200,r.body.error);
     assert.equal(r.body.document.client,uid);
   }));
 }
 console.log('PASS 10 companies, 100 concurrent-batch reads of same estimate ID');
 }finally{await new Promise(r=>server.close(r));await db.close();}
})().catch(e=>{console.error(e);process.exit(1);});
