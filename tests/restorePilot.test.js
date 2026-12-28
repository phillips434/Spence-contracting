const {execFileSync}=require('node:child_process');
describe('Company backup recovery',function(){
 this.timeout(45000);
 it('restores settings, estimates, logs and paid flags, preserves newer settings and rolls back invalid imports',()=>{
  execFileSync(process.execPath,[require.resolve('./fixtures/restore-pilot.js')],{timeout:40000,env:{NODE_ENV:'test',PATH:process.env.PATH}});
 });
});
