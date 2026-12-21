const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-file-sources-'));
process.env.DB_PATH = path.join(temp, 'db.sqlite');
process.env.MOBIUS_DATA_PATH = process.env.CORE_DATA_PATH = temp;
process.env.MODEL_ACCESS_PATH = path.join(temp, 'models.json');
process.env.WORKSPACE_ROOT = temp;
process.env.JWT_SECRET = 'bridge-files-test';
const fake = path.join(temp, 'aimux');
fs.writeFileSync(fake, `#!/usr/bin/env node
const a=process.argv.slice(2),remote=a[2];
if(remote==='old-device'){console.error("error: host 'old-device' not found in ~/.ssh/config or bridge registry");process.exit(1)}
if(a[1]==='list') console.log(JSON.stringify({entries:[{name:'hello.txt',path:'hello.txt',type:'file',size:5}]}));
else if(a[1]==='stat') console.log(JSON.stringify({exists:true,type:'file',size:5}));
else if(a[1]==='read') console.log(Buffer.from('hello').toString('base64'));
`,{mode:0o755});
process.env.AIMUX_BIN = fake;
const express=require('express'),jwt=require('jsonwebtoken');
const {db}=require('../db');
const {Projects}=require('../backend/repositories/projects');
const {Researches}=require('../backend/repositories/researches');
const {Sessions}=require('../backend/repositories/sessions');
let remotes=[{name:'new-device',status:'connected'}];
const brokerFileOps=[];
const broker=http.createServer((req,res)=>{
 assert.equal(req.headers.authorization,'Bearer fixture');
 res.setHeader('Content-Type','application/json');
 if(String(req.url||'').match(/^\/api\/remotes\/bound-device\/system-info$/)){
  brokerFileOps.push('bound-device/system-info');
  res.end(JSON.stringify({cwd:'/client/cwd',home:'/client/home',path_style:'posix'}));return;
 }
 const m=String(req.url||'').match(/^\/api\/remotes\/([^/]+)\/files\/(list|stat|read)$/);
 if(!m){res.end(JSON.stringify({remotes}));return;}
 const name=decodeURIComponent(m[1]),action=m[2];
 brokerFileOps.push(`${name}/${action}`);
 if(name!=='bound-device'){res.statusCode=404;res.end(JSON.stringify({error:{kind:'not_found',message:`bridge remote '${name}' not found`}}));return;}
 if(action==='list') res.end(JSON.stringify({entries:[{path:'hello.txt',type:'file',size:5}]}));
 else if(action==='stat') res.end(JSON.stringify({exists:true,type:'file',size:5}));
 else res.end(JSON.stringify({content_b64:Buffer.from('hello').toString('base64'),size:5}));
});
const app=express();app.use(express.json());app.use('/api/projects',require('../backend/routes/projects'));
const server=http.createServer(app);
async function main(){
 await new Promise(r=>broker.listen(0,'127.0.0.1',r));
 process.env.AIMUX_BRIDGE_RUNTIME=path.join(temp,'runtime.json');
 fs.writeFileSync(process.env.AIMUX_BRIDGE_RUNTIME,JSON.stringify({url:`http://127.0.0.1:${broker.address().port}`,token:'fixture'}));
 for(const [id,role] of [['admin','admin'],['reader','user']]) db.prepare('INSERT INTO users (id,username,display_name,password_hash,role,work_dir,group_id) VALUES (?,?,?,?,?,?,?)').run(id,id,id,'hash',role,temp,'default');
 Projects.insert({id:'p',name:'P',createdBy:'reader',researchEnabled:true});
 db.prepare("INSERT INTO project_memberships (project_id,user_id,role) VALUES ('p','admin','developer')").run();
 db.prepare('UPDATE projects SET aimux_remote_inventory=? WHERE id=?').run(JSON.stringify([{name:'old-device',status:'connected',remote_path:''},{name:'old-device',status:'connected'}]),'p');
 Researches.insert({id:'r',project_id:'p',title:'R',description:'',created_by:'reader'});
 Sessions.insert({session_id:'s',scope_type:'research',research_id:'r',project_id:'p',user_id:'reader',name:'S',session_key:'web:reader:s',pc_client_metadata:{aimux_id:'bound-device',add_remote_aimux_mcp:true,local_path:'/work'}});
 Sessions.insert({session_id:'s-relative',scope_type:'research',research_id:'r',project_id:'p',user_id:'reader',name:'S relative',session_key:'web:reader:s-relative',pc_client_metadata:{aimux_id:'bound-device',add_remote_aimux_mcp:true}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base=`http://127.0.0.1:${server.address().port}/api/projects/p`;
 async function request(url,user='admin',options={}){const response=await fetch(base+url,{...options,headers:{'Content-Type':'application/json',authorization:`Bearer ${jwt.sign({id:user,role:user==='admin'?'admin':'user'},process.env.JWT_SECRET)}`}});return {status:response.status,body:await response.json()};}
 for (const user of ['admin','reader']) {
  let r=await request('/remote-file-sources',user);
  assert.equal(r.status,200);assert.deepEqual(r.body.remotes.map(x=>x.name),['old-device']);
  r=await request('/remote-file-sources?session=s',user);
  assert.deepEqual(r.body.remotes.map(x=>x.name),['bound-device','old-device']);
  assert.equal(r.body.remotes[0].remote_path,'/work');assert(r.body.remotes.every(x=>x.status==='unknown'), 'saved connected state must not be reported as live');
  for(const url of ['/remote-files?remote=new-device','/remote-file?remote=new-device&path=/hello.txt','/remote-file/download?remote=new-device&path=/hello.txt']) {
   r=await request(url,user);assert.equal(r.status,400,`${user}: ${url}`);
  }
  r=await request('/remote-file',user,{method:'POST',body:JSON.stringify({remote:'new-device',path:'/hello.txt',content:'no'})});assert.equal(r.status,400);
  r=await request('/remote-files?session=s&remote=bound-device',user);assert.equal(r.status,200);assert.equal(r.body.root_path,'/work');
  r=await request('/remote-file?session=s&remote=bound-device&path=/hello.txt',user);assert.equal(r.body.content,'hello');
  r=await request('/remote-file-sources?session=s-relative',user);assert.equal(r.body.remotes[0].remote_path,'.');
  r=await request('/remote-files?session=s-relative&remote=bound-device',user);assert.equal(r.status,200);
  assert.equal(r.body.root_path,'.');assert.equal(r.body.absolute_root_path,'/client/cwd');
  assert.equal(r.body.remote_path,'/client/cwd');assert.equal(r.body.entries[0].abs_path,'/client/cwd/hello.txt');
 }
 let r=await request('/remote-files?remote=old-device');assert.equal(r.status,400);assert.match(r.body.error,/连接已失效/);
 remotes.push({name:'second-device',status:'connected'});
 r=await request('/remote-file-sources?session=s');assert.deepEqual(r.body.remotes.map(x=>x.name),['bound-device','old-device']);
 db.prepare('UPDATE projects SET aimux_remote_inventory=? WHERE id=?').run(JSON.stringify([{name:'bound-device',remote_path:'/stale'},{name:'registered-device',remote_path:'/registered'}]),'p');
 r=await request('/remote-file-sources?session=s');assert.deepEqual(r.body.remotes.map(x=>x.name),['bound-device','registered-device']);assert.equal(r.body.remotes[0].remote_path,'/work');assert(r.body.remotes.every(x=>x.status==='unknown'), 'saved connected state must not be reported as live');
 r=await request('/remote-files?remote=registered-device');assert.equal(r.status,200);assert.equal(r.body.root_path,'/registered');
 // 浏览走常驻 broker 的 HTTP 接口，SSH remote 仍回退 CLI（fixture 假 aimux 只认识后者）
 assert(brokerFileOps.includes('bound-device/list'), `bridge list should hit the broker: ${brokerFileOps}`);
 assert(brokerFileOps.includes('bound-device/stat'), `bridge stat should hit the broker: ${brokerFileOps}`);
 assert(brokerFileOps.includes('bound-device/read'), `bridge read should hit the broker: ${brokerFileOps}`);
 assert(brokerFileOps.includes('bound-device/system-info'), `relative bridge roots should resolve through system-info: ${brokerFileOps}`);
 console.log('PASS admin/user: only bound + project devices, bound path precedence, dedup, list/read, and reject unrelated online devices for list/read/write/download');
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{server.closeAllConnections?.();await new Promise(r=>server.close(r));await new Promise(r=>broker.close(r));db.close();fs.rmSync(temp,{recursive:true,force:true});});
