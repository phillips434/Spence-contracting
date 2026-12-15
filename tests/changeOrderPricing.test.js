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
