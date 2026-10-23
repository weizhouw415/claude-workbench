import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';

test('two projects run independent Claude Code sessions and persist replies', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-workbench-test-'));
  const bin = path.join(temp, 'bin');
  const projectA = path.join(temp, 'project-a');
  const projectB = path.join(temp, 'project-b');
  await Promise.all([fs.mkdir(bin), fs.mkdir(projectA), fs.mkdir(projectB)]);
  const fake = `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('fake-claude 1.0'); process.exit(0); }
let input = ''; process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  const session = args[args.indexOf('--session-id') + 1] || args[args.indexOf('--resume') + 1];
  console.log(JSON.stringify({ type:'system', session_id:session }));
  setTimeout(() => {
    console.log(JSON.stringify({ type:'assistant', message:{ content:[{ type:'text', text:'Reply: '+input }] } }));
    console.log(JSON.stringify({ type:'result', session_id:session, duration_ms:120, total_cost_usd:0 }));
  }, 120);
});
`;
  await fs.writeFile(path.join(bin,'claude'),fake,{mode:0o755});
  const fakeSsh = `#!/usr/bin/env node
const args=process.argv.slice(2); const command=args.at(-1);
if(command==='claude --version') { console.log('remote-claude 1.0'); process.exit(0); }
if(command.startsWith('node -e "')) {
  const {spawnSync}=require('node:child_process');
  const result=spawnSync(process.execPath,['-e',command.slice('node -e "'.length,-1)],{encoding:'utf8'});
  process.stdout.write(result.stdout||'');process.stderr.write(result.stderr||'');process.exit(result.status??1);
}
let input='';process.stdin.on('data',chunk=>input+=chunk);
process.stdin.on('end',()=>{
  const session=command.match(/--session-id '([^']+)'/)?.[1];
  console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'SSH Reply: '+input}]}}));
  console.log(JSON.stringify({type:'result',session_id:session,duration_ms:50,total_cost_usd:0}));
});
`;
  await fs.writeFile(path.join(bin,'ssh'),fakeSsh,{mode:0o755});
  const ccDb=path.join(temp,'cc-switch.db');
  execFileSync('sqlite3',[ccDb,"CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT); INSERT INTO providers VALUES ('p1','claude','Test Provider','{\"env\":{\"ANTHROPIC_BASE_URL\":\"https://example.com\",\"ANTHROPIC_AUTH_TOKEN\":\"fake-secret\"},\"model\":\"test-model\"}');"]);
  const server = spawn(process.execPath,['server/index.mjs'],{
    cwd:path.resolve(import.meta.dirname,'..'),
    env:{...process.env,PORT:'0',CLAUDE_WORKBENCH_DATA_DIR:path.join(temp,'data'),CLAUDE_WORKBENCH_CCSWITCH_DB:ccDb,PATH:`${bin}:${process.env.PATH}`},
    stdio:['ignore','pipe','pipe']
  });
  t.after(async () => { server.kill('SIGTERM'); await Promise.race([once(server,'exit'),new Promise(r=>setTimeout(r,1000))]); await fs.rm(temp,{recursive:true,force:true}); });
  let output = '';
  server.stderr.on('data',chunk=>{output+=chunk;});
  const base = await new Promise((resolve,reject) => {
    const timer=setTimeout(()=>reject(new Error(`server did not start: ${output}`)),5000);
    server.stdout.on('data',chunk=>{ output+=chunk; const match=output.match(/http:\/\/127\.0\.0\.1:(\d+)/); if(match){clearTimeout(timer);resolve(match[0]);} });
    server.on('exit',code=>{clearTimeout(timer);reject(new Error(`server exited ${code}: ${output}`));});
  });
  async function request(route,method='GET',body) {
    const response=await fetch(base+route,{method,headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
    const value=await response.json(); assert.ok(response.ok,JSON.stringify(value)); return value;
  }
  const p1=await request('/api/projects','POST',{kind:'local',name:'A',path:projectA});
  const p2=await request('/api/projects','POST',{kind:'local',name:'B',path:projectB});
  const a=await request('/api/threads','POST',{projectId:p1.id});
  const b=await request('/api/threads','POST',{projectId:p2.id});
  await Promise.all([
    request(`/api/threads/${a.id}/messages`,'POST',{content:'alpha'}),
    request(`/api/threads/${b.id}/messages`,'POST',{content:'beta'})
  ]);
  let state;
  for(let i=0;i<50;i++) {
    state=await request('/api/bootstrap');
    if(state.threads.every(thread=>thread.status==='idle'))break;
    await new Promise(r=>setTimeout(r,50));
  }
  const threadA=state.threads.find(thread=>thread.id===a.id);
  const threadB=state.threads.find(thread=>thread.id===b.id);
  assert.equal(threadA.turns.at(-1).content,'Reply: alpha');
  assert.equal(threadB.turns.at(-1).content,'Reply: beta');
  assert.equal(threadA.claudeSessionId,a.id);
  assert.equal(threadB.claudeSessionId,b.id);
  const imported=await request('/api/providers/import-ccswitch','POST');
  assert.equal(imported.imported,1);
  const visible=await request('/api/bootstrap');
  assert.equal(visible.providers[0].name,'Test Provider');
  assert.equal(JSON.stringify(visible).includes('fake-secret'),false);
  const host=await request('/api/hosts','POST',{name:'Test SSH',hostname:'example.test',port:22});
  const folderName="远程 项目 a'b";
  await fs.mkdir(path.join(projectA,folderName));
  await fs.writeFile(path.join(projectA,'readme.txt'),'file content');
  const listing=await request(`/api/hosts/${host.id}/directories?path=${encodeURIComponent(projectA)}`);
  assert.equal(listing.path,await fs.realpath(projectA));
  assert.equal(listing.folders[0].name,folderName);
  const nested=await request(`/api/hosts/${host.id}/directories?path=${encodeURIComponent(listing.folders[0].path)}`);
  assert.deepEqual(nested.folders,[]);
  const invalid=await fetch(base+`/api/hosts/${host.id}/directories?path=relative`);
  assert.equal(invalid.status,400);
  assert.match((await invalid.json()).error,/绝对路径/);
  const passwordHost=await request('/api/hosts','POST',{name:'Password',hostname:'password.test',user:'dev',password:'ssh-secret'});
  assert.equal(passwordHost.hasPassword,true);
  assert.equal(JSON.stringify(await request('/api/bootstrap')).includes('ssh-secret'),false);
  const cleared=await request(`/api/hosts/${passwordHost.id}`,'PATCH',{...passwordHost,clearPassword:true});
  assert.equal(cleared.hasPassword,false);
  assert.equal(cleared.authType,'key');
  const windows=await request('/api/projects','POST',{kind:'ssh',path:'C:\\Users\\dev\\项目',hostId:host.id});
  assert.equal(windows.name,'项目');
  await request(`/api/projects/${windows.id}`,'DELETE');
  const tested=await request(`/api/hosts/${host.id}/test`,'POST');
  assert.equal(tested.version,'remote-claude 1.0');
  const remote=await request('/api/projects','POST',{kind:'ssh',name:'Remote',path:'/home/dev/project',hostId:host.id});
  const remoteThread=await request('/api/threads','POST',{projectId:remote.id});
  await request(`/api/threads/${remoteThread.id}/messages`,'POST',{content:'gamma'});
  let remoteState;
  for(let i=0;i<50;i++) {
    remoteState=await request('/api/bootstrap');
    if(remoteState.threads.find(thread=>thread.id===remoteThread.id)?.status==='idle')break;
    await new Promise(r=>setTimeout(r,50));
  }
  assert.equal(remoteState.threads.find(thread=>thread.id===remoteThread.id).turns.at(-1).content,'SSH Reply: gamma');
  const persisted=JSON.parse(await fs.readFile(path.join(temp,'data','state.json'),'utf8'));
  assert.equal(persisted.threads.length,3);
});
