const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const src=fs.readFileSync(require.resolve('../public/index.html'),'utf8');
function fixture(){
  let writes=0;
  const nodes={inviteStatus:{style:{},children:[],appendChild(x){this.children.push(x);}},inviteEmail:{value:' Test+one@Example.invalid ',checkValidity:()=>true,focus(){}}};
  const c={currentUser:{uid:'owner',email:'owner@example.invalid'},document:{getElementById:k=>nodes[k],createElement:()=>({style:{}})},window:{location:{origin:'https://test.invalid'}},
    db:{collection:()=>({doc:()=>({set:async()=>{writes++;}})})}};
  for(const n of ['normalizeInviteEmail','inviteTeammate','canExportCompany']){
    const i=src.indexOf('function '+n+'(');vm.runInNewContext(src.slice(i,src.indexOf('\nfunction ',i+1)),c);
  }
  return {c,nodes,writes:()=>writes};
}
describe('Pilot onboarding',()=>{
  it('saves a single invite and prepares a reviewable draft for the invited address',async()=>{
    const {c,nodes,writes}=fixture();
    const job=c.inviteTeammate();c.inviteTeammate();await job;
    assert.equal(writes(),1);assert.match(nodes.inviteStatus.textContent,/No email has been sent/);
    const draft=nodes.inviteStatus.children[0].href;
    assert.ok(draft.startsWith('mailto:test%2Bone@example.invalid?'));
    assert.ok(decodeURIComponent(draft).includes('https://test.invalid/'));
    assert.equal(nodes.inviteEmail.disabled,false);
  });
  it('rejects self-invites and malformed or multiple recipients',async()=>{
    const {c,nodes,writes}=fixture();
    for(const address of ['owner@example.invalid','bad','x@y.z,a@b.c','x@y.z;a@b.c']){
      nodes.inviteEmail.value=address;await c.inviteTeammate();
    }
    assert.equal(writes(),0);
  });
  it('shows no misleading draft if saving the invitation fails',async()=>{
    const {c,nodes}=fixture();c.db.collection=()=>({doc:()=>({set:async()=>{throw Error('offline');}})});
    await c.inviteTeammate();assert.equal(nodes.inviteStatus.children.length,0);
    assert.match(nodes.inviteStatus.textContent,/offline/);assert.equal(nodes.inviteEmail.disabled,false);
  });
  it('only enables the company export for the matching active owner',async()=>{
    const {c}=fixture();
    for(const [role,status,workspaceOwnerUid,ok] of [['owner','active','owner',true],['owner','revoked','owner',false],['owner','active','other',false],['field','active','owner',false],['admin','active','owner',false]]){
      c.pgFetchJson=async()=>({session:{role,status,workspaceOwnerUid}});
      assert.equal(await c.canExportCompany('owner'),ok);
    }
    c.currentUser=null;assert.equal(await c.canExportCompany('owner'),false);
  });
});
