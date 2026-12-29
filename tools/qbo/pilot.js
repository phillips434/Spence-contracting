'use strict';
// Isolated pilot. Never imported at application startup.
const {createHash} = require('node:crypto');
const requireValue = (condition, message) => { if (!condition) throw Error(message); };
const norm = value => String(value ?? '').trim().toLowerCase().replace(/\s+/g,' ');
const digits = value => String(value ?? '').replace(/\D/g,'').replace(/^1(?=\d{10}$)/,'');
function customerPlan(estimate, project, customers) {
  requireValue(estimate.converted === true && estimate.status === 'Converted' &&
    estimate.id && estimate.id === project.estimateId && project.id &&
    estimate.projectId === project.id && !estimate.isTest && !project.isTest,
    'Requires a completed estimate conversion');
  const name = String(project.client || '').trim();
  const email = norm(project.clientEmail);
  const phone = digits(project.clientPhone);
  requireValue(name && (email || phone.length === 10),'Review customer details');
  const matches = customers.filter(c => norm(c.DisplayName) === norm(name) ||
    (email && norm(c.PrimaryEmailAddr?.Address) === email) ||
    (phone.length === 10 && digits(c.PrimaryPhone?.FreeFormNumber) === phone));
  if (matches.length) {
    const c = matches[0];
    const sameEmail = email && norm(c.PrimaryEmailAddr?.Address) === email;
    const samePhone = phone.length === 10 && digits(c.PrimaryPhone?.FreeFormNumber) === phone;
    if (matches.length === 1 && c.Id && c.Active !== false && !c.Job && !c.ParentRef &&
        norm(c.DisplayName) === norm(name) && (sameEmail || samePhone) &&
        !(email && c.PrimaryEmailAddr?.Address && !sameEmail) &&
        !(phone && c.PrimaryPhone?.FreeFormNumber && !samePhone))
      return {action:'link',customerId:String(c.Id)};
    return {action:'review'};
  }
  // Job site is not necessarily a billing address.
  const payload = {DisplayName:name};
  if (email) payload.PrimaryEmailAddr = {Address:email};
  if (phone) payload.PrimaryPhone = {FreeFormNumber:phone};
  if (project.address) payload.ShipAddr = {Line1:String(project.address)};
  return {action:'create',payload};
}
const entities = ['Purchase','Bill','VendorCredit','TimeActivity'];
function cents(amount) {
  requireValue(/^-?\d+(\.\d{1,2})?$/.test(String(amount)), 'Review transaction amount');
  const value = Math.round(Number(amount)*100);
  requireValue(Number.isSafeInteger(value),'Amount out of range');
  return value;
}
// Rebuild a snapshot on every refresh. Never add it to existing manual actuals.
function snapshot(data, link) {
  const {realm,projectId,customerId,projectRef,jobCustomerRef} = link;
  requireValue(realm && realm === data.realm && projectId && customerId &&
    (projectRef || jobCustomerRef) && (!jobCustomerRef || String(jobCustomerRef)!==String(customerId)),
    'Select a distinct job within the connected company');
  const out = {projectId,minutes:0,expenseCents:0,matched:0,review:0,unassigned:0,byAccount:{}};
  const seen = new Map();
  function match(detail,tx) {
    if (['ProjectRef','CustomerRef'].some(k=>detail[k]?.value && tx[k]?.value &&
        String(detail[k].value)!==String(tx[k].value))) {
      out.review++;
      return false;
    }
    const p = String((detail.ProjectRef || tx.ProjectRef)?.value || '');
    const c = String((detail.CustomerRef || tx.CustomerRef)?.value || '');
    if (p && projectRef) {
      if (p !== String(projectRef)) {
        if (jobCustomerRef && c === String(jobCustomerRef)) out.review++;
        return false;
      }
      if (!c || c === String(customerId) || (jobCustomerRef && c === String(jobCustomerRef))) return true;
      out.review++;
      return false;
    }
    if (jobCustomerRef && c === String(jobCustomerRef)) return true;
    if (c === String(customerId)) out.review++;
    else if (!c && !p) out.unassigned++;
    return false;
  }
  for (const kind of entities) {
    requireValue(Array.isArray(data[kind]),'Incomplete refresh');
    for (const tx of data[kind]) {
      requireValue(tx.Id,'Missing transaction ID');
      const key = kind + '/' + tx.Id;
      if (seen.has(key)) {
        requireValue(seen.get(key) === JSON.stringify(tx),'Data changed during refresh. Retry.');
        continue;
      }
      seen.set(key,JSON.stringify(tx));
      if (kind === 'TimeActivity') {
        if (!match(tx,tx)) continue;
        const h = tx.Hours ?? 0, m = tx.Minutes ?? 0;
        if (![h,m].every(Number.isInteger) || h<0 || m<0 || m>=60 || (h===0 && m===0)) {
          out.review++;
          continue;
        }
        out.minutes += h*60+m;
        out.matched++;
        continue;
      }
      requireValue(Array.isArray(tx.Line),'Missing transaction lines');
      for (const line of tx.Line) {
        const detail = line[line.DetailType] || {};
        if (!match(detail,tx)) continue;
        if (!['AccountBasedExpenseLineDetail','ItemBasedExpenseLineDetail'].includes(line.DetailType) ||
            (tx.CurrencyRef?.value && tx.CurrencyRef.value !== 'USD')) {
          out.review++;
          continue;
        }
        const account = detail.AccountRef || detail.ItemRef;
        const label = (detail.AccountRef ? 'Account ' : 'Item ') + (account?.name || account?.value || 'unmapped');
        const value = cents(line.Amount) * (kind==='VendorCredit' || tx.Credit===true ? -1 : 1);
        out.byAccount[label] = (out.byAccount[label] || 0)+value;
        out.expenseCents += value;
        out.matched++;
      }
    }
  }
  return out;
}
function sandbox(realm,token,send=fetch) {
  requireValue(/^\d+$/.test(realm) && token,'Sandbox company and access token required');
  async function call(path,params,payload) {
    const url = new URL('https://sandbox-quickbooks.api.intuit.com/v3/company/'+realm+'/'+path);
    url.search = new URLSearchParams({...params,minorversion:'75'});
    const response = await send(url,{method:payload?'POST':'GET',redirect:'error',
      signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+token,
      Accept:'application/json','Content-Type':'application/json'},body:payload?JSON.stringify(payload):undefined});
    requireValue(response.ok,'Sandbox request failed ('+response.status+')');
    const body = await response.json();
    requireValue(!body.Fault,'QuickBooks rejected request');
    return body;
  }
  async function list(kind) {
    const rows = [];
    const filter = kind==='Customer' ? ' WHERE Active IN (true, false)' : '';
    for (let start=1;start<=10000;start+=500) {
      const query = 'SELECT * FROM '+kind+filter+' STARTPOSITION '+start+' MAXRESULTS 500';
      const {QueryResponse:q} = await call('query',{query});
      requireValue(q && !q.Fault && (Array.isArray(q[kind]) || (!q.maxResults && !q.totalCount && !Object.keys(q).length)),
        'Unexpected sandbox query result');
      const page = q[kind] || [];
      rows.push(...page);
      if (page.length<500) return rows;
    }
    throw Error('Sandbox too large for pilot');
  }
  return {
    async customer(estimate,project,confirm=false) {
      const plan = customerPlan(estimate,project,await list('Customer'));
      if (plan.action !== 'create' || !confirm) return plan;
      const requestid = createHash('sha256').update(JSON.stringify([realm,project.id,plan.payload])).digest('hex').slice(0,40);
      const result = await call('customer',{requestid},plan.payload);
      requireValue(result.Customer?.Id,'Verify sandbox customer before retry');
      return {action:'created',customerId:String(result.Customer.Id)};
    },
    async read() {
      const data = {realm};
      for (const kind of entities) data[kind] = await list(kind);
      return data;
    }
  };
}
module.exports = {customerPlan,snapshot,sandbox};
