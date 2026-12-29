'use strict';
const {sandbox,customerPlan,snapshot} = require('./pilot');
const estimate = {id:'E101',converted:true,status:'Converted',projectId:'project-from-E101'};
const project = {id:estimate.projectId,estimateId:estimate.id,jobNum:'101',client:'Pilot Remodel Example',
  clientEmail:'pilot@example.com',clientPhone:'202-555-0115',address:'101 Example Street',budget:10000};
const link = {realm:'123',projectId:project.id,customerId:'1',projectRef:'42'};
function line(job,amount,account) {
  return {DetailType:'AccountBasedExpenseLineDetail',Amount:amount,AccountBasedExpenseLineDetail:{
    AccountRef:{name:account},CustomerRef:{value:'1'},...(job?{ProjectRef:{value:job}}:{})}};
}
const data = {realm:'123',
  Purchase:[{Id:'1',Line:[line('42',1500.25,'Materials'),line('43',920,'Materials'),line(null,75,'Materials')]}],
  Bill:[{Id:'2',Line:[line('42',2300,'Subcontractors')]}],
  VendorCredit:[{Id:'3',Line:[line('42',100,'Materials')]}],
  TimeActivity:[{Id:'4',Hours:7,Minutes:30,CustomerRef:{value:'1'},ProjectRef:{value:'42'}},
    {Id:'5',Hours:4,ProjectRef:{value:'43'}}]};
module.exports = {project,estimate,link,data,line};
async function run(mode) {
  if (!mode) {
    console.log('Sample conversion only',customerPlan(estimate,project,[]).action);
    console.log(snapshot(data,link));
    return;
  }
  const env = process.env;
  const realm = env.QBO_SANDBOX_REALM;
  const api = sandbox(realm,env.QBO_SANDBOX_TOKEN);
  if (mode==='--preview' || mode==='--create-sample-customer') {
    const plan = await api.customer(estimate,project,mode==='--create-sample-customer');
    console.log(plan.action,plan.customerId || '');
    return;
  }
  if (mode==='--refs') {
    const data = await api.read();
    const groups = new Map();
    for(const kind of ['Purchase','Bill','VendorCredit','TimeActivity']) {
      for(const tx of data[kind]) {
        for(const line of kind==='TimeActivity' ? [tx] : (tx.Line || [])) {
          const detail = line[line.DetailType] || tx;
          const key = JSON.stringify([kind,(detail.CustomerRef || tx.CustomerRef)?.value || null,
            (detail.ProjectRef || tx.ProjectRef)?.value || null]);
          groups.set(key,(groups.get(key)||0)+1);
        }
      }
    }
    console.log('Type, customer reference, project reference, count');
    for(const [k,v] of groups) console.log(...JSON.parse(k),v);
    return;
  }
  if (mode==='--read') {
    const job = {realm,projectId:project.id,customerId:env.QBO_CUSTOMER_ID,
      projectRef:env.QBO_PROJECT_REF,jobCustomerRef:env.QBO_SUBCUSTOMER_ID};
    const result = snapshot(await api.read(),job);
    console.log('Partial USD direct costs in cents and time in minutes. Excludes payroll.',result);
    return;
  }
  throw Error('Unknown pilot command');
}
if (require.main === module) run(process.argv[2]).catch(err=>{
  console.error(err.message); process.exitCode=1;
});
