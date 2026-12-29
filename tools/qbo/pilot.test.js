'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {customerPlan,snapshot,sandbox} = require('./pilot');
const {estimate,project,link,data,line} = require('./demo');
const plan = customers=>customerPlan(estimate,project,customers);
const customer = {...plan([]).payload,Id:'1'};
test('no draft, orphan, or test conversion',()=>{
  for (const patch of [{converted:false},{status:'Approved'},{projectId:'other'},{isTest:true}])
    assert.throws(()=>customerPlan({...estimate,...patch},project,[]));
});
test('only customer contact fields leave a converted project',()=>{
  assert.deepEqual(Object.keys(plan([]).payload).sort(),['DisplayName','PrimaryEmailAddr','PrimaryPhone','ShipAddr']);
});
test('unique customer reused without updating it',()=>{
  assert.deepEqual(plan([customer]),{action:'link',customerId:'1'});
});
test('ambiguous, conflicting, inactive and child records require review',()=>{
  for(const rows of [[customer,customer],[{...customer,Active:false}],[{...customer,Job:true}],
    [{...customer,PrimaryEmailAddr:{Address:'other@example.com'}}],[{...customer,DisplayName:'Similar'}]])
    assert.equal(plan(rows).action,'review');
});
test('split receipt, credit and job hours exclude sibling job and flag parent-only line',()=>{
  assert.deepEqual(snapshot(data,link),{projectId:project.id,minutes:450,expenseCents:370025,
    matched:4,review:1,unassigned:0,byAccount:{'Account Materials':140025,'Account Subcontractors':230000}});
});
test('reject different company or parent-only link',()=>{
  assert.throws(()=>snapshot(data,{...link,realm:'456'}));
  assert.throws(()=>snapshot(data,{...link,projectRef:null,jobCustomerRef:'1'}));
});
test('sub-customer fallback requires explicit job reference',()=>{
  const d=structuredClone(data);
  d.TimeActivity.push({Id:'7',Hours:2,CustomerRef:{value:'99'}});
  assert.equal(snapshot(d,{...link,projectRef:null,jobCustomerRef:'99'}).minutes,120);
});
test('refresh ignores repeats and recalculates edits and deletions',()=>{
  const d=structuredClone(data);
  d.Purchase.push(data.Purchase[0]);
  assert.deepEqual(snapshot(d,link),snapshot(data,link));
  d.TimeActivity[0].Minutes=15;
  d.Bill=[];
  assert.equal(snapshot(d,link).minutes,435);
  assert.equal(snapshot(d,link).expenseCents,140025);
  d.Purchase[0].Line=[];
  assert.throws(()=>snapshot(d,link));
});
test('missing collections, malformed dollars and foreign currency cannot silently inflate totals',()=>{
  assert.throws(()=>snapshot({...data,Bill:undefined},link));
  const d=structuredClone(data);
  d.Bill[0].Line=[line('42','invalid','Materials')];
  assert.throws(()=>snapshot(d,link));
  d.Bill[0].CurrencyRef={value:'CAD'};
  assert.equal(snapshot(d,link).review,2);
});
test('conflicting customer reference excluded, missing job flagged',()=>{
  const d=structuredClone(data);
  d.TimeActivity[0].CustomerRef.value='7';
  d.TimeActivity.push({Id:'8',Hours:1});
  const result=snapshot(d,link);
  assert.equal(result.minutes,0);
  assert.equal(result.unassigned,1);
  assert.equal(result.review,2);
});
const response = body=>({ok:true,json:async()=>body});
test('standard sandbox queries only, including pagination',async()=>{
  const calls=[];
  const api=sandbox('123','mock',async(url,options)=>{
    assert.equal(url.origin,'https://sandbox-quickbooks.api.intuit.com');
    assert.equal(options.method,'GET');
    const q=url.searchParams.get('query');
    calls.push(q);
    const kind=q.split(' ')[3];
    if(kind==='Purchase' && q.includes('STARTPOSITION 1 '))
      return response({QueryResponse:{Purchase:Array(500).fill(data.Purchase[0])}});
    return response({QueryResponse:{[kind]:data[kind]}});
  });
  assert.equal(snapshot(await api.read(),link).expenseCents,370025);
  assert.equal(calls.length,5);
});
test('write requires explicit opt-in, only posts customer, stable retry key',async()=>{
  const keys=[];
  const api=sandbox('123','mock',async(url,options)=>{
    if(options.method==='GET')return response({QueryResponse:{}});
    assert.equal(url.pathname,'/v3/company/123/customer');
    keys.push(url.searchParams.get('requestid'));
    return response({Customer:customer});
  });
  await api.customer(estimate,project);
  assert.equal(keys.length,0);
  for(let i=0;i<2;i++)await api.customer(estimate,project,true);
  assert.ok(keys[0] && keys[0]===keys[1]);
});
test('failed read produces no partial report',async()=>{
  await assert.rejects(sandbox('123','mock',async()=>({ok:false,status:401})).read(),/401/);
  await assert.rejects(sandbox('123','mock',async()=>response({Fault:{}})).read());
});
test('a header cannot override a conflicting line job',()=>{
  const d=structuredClone(data);
  d.Bill[0].ProjectRef={value:'43'};
  assert.equal(snapshot(d,link).expenseCents,140025);
  assert.equal(snapshot(d,link).review,2);
});
