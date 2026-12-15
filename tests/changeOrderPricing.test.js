const assert=require('node:assert/strict');
const {estimateHandler}=require('../server');
const {projection,applyPortalAction}=require('../lib/publicPortalApi');
describe('Change-order prices', function(){
  it('uses current scope, recalculates direct costs, and applies the company markup exactly once', async function(){
    const previousFetch=global.fetch, previousKey=process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY='synthetic-test-key';
    let request, status, result;
    const generated={title:'New trim',description:'Install window trim.',finalTotal:9999,lineItems:[
      {category:'Labor',desc:'Install trim',qty:2,unit:'hrs',unitCost:1,total:2,markup:0},
      {category:'Materials',desc:'Exterior casing',qty:3,unit:'ea',unitCost:10.01,total:9000,markup:15}]};
    global.fetch=async (_,options)=>{
      request=JSON.parse(options.body);
      return {ok:true,status:200,text:async()=>JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(generated)}}]})};
    };
    const run=markup=>estimateHandler({headers:{},body:{mode:'change-order-generate',title:'New trim',description:'Install window trim.',originalEstimateContext:'Old carpet',laborRate:85,markup}},{status(n){status=n;return this;},json(value){result=value;return this;}});
    try {
      await run(40);
      assert.match(request.messages[1].content,/CURRENT CHANGE ORDER: New trim — Install window trim/);
      assert.match(request.messages[0].content,/not the underlying estimate/);
      assert.equal(request.response_format.json_schema.name,'change_order_generate_flat');
      assert.deepEqual(result.lineItems.map(li=>[li.total,li.markup]),[[170,40],[30.03,40]]);
      assert.equal(result.baseCost,200.03);assert.equal(result.markupAmount,80.01);assert.equal(result.finalTotal,280.04);
      await run(0);assert.equal(result.finalTotal,200.03);assert.equal(result.markupAmount,0);
      generated.lineItems=[];await run(40);assert.equal(status,502);assert.ok(result.error);
    } finally {
      global.fetch=previousFetch;
      if(previousKey===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=previousKey;
    }
  });
  it('shows only the final price to the customer and adds it just once after approval',function(){
    const project={client:'Test',estimateTotal:1000,budget:800,changeOrders:[
      {id:'draft',title:'Internal',status:'Pending'},
      {id:'co1',title:'Trim',description:'Install trim.',status:'Ready for Client Review',
       budgetImpact:280.04,clientAmount:280.04,lineItems:[{total:200.03,markup:40}]}]};
    const shared=projection(project,'projects','portal',{});
    assert.deepEqual(shared.changeOrders[0],{status:'Pending'});
    assert.equal(shared.changeOrders[1].clientAmount,280.04);
    assert.equal(shared.changeOrders[1].lineItems,undefined);
    const action={action:'co-sign',index:1,coId:'co1',title:'Trim',amount:280.04,name:'Test Client',signature:'data:image/png;base64,AA=='};
    assert.throws(()=>applyPortalAction(project,{mode:'portal'},{...action,amount:200.03}),/changed/);
    applyPortalAction(project,{mode:'portal'},action);
    assert.equal(project.clientTotal,1280.04);
    assert.equal(project.paymentMilestones[0].amount,280.04);
    assert.throws(()=>applyPortalAction(project,{mode:'portal'},action),/no longer pending/);
    assert.equal(project.paymentMilestones.length,1);
  });
});

describe('Customer-visible change-order itemization',function(){
  const F=require('../public/financial-rules');
  const lines=[
    {category:'Labor',desc:'Install trim',qty:2,unitCost:85,total:170,markup:20},
    {category:'Materials',desc:'Trim',qty:3,unitCost:10.01,total:30.03,markup:0},
    {category:'Other',desc:'Discount',qty:1,unitCost:-15,total:-15,markup:0,isCredit:true}
  ];
  it('uses sum of individual selling prices including credits',function(){
    assert.deepEqual(F.itemizeChangeOrder(lines),{rows:[
      {desc:'Install trim',amount:204},{desc:'Trim',amount:30.03},{desc:'Discount',amount:-15}
    ],base:185.03,extra:34,total:219.03});
  });
  it('blocks mismatched prices, shared edits and stale approvals',function(){
    const row={id:'1',title:'Trim',status:'Ready for Client Review',budgetImpact:219.03,clientAmount:219.03,
      revision:'requoted',pricingMode:'itemized-v1',lineItems:lines};
    const p={client:'QA',estimateTotal:1000,budget:800,changeOrders:[row]};
    assert.doesNotThrow(()=>F.validate('projects',p,{}));
    assert.throws(()=>F.validate('projects',{...p,changeOrders:[{...row,budgetImpact:100}]},{}),/line prices/);
    assert.throws(()=>F.validate('projects',{...p,changeOrders:[{...row,title:'Changed'}]},p),/Return a shared change order/);
    assert.throws(()=>applyPortalAction(p,{mode:'portal'},{action:'co-sign',index:0,coId:'1',title:'Trim',amount:219.03,revision:'old'}),/changed/);
    const publicRow=projection(p,'projects','portal',{}).changeOrders[0];
    assert.deepEqual(publicRow.customerLines,F.itemizeChangeOrder(lines).rows);
    assert.equal(publicRow.lineItems,undefined);
  });
});
