import test from 'node:test';
import assert from 'node:assert/strict';
import { claudeInvocation, ingestClaudeEvent, providerEnvironment, safeProvider, shellQuote, sshTarget } from '../server/core.mjs';

test('provider credentials stay out of the browser state and enter only the child environment', () => {
  const provider = { id:'p1', name:'Provider', baseUrl:'https://example.com', apiKey:'secret-value', model:'custom-model', authType:'authToken' };
  assert.equal(JSON.stringify(safeProvider(provider)).includes('secret-value'), false);
  assert.equal(providerEnvironment(provider).ANTHROPIC_AUTH_TOKEN, 'secret-value');
  assert.equal(providerEnvironment(provider).ANTHROPIC_MODEL, 'custom-model');
});

test('remote paths and arguments are shell quoted', () => {
  const project = { kind:'ssh', path:"/home/me/a'b; touch /tmp/unsafe", hostId:'h' };
  const host = { hostname:'server.example', user:'dev', port:2222 };
  const thread = { id:'00000000-0000-4000-8000-000000000001', permissionMode:'auto' };
  const command = claudeInvocation(project,host,thread,null,'prompt');
  assert.equal(command.command,'ssh');
  assert.deepEqual(command.args.slice(0,2),['-T','-o']);
  assert.equal(command.args.at(-2),'dev@server.example');
  assert.ok(command.args.at(-1).includes(shellQuote(project.path)));
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
  assert.throws(() => sshTarget({ hostname:'-oProxyCommand=evil' }));
});

test('stream deltas are not duplicated by the complete assistant message', () => {
  const turn = { content:'', activities:[] }, stream = { sawDelta:false, sessionId:null };
  ingestClaudeEvent(turn,{ type:'stream_event', event:{ type:'message_start' } },stream);
  ingestClaudeEvent(turn,{ type:'stream_event', event:{ type:'content_block_delta', delta:{ type:'text_delta', text:'Hello' } } },stream);
  ingestClaudeEvent(turn,{ type:'assistant', message:{ content:[{ type:'text', text:'Hello' },{ type:'tool_use', id:'t1', name:'Read', input:{file_path:'a'} }] } },stream);
  ingestClaudeEvent(turn,{ type:'user', message:{ content:[{ type:'tool_result', tool_use_id:'t1', content:'done' }] } },stream);
  ingestClaudeEvent(turn,{ type:'result', session_id:'sid', duration_ms:1234, total_cost_usd:0.1 },stream);
  assert.equal(turn.content,'Hello');
  assert.equal(turn.activities[0].status,'done');
  assert.equal(stream.sessionId,'sid');
});
