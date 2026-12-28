'use strict';
const {createHmac,timingSafeEqual}=require('node:crypto');
const {transact}=require('./documentStore');
const {requireAppUser,trustedOrigin}=require('./authApi');
const express=require('express');

function config(env=process.env) {
  const {CD_APP_ORIGIN:origin,STRIPE_TEST_SECRET_KEY:key,STRIPE_TEST_WEBHOOK_SECRET:secret,
    STRIPE_TEST_PRICE_ID:price,CD_BILLING_TEST_UID:uid}=env;
  if(env.CD_BILLING_MODE!=='sandbox'||!uid||!/^sk_test_\w+$/.test(key||'')||
    !/^whsec_\w+$/.test(secret||'')||!/^price_\w+$/.test(price||'')||
    !/^https:\/\/[a-z0-9.-]+$/i.test(origin||'')||new URL(origin).hostname==='app.getcontractordesk.com'||
    /production/i.test(env.RAILWAY_ENVIRONMENT_NAME||''))return null;
  return {origin,key,secret,price,uid};
}
function validSignature(raw,header,secret,now=Date.now()){
  if(!Buffer.isBuffer(raw))return false;
  const parts=String(header||'').split(',').map(s=>s.trim());
  const t=parts.find(x=>/^t=\d+$/.test(x))?.slice(2);
  if(!t||Math.abs(now/1000-Number(t))>300)return false;
  const expected=createHmac('sha256',secret).update(t+'.').update(raw).digest();
  return parts.some(s=>/^v1=[a-f0-9]{64}$/i.test(s)&&timingSafeEqual(expected,Buffer.from(s.slice(3),'hex')));
}
async function stripe(cfg,path,fields,key){
  const headers={Authorization:'Bearer '+cfg.key};
  if(key)headers['Idempotency-Key']=key;
  const response=await fetch('https://api.stripe.com/v1/'+path,{
    method:fields?'POST':'GET',headers,body:fields?new URLSearchParams(fields):undefined,
    signal:AbortSignal.timeout(7000),redirect:'error'
  });
  if(!response.ok)throw Error('Stripe request failed');
  const data=await response.json();
  if(data.livemode===true)throw Error('Wrong Stripe environment');
  return data;
}
function checkPrice(p,cfg){
  if(p.id!==cfg.price||p.livemode!==false||!p.active||p.currency!=='usd'||p.unit_amount!==10000||
    p.recurring?.interval!=='month'||p.recurring.interval_count!==1||p.recurring.usage_type!=='licensed')
    throw Error('Expected the $100 monthly sandbox price');
}
async function findSubscription(cfg,customer){
  const list=await stripe(cfg,'subscriptions?customer='+encodeURIComponent(customer)+'&status=all&limit=100');
  if(list.has_more)throw Error('Review subscription history');
  const active=list.data.filter(s=>!['canceled','incomplete_expired'].includes(s.status));
  if(active.length>1)throw Error('Ambiguous billing account');
  const sub=active[0];
  if(!sub)return null;
  const items=sub.items?.data||[];
  if(sub.customer!==customer||sub.livemode!==false||items.length!==1||items[0].price.id!==cfg.price||items[0].quantity!==1)
    throw Error('Unexpected subscription');
  return sub;
}
// Always read the current subscription under the same account lock. Replayed
// events and delayed cancellations cannot overwrite a newer renewal.
async function reconcile(client,cfg,account){
  const sub=await findSubscription(cfg,account.customer_id);
  const status=sub?.status||'canceled';
  const until=Number(sub?.items.data[0].current_period_end??sub?.current_period_end)*1000;
  let update;
  if(status==='active'){
    if(!Number.isSafeInteger(until)||until<=Date.now())throw Error('Missing paid period');
    update={plan:'paid',subscriptionEnd:until};
  }else if(account.subscription_id&&['unpaid','canceled','paused','incomplete_expired'].includes(status)){
    update={plan:'trial',subscriptionEnd:0};
  }
  if(update)await client.query("update users set legacy_payload=legacy_payload || $2::jsonb,updated_at=now() where firebase_uid=$1 and legacy_payload->>'plan' in ('paid','trial')",[cfg.uid,JSON.stringify(update)]);
  await client.query('update stripe_sandbox_accounts set subscription_id=$2,last_status=$3,updated_at=now() where company_id=$1',[account.company_id,sub?.id||null,status]);
  return sub;
}
async function start(client,cfg,user){
  const rows=(await client.query("select c.id,u.legacy_payload as profile from users u join company_memberships cm on cm.user_id=u.id join companies c on c.id=cm.company_id where u.firebase_uid=$1 and c.legacy_owner_uid=u.firebase_uid and cm.role='owner' and cm.status='active' for update of c",[user.uid])).rows;
  const owner=rows[0],p=owner?.profile;
  if(user.uid!==cfg.uid||rows.length!==1||!['paid','trial'].includes(p?.plan)||['inactive','revoked'].includes(p.status))
    return {error:'Only the designated test company owner can manage this subscription.'};
  let account=(await client.query('select * from stripe_sandbox_accounts where company_id=$1 for update',[owner.id])).rows[0];
  if(account&&account.owner_uid!==user.uid)throw Error('Company ownership changed');
  if(!account&&p.plan==='paid')return {error:'This account already has a paid plan.'};
  if(p.plan==='trial'&&Number(p.trialEnd)>Date.now())return {error:'Your free trial is still active. Checkout opens when it ends.'};
  if(!account){
    const customer=await stripe(cfg,'customers',{email:user.email,'metadata[company_id]':owner.id},'sandbox-company-'+owner.id);
    account=(await client.query('insert into stripe_sandbox_accounts(company_id,owner_uid,customer_id) values($1,$2,$3) returning *',[owner.id,user.uid,customer.id])).rows[0];
  }
  const sub=await reconcile(client,cfg,account);
  if(sub){
    const session=await stripe(cfg,'billing_portal/sessions',{customer:account.customer_id,return_url:cfg.origin+'/'});
    return {url:session.url};
  }
  if(account.checkout_id){
    const prior=await stripe(cfg,'checkout/sessions/'+encodeURIComponent(account.checkout_id));
    if(prior.customer!==account.customer_id)throw Error('Checkout mismatch');
    if(prior.status==='open')return {url:prior.url};
    if(prior.status==='complete'&&!account.subscription_id&&account.last_status!=='canceled')return {error:'Payment is processing. Refresh in a moment.'};
  }
  checkPrice(await stripe(cfg,'prices/'+cfg.price),cfg);
  const checkout=await stripe(cfg,'checkout/sessions',{
    customer:account.customer_id,mode:'subscription','line_items[0][price]':cfg.price,
    'line_items[0][quantity]':'1','payment_method_types[0]':'card',
    success_url:cfg.origin+'/?billing=returned',cancel_url:cfg.origin+'/?billing=cancelled'
  },'sandbox-checkout-'+owner.id+'-'+(account.checkout_id||'initial'));
  await client.query('update stripe_sandbox_accounts set checkout_id=$2 where company_id=$1',[owner.id,checkout.id]);
  return {url:checkout.url};
}
function installStripeSandbox(app){
  app.post('/api/billing/session',trustedOrigin,requireAppUser,async(req,res)=>{
    const cfg=config();
    if(!cfg)return res.status(503).json({error:'Billing is not enabled. Contact info@getcontractordesk.com.'});
    try{
      const result=await transact(client=>start(client,cfg,req.cdUser));
      if(result.error)return res.status(409).json(result);
      if(!/^https:\/\/(checkout|billing)\.stripe\.com\//.test(result.url))throw Error('Invalid destination');
      res.set('Cache-Control','no-store').json(result);
    }catch{res.status(503).json({error:'Billing is temporarily unavailable. Try again or contact support.'});}
  });
  app.post('/api/billing/webhook',express.raw({type:'application/json',limit:'512kb'}),async(req,res)=>{
    const cfg=config();
    if(!cfg)return res.sendStatus(503);
    if(!validSignature(req.body,req.get('stripe-signature'),cfg.secret))return res.sendStatus(400);
    let event;
    try{event=JSON.parse(req.body);}catch{return res.sendStatus(400);}
    if(event?.livemode!==false)return res.sendStatus(400);
    if(!['checkout.session.completed','customer.subscription.created','customer.subscription.updated',
      'customer.subscription.deleted','invoice.paid','invoice.payment_failed'].includes(event.type))return res.sendStatus(200);
    try{
      await transact(async client=>{
        const account=(await client.query('select * from stripe_sandbox_accounts where customer_id=$1 and owner_uid=$2 for update',[event.data.object.customer,cfg.uid])).rows[0];
        if(account)await reconcile(client,cfg,account);
      });
      res.sendStatus(200);
    }catch{res.sendStatus(503);}
  });
}
module.exports={installStripeSandbox,validSignature,config,checkPrice};
