const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {validSignature,config}=require('../lib/stripeSandbox');
describe('Stripe sandbox',function(){
 this.timeout(30000);
 it('disables test billing with a live key or production environment',()=>{
   const env={CD_BILLING_MODE:'sandbox',CD_APP_ORIGIN:'https://example.invalid',CD_BILLING_TEST_UID:'qa',STRIPE_TEST_PRICE_ID:'price_a',STRIPE_TEST_SECRET_KEY:'sk_test_a',STRIPE_TEST_WEBHOOK_SECRET:'whsec_a'};
   assert.ok(config(env));
   assert.equal(config({...env,STRIPE_TEST_SECRET_KEY:'sk_live_a'}),null);
   assert.equal(config({...env,RAILWAY_ENVIRONMENT_NAME:'production'}),null);
   assert.equal(config({...env,CD_APP_ORIGIN:'https://app.getcontractordesk.com'}),null);
 });
 it('rejects missing or expired signatures',()=>{
   const body=Buffer.from('{}');
   const sig=require('node:crypto').createHmac('sha256','key').update('1.{}').digest('hex');
   assert(!validSignature(body,'','key'));
   assert(!validSignature(body,'t=1,v1='+sig,'key'));
 });
 it('checks owner access, price, duplicate clicks, payment, portal, failed renewal, cancellation and replay',()=>{
   execFileSync(process.execPath,[require.resolve('./fixtures/stripe-sandbox.js')],{timeout:25000,env:{PATH:process.env.PATH,NODE_ENV:'test'}});
 });
});
