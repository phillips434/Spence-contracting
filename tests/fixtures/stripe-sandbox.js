const assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),{createHash}=require('crypto'),{PGlite}=require('@electric-sql/pglite');
(async()=>{
 const db=new PGlite();const client={query:async(sql,args)=>{const r=await db.query(sql,args);return{rows:r.rows,rowCount:r.rows.length||r.affectedRows||0};},release(){}};require('../../db/postgres').getPool=()=>({query:client.query,connect:async()=>client});
 for(const file of fs.readdirSync(path.join(__dirname,'../../db/migrations')).filter(x=>x.endsWith('.sql')).sort())await db.exec(fs.readFileSync(path.join(__dirname,'../../db/migrations',file),'utf8').replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;',''));
 process.env.CD_APP_ORIGIN='https://integration.example';
 const profile={name:'QA Owner',plan:'trial',trialEnd:1,status:'active',agreedToTerms:true};
 const company=(await db.query("insert into companies(legacy_owner_uid,name) values('cd_qa','QA') returning id")).rows[0].id;
 async function user(uid,role,p){const id=(await db.query('insert into users(firebase_uid,email,legacy_payload) values($1,$2,$3::jsonb) returning id',[uid,uid+'@example.invalid',JSON.stringify(p)])).rows[0].id;await db.query("insert into company_memberships(company_id,user_id,role,status) values($1,$2,$3,'active')",[company,id,role]);await db.query('insert into auth_accounts(uid,email,password_hash) values($1,$2,$3)',[uid,uid+'@example.invalid','fixture']);const token=(uid==='cd_qa'?'a':'b').repeat(64);await db.query("insert into auth_sessions(token_hash,uid,expires_at) values($1,$2,now()+interval '1 day')",[createHash('sha256').update(token).digest('hex'),uid]);return '__Host-cd_session='+token;}
 const owner=await user('cd_qa','owner',profile),member=await user('cd_member','field',{plan:'team',ownerUid:'cd_qa'});
 await db.query('insert into company_settings(company_id,settings_payload) values($1,$2::jsonb)',[company,JSON.stringify({companyName:'QA'})]);
 const server=require('../../server').app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const origin='http://127.0.0.1:'+server.address().port;
 async function request(url,method='GET',body,cookie=owner){const r=await fetch(origin+url,{method,headers:{Origin:process.env.CD_APP_ORIGIN,'Content-Type':'application/json',cookie},body:body?JSON.stringify(body):undefined});return{status:r.status,body:await r.json()};}
 const {createHmac}=require('node:crypto');
 const secret='whsec_fixture';
 Object.assign(process.env,{CD_BILLING_MODE:'sandbox',CD_BILLING_TEST_UID:'cd_qa',STRIPE_TEST_PRICE_ID:'price_fixture',STRIPE_TEST_SECRET_KEY:'sk_test_fixture',STRIPE_TEST_WEBHOOK_SECRET:secret,RAILWAY_ENVIRONMENT_NAME:'staging'});
 const real=global.fetch;
 let status=null,checkouts=0,requests=0,price=10000;
 const end=Math.floor(Date.now()/1000)+86400;
 global.fetch=async(url,options)=>{
   if(url.startsWith(origin+'/'))return real(url,options);
   requests++;
   const route=new URL(url).pathname;
   const data={
    '/v1/customers':{id:'cus_fixture'},
    '/v1/prices/price_fixture':{id:'price_fixture',active:true,livemode:false,unit_amount:price,currency:'usd',recurring:{interval:'month',interval_count:1,usage_type:'licensed'}},
    '/v1/subscriptions':{data:status?[{id:'sub_fixture',customer:'cus_fixture',livemode:false,status,items:{data:[{price:{id:'price_fixture'},quantity:1,current_period_end:end}]}}]:[]},
    '/v1/checkout/sessions':{id:'cs_fixture',url:'https://checkout.stripe.com/test'},
    '/v1/checkout/sessions/cs_fixture':{customer:'cus_fixture',url:'https://checkout.stripe.com/test',status:'open'},
    '/v1/billing_portal/sessions':{url:'https://billing.stripe.com/test'}
   };
   if(route==='/v1/checkout/sessions'){
     checkouts++;
     assert.equal(options.body.get('line_items[0][price]'),'price_fixture');
     assert.equal(options.body.get('customer'),'cus_fixture');
   }
   assert.ok(data[route]);
   return Response.json(data[route]);
 };
 async function hook(type,valid=true){
   const body=JSON.stringify({livemode:false,type,data:{object:{customer:'cus_fixture'}}});
   const time=Math.floor(Date.now()/1000);
   const sig=createHmac('sha256',valid?secret:'invalid').update(time+'.'+body).digest('hex');
   return (await fetch(origin+'/api/billing/webhook',{method:'POST',headers:{'content-type':'application/json','stripe-signature':'t='+time+',v1='+sig},body})).status;
 }
 const session=(cookie=owner)=>request('/api/billing/session','POST',{},cookie);
 const read=async()=>(await db.query("select legacy_payload from users where firebase_uid='cd_qa'")).rows[0].legacy_payload;
 try{
   assert.equal((await session(member)).status,409);
   assert.equal((await session('')).status,401);
   assert.equal(requests,0);
   price=7900;assert.equal((await session()).status,503);assert.equal(checkouts,0);
   price=10000;
   assert.equal((await session()).body.url,'https://checkout.stripe.com/test');
   assert.equal((await session()).body.url,'https://checkout.stripe.com/test');
   assert.equal(checkouts,1);
   assert.equal((await read()).plan,'trial');
   status='active';
   assert.equal(await hook('checkout.session.completed',false),400);
   assert.equal((await read()).plan,'trial');
   assert.equal(await hook('checkout.session.completed'),200);
   assert.equal(await hook('invoice.paid'),200);
   assert.equal((await read()).subscriptionEnd,end*1000);
   assert.equal((await read()).plan,'paid');
   assert.equal((await session()).body.url,'https://billing.stripe.com/test');
   status='past_due';
   assert.equal(await hook('invoice.payment_failed'),200);
   assert.equal((await read()).subscriptionEnd,end*1000);
   status=null;
   assert.equal(await hook('customer.subscription.deleted'),200);
   assert.equal(await hook('invoice.paid'),200);
   assert.equal((await read()).plan,'trial');
   assert.equal((await read()).trialEnd,1);
 }finally{global.fetch=real;await new Promise(r=>server.close(r));await db.close();}
})().catch(e=>{console.error(e);process.exit(1);});
