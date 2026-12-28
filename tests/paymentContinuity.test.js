const assert=require('node:assert/strict');
const F=require('../public/financial-rules');
const {estimateScheduleState}=require('../lib/estimatePaymentSafety');
const {applyPortalAction,projection}=require('../lib/publicPortalApi');
const job=()=>({clientTotal:2000,budget:0,scopeItems:[{assignTo:'QA'}],
  paymentMilestones:[{name:'Deposit',amount:'600',status:'Paid'},{name:'Final',amount:1400}],
  changeOrders:[{id:'c1',status:'Sent',title:'Return',clientAmount:-125,budgetImpact:-125}]});
const sign={action:'co-sign',coId:'c1',index:0,title:'Return',amount:-125,name:'QA',signature:'data:image/png;base64,YQ=='};
describe('Payment continuity',()=>{
  for(const source of ['owner','customer'])it(source+' approval credits the final bill once and preserves cash',()=>{
    const p=job();
    if(source==='owner'){
      p.changeOrders[0].status='Approved';
      F.reconcileApprovals(p,job());
    }else applyPortalAction(p,{mode:'portal'},sign);
    F.validate('projects',p,job());
    F.reconcileApprovals(p,structuredClone(p));
    assert.equal(p.clientTotal,1875);
    assert.equal(p.paymentMilestones[2].paid,true);
    assert.equal(F.project(p).paid,600);
    assert.equal(F.project(p).balance,1275);
    assert.equal(F.project(p).scheduleGap,0);
    const invoice=projection(p,'projects','invoice',{ms:1}).paymentMilestones[1];
    assert.equal(invoice.amount,1275);
    assert.equal(p.paymentMilestones[1].amount,1400);
    Object.assign(p.paymentMilestones[1],{creditUsed:invoice.creditUsed,paid:true});
    F.validate('projects',p,job());
    assert.equal(F.project(p).balance,0);
    assert.equal(F.project(p).paid,1875);
    assert.throws(()=>applyPortalAction(p,{mode:'portal'},sign));
  });
  it('rejects unlinked, duplicate and oversized credits',()=>{
    const p=job();p.paymentMilestones.push({name:'Fake',amount:-5});
    assert.throws(()=>F.validate('projects',p,job()));
    const q=job();applyPortalAction(q,{mode:'portal'},sign);
    q.paymentMilestones.push({...q.paymentMilestones[2]});
    assert.throws(()=>F.validate('projects',q,job()));
    assert.throws(()=>applyPortalAction({...job(),clientTotal:10},{mode:'portal'},sign));
  });
  it('uses project date for an evening signature',()=>{
    for(const [timeZone,date] of [[undefined,'2026-12-28'],['invalid','2026-12-28'],['Asia/Tokyo','2026-12-29']]){
      const p={...job(),timeZone};
      applyPortalAction(p,{mode:'portal'},sign,Date.parse('2026-12-29T01:00:00Z'));
      assert.equal(p.notesLog[0].date,date);
    }
  });
  it('deduplicates retries but allows distinct submissions',()=>{
    const p=job(),access={mode:'sub',scope:{scope:0}};
    const submit=(entryId,work='Roof')=>applyPortalAction(p,access,{action:'sub-log',index:0,entry:{entryId,work}});
    submit('a');submit('a');submit('b');
    assert.equal(p.dailyLogs.length,2);
    assert.throws(()=>submit('a','Different work'));
  });
  it('rounds positive and negative half cents consistently',()=>{
    for(const value of [10.1,-11.615]){
      const item={desc:'Test',qty:1,unitCost:value,total:value,markup:value<0?0:15,isCredit:value<0};
      const expected=Math.sign(value)*11.62;
      assert.equal(estimateScheduleState({lineItems:[item]}).total,expected);
      assert.equal(F.itemizeChangeOrder([item]).total,expected);
    }
  });
});

describe('Payment screen regressions',()=>{
  const vm=require('node:vm');
  const html=require('node:fs').readFileSync(require.resolve('../public/index.html'),'utf8');
  function ui(names,extras={}){
    const ctx={CDFinance:F,CD_LOGO:'',fmt:()=>'',setTimeout(){},document:{getElementById:()=>null},...extras};
    for(const name of ['milestonePaid','moneyAmount','escapeHtmlText',...names]){
      const start=html.indexOf('function '+name+'(');
      vm.runInNewContext(html.slice(start,html.indexOf('\nfunction ',start+1)),ctx);
    }
    return ctx;
  }
  it('shows the same deposit and net balance on the customer screen and in the office',()=>{
    const p=job(),wrapper={};
    applyPortalAction(p,{mode:'portal'},sign);
    const ctx=ui(['formatMoney','formatCOClientAmount','renderProjectPortal','markMilestonePaid','unmarkMilestonePaid'],{gpr:()=>p,confirm:()=>true,saveP(){}});
    ctx.renderProjectPortal(projection(p,'projects','portal',{}),null,wrapper);
    assert(wrapper.innerHTML.includes('$600.00 of $1,875'));
    assert(wrapper.innerHTML.includes('$1,275.00'));
    ctx.markMilestonePaid(1);
    assert.equal(F.project(p).balance,0);
    ctx.unmarkMilestonePaid(1);
    assert.equal(F.project(p).balance,1275);
  });
  it('keeps the same log ID after a lost response and ignores a double tap',async()=>{
    const fields=Object.fromEntries(['sWork','sWeather','sDate','sIssues','sStatus','sPhoto'].map(k=>[k,{value:'',style:{}}]));
    fields.sWork.value='Roof';
    const ids=[];
    const ctx=ui(['submitSubLog'],{document:{getElementById:k=>fields[k]},CD_USE_POSTGRES:true,publicPortalAction:async(kind,id,b)=>{
      ids.push(b.entry.entryId);
      if(ids.length===1)throw Error('offline');
    }});
    const pending=ctx.submitSubLog('p',0);
    ctx.submitSubLog('p',0);
    await pending;
    await ctx.submitSubLog('p',0);
    assert.equal(ids.length,2);
    assert(ids[0]&&ids[0]===ids[1]);
    assert.equal(fields.sWork.value,'');
  });
});
