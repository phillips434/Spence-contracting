const assert=require('node:assert/strict');
const html=require('fs').readFileSync(require.resolve('../public/index.html'),'utf8');
describe('Pilot access',function(){
 it('distinguishes expired, revoked and unavailable sessions, including repeated visits',()=>{
   const elements={};
   const document={getElementById(id){
     assert.ok(html.includes('id="'+id+'"'));
     return elements[id] ||= {style:{}};
   }};
   const show=require('node:vm').runInNewContext('('+html.match(/function showAccessNotice\(reason\)\{[\s\S]*?\n\}/)[0]+')',{document});
   for(const [reason,title,contact,retry] of [
     ['expired',/trial has ended/,true,false],['revoked',/inactive/,false,false],
     ['access-unavailable',/check your access/,true,true],['expired',/trial has ended/,true,false]
   ]){
     show(reason);
     assert.match(elements.accessTitle.textContent,title);
     assert.equal(elements.accessContact.hidden,!contact);
     assert.equal(elements.accessRetry.hidden,!retry);
     assert.equal(elements.trialExpiredScreen.style.display,'block');
   }
   assert.match(elements.accessMessage.textContent,/without an automatic charge/);
   assert.match(html,/mailto:phillip@spencecontracting\.net\?subject=Contractor/);
   assert.doesNotMatch(html,/\$79\/month|phillip@spencecontracting\.com|Unlimited storage/i);
 });
 it('keeps simultaneous estimate reads separate across ten companies',function(){
   this.timeout(45000);
   require('node:child_process').execFileSync(process.execPath,[require.resolve('./fixtures/pilot-concurrency.js')],{timeout:40000,env:{NODE_ENV:'test',PATH:process.env.PATH}});
 });
});
