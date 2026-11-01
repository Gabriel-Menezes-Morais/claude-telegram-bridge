import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import { createTaskTracker, recordActivity, withActivityNotice, formatTaskStatus } from '../src/tracking.mjs';

const sid = '11111111-1111-4111-8111-111111111111';
function fixture(options={}) {
  const home=mkdtempSync(join(tmpdir(),'telegram-tracking-test-'));
  let clock=Date.parse('2026-11-01T12:00:00Z'), fail=false;
  const calls=[];
  const target={key:'aabbccdd',surface:'surf-aabbccdd-live',label:'Projeto',agent:'codex',cwd:home,sessionId:sid};
  const api=async(method,body)=>{calls.push({method,body});if(fail)throw Error('network test');return {ok:true,result:{message_id:calls.length}}};
  const create=()=>createTaskTracker({home,api,getChatId:()=>123,now:()=>clock,inactivityMs:10000,progressMs:2000,...options});
  const transcript=join(home,'.codex/sessions/2026/11/01',`rollout-${sid}.jsonl`);
  mkdirSync(dirname(transcript),{recursive:true});
  writeFileSync(transcript,JSON.stringify({type:'session_meta',payload:{id:sid,cwd:home}})+'\n');
  const append=(event)=>appendFileSync(transcript,JSON.stringify({timestamp:new Date(clock).toISOString(),...event})+'\n');
  return {home,target,calls,create,transcript,append,get now(){return clock},advance(ms){clock+=ms},fail(value){fail=value},cleanup(){assert.equal(dirname(resolve(home)),resolve(tmpdir()));assert.ok(basename(home).startsWith('telegram-tracking-test-'));rmSync(home,{recursive:true,force:true})}};
}
const entries=f=>({[f.target.key]:f.target});
const native=(f,state='working')=>[{surfaceId:f.target.surface,state,sessionId:sid,updatedAt:Date.parse('2026-11-01T12:00:00Z')}];

test('receipt progresses received to sent but an already-working native state is not acceptance',async()=>{
  const f=fixture();try{
    const tracker=f.create(),receipt=await tracker.received(f.target);
    assert.match(receipt.marker,/^tg:[a-f0-9]{12}$/);
    assert.equal(tracker.status(f.target.surface)[0].phase,'received');
    await tracker.submitted(receipt.id);
    await tracker.poll({entries:entries(f),states:native(f)});
    assert.equal(tracker.status(f.target.surface)[0].phase,'sent');
    assert.match(formatTaskStatus(tracker.status()[0]),/aguardando sinal/i);
    assert.equal(f.calls[0].method,'sendMessage');
    assert.ok(f.calls[0].body.reply_markup.inline_keyboard.flat().some(b=>b.callback_data===`tr:status:aabbccdd:${receipt.id}`));
  }finally{f.cleanup()}
});
test('a matching Codex user marker plus subsequent assistant activity proves processing',async()=>{
  const f=fixture();try{
    const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
    f.append({type:'event_msg',payload:{type:'user_message',message:'tarefa '+r.marker}});
    await tracker.poll({entries:entries(f),states:native(f)});
    assert.equal(tracker.status()[0].phase,'sent');
    f.advance(1000);f.append({type:'event_msg',payload:{type:'agent_reasoning',text:'internal content must not be persisted'}});
    await tracker.poll({entries:entries(f),states:native(f)});
    assert.equal(tracker.status()[0].phase,'processing');
    const stored=readFileSync(join(f.home,'.claude/telegram-tasks.json'),'utf8');
    assert.doesNotMatch(stored,/internal content|tarefa/);
  }finally{f.cleanup()}
});
test('Codex response-item assistant/reasoning records prove processing without exposing their content',async()=>{
  for (const payload of [{type:'message',role:'assistant',content:[{type:'output_text',text:'private response'}]},{type:'reasoning',encrypted_content:'private encrypted content'}]) {
    const f=fixture();try{
      const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
      f.append({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:r.marker}]}});
      f.append({type:'response_item',payload});await tracker.poll({entries:entries(f),states:native(f)});
      assert.equal(tracker.status()[0].phase,'processing');
      assert.doesNotMatch(readFileSync(join(f.home,'.claude/telegram-tasks.json'),'utf8'),/private response|private encrypted/);
    }finally{f.cleanup()}
  }
});
test('fresh Claude prompt hook with the unique marker confirms only the matching receipt',async()=>{
  const f=fixture();try{
    f.target.agent='claude';const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
    recordActivity({surface:f.target.surface,kind:'accepted',markers:['tg:ffffffffffff'],sessionId:sid},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f),states:native(f)});assert.equal(tracker.status()[0].phase,'sent');
    recordActivity({surface:f.target.surface,kind:'accepted',markers:[r.marker],sessionId:sid},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f),states:native(f)});assert.equal(tracker.status()[0].phase,'processing');
  }finally{f.cleanup()}
});
test('completed and permission announcements update cards without duplicate alerts',async()=>{
  const f=fixture();try{
    const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
    recordActivity({surface:f.target.surface,kind:'blocked',announced:true,sessionId:sid},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f),states:native(f,'blocked')});assert.equal(tracker.status()[0].phase,'blocked');
    const count=f.calls.filter(c=>c.method==='sendMessage').length;
    f.advance(1000);recordActivity({surface:f.target.surface,kind:'completed',announced:true,sessionId:sid},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f),states:native(f,'done')});assert.equal(tracker.status()[0].phase,'completed');
    assert.equal(f.calls.filter(c=>c.method==='sendMessage').length,count);
    await tracker.poll({entries:entries(f),states:native(f,'done')});assert.equal(f.calls.filter(c=>c.method==='sendMessage').length,count);
  }finally{f.cleanup()}
});
test('failed existing notifier permits one fallback intervention alert',async()=>{
  const f=fixture();try{
    const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
    recordActivity({surface:f.target.surface,kind:'blocked',announced:false,sessionId:sid},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f),states:native(f,'blocked')});
    await tracker.poll({entries:entries(f),states:native(f,'blocked')});
    assert.equal(f.calls.filter(c=>c.method==='sendMessage'&&/interven|permiss/i.test(c.body.text)).length,1);
  }finally{f.cleanup()}
});
test('inactivity alert is once per quiet episode and only after observable processing',async()=>{
  const f=fixture();try{
    const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
    f.advance(15000);await tracker.poll({entries:entries(f),states:native(f)});
    assert.equal(f.calls.filter(c=>c.method==='sendMessage'&&/sem atividade/i.test(c.body.text)).length,0);
    recordActivity({surface:f.target.surface,kind:'accepted',markers:[r.marker]},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f),states:native(f)});f.advance(10001);
    await tracker.poll({entries:entries(f),states:native(f)});await tracker.poll({entries:entries(f),states:native(f)});
    assert.equal(f.calls.filter(c=>c.method==='sendMessage'&&/sem atividade/i.test(c.body.text)).length,1);
    f.advance(1000);recordActivity({surface:f.target.surface,kind:'progress',tool:'Write'},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f),states:native(f)});f.advance(10001);await tracker.poll({entries:entries(f),states:native(f)});
    assert.equal(f.calls.filter(c=>c.method==='sendMessage'&&/sem atividade/i.test(c.body.text)).length,2);
  }finally{f.cleanup()}
});
test('meaningful tool progress is aggregated and throttled',async()=>{
  const f=fixture();try{
    const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
    recordActivity({surface:f.target.surface,kind:'accepted',markers:[r.marker]},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f),states:native(f)});f.advance(2100);
    f.append({type:'response_item',payload:{type:'function_call',name:'write_file',call_id:'call-1'}});
    f.append({type:'response_item',payload:{type:'function_call_output',call_id:'call-1',output:'private output'}});
    await tracker.poll({entries:entries(f),states:native(f)});
    const notice=f.calls.filter(c=>c.method==='sendMessage'&&/Etapa registrada/i.test(c.body.text));assert.equal(notice.length,1);assert.match(notice[0].body.text,/write_file/);assert.doesNotMatch(notice[0].body.text,/private output/);
    await tracker.poll({entries:entries(f),states:native(f)});assert.equal(f.calls.filter(c=>c.method==='sendMessage'&&/Etapa registrada/i.test(c.body.text)).length,1);
  }finally{f.cleanup()}
});
test('missing active terminal is closed rather than labeled stuck; offline does not close tasks',async()=>{
  const f=fixture();try{
    const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
    await tracker.poll({offline:true,entries:{},states:[]});assert.equal(tracker.status()[0].phase,'sent');
    await tracker.poll({entries:{},states:[]});assert.equal(tracker.status()[0].phase,'closed');
    assert.equal(f.calls.filter(c=>/sem atividade/i.test(c.body.text)).length,0);
  }finally{f.cleanup()}
});
test('temporarily unrecognized agent is not closed while its physical terminal is present',async()=>{
  const f=fixture();try{
    const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
    await tracker.poll({entries:{},states:[],presentSurfaces:[f.target.surface]});
    assert.equal(tracker.status()[0].phase,'sent');
  }finally{f.cleanup()}
});
test('already-running manual agents get tool progress and inactivity notices without a Telegram receipt',async()=>{
  const f=fixture();try{
    const tracker=f.create();await tracker.poll({entries:entries(f),states:native(f)});
    f.advance(2100);f.append({type:'response_item',payload:{type:'function_call',name:'build_project',call_id:'manual'}});
    f.append({type:'response_item',payload:{type:'function_call_output',call_id:'manual',output:'private'}});
    await tracker.poll({entries:entries(f),states:native(f)});
    assert.equal(f.calls.filter(c=>c.method==='sendMessage'&&/Etapa registrada.*build_project/s.test(c.body.text)).length,1);
    f.advance(10001);await tracker.poll({entries:entries(f),states:native(f)});
    assert.equal(f.calls.filter(c=>c.method==='sendMessage'&&/sem atividade/i.test(c.body.text)).length,1);
  }finally{f.cleanup()}
});
test('receipt persistence survives restart and API failures never reject delivery methods',async()=>{
  const f=fixture();try{
    f.fail(true);const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
    const restarted=f.create();assert.equal(restarted.status()[0].phase,'sent');
    await restarted.failed(r.id,'Texto colado, envio nao confirmado');assert.equal(restarted.status()[0].phase,'failed');
  }finally{f.cleanup()}
});
test('all overlapping receipts are correlated independently and completed together only after acceptance',async()=>{
  const f=fixture();try{
    const tracker=f.create(),first=await tracker.received(f.target);await tracker.submitted(first.id);
    const second=await tracker.received(f.target);await tracker.submitted(second.id);
    recordActivity({surface:f.target.surface,kind:'accepted',markers:[second.marker]},{home:f.home,now:()=>f.now});
    f.append({type:'event_msg',payload:{type:'user_message',message:first.marker}});
    f.append({type:'event_msg',payload:{type:'agent_message',message:'response'}});
    await tracker.poll({entries:entries(f),states:native(f)});
    assert.equal(tracker.status().filter(t=>t.phase==='processing').length,2);
    const third=await tracker.received(f.target);await tracker.submitted(third.id);
    f.advance(1);recordActivity({surface:f.target.surface,kind:'completed',announced:true,sessionId:sid},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f),states:native(f,'done')});
    const states=tracker.status();
    assert.equal(states.find(t=>t.id===third.id).phase,'sent');
    assert.equal(states.filter(t=>t.phase==='completed').length,2);
    const restarted=f.create();assert.equal(restarted.status().filter(t=>t.phase==='completed').length,2);
  }finally{f.cleanup()}
});
test('a hook arriving before submission acknowledgement is never downgraded to sent',async()=>{
  const f=fixture();try{
    const tracker=f.create(),r=await tracker.received(f.target);
    recordActivity({surface:f.target.surface,kind:'accepted',markers:[r.marker]},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f),states:native(f)});
    await tracker.submitted(r.id);assert.equal(tracker.status()[0].phase,'processing');
  }finally{f.cleanup()}
});
test('new-session completion and provider replacement cannot finish a prior receipt',async()=>{
  for (const agent of ['codex','claude']) {
    const f=fixture();try{
      const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
      recordActivity({surface:f.target.surface,kind:'accepted',sessionId:sid,markers:[r.marker]},{home:f.home,now:()=>f.now});
      await tracker.poll({entries:entries(f),states:native(f)});assert.equal(tracker.status()[0].phase,'processing');
      f.advance(1);const other='22222222-2222-4222-8222-222222222222',entry={...f.target,agent,sessionId:other};
      recordActivity({surface:f.target.surface,kind:'completed',sessionId:other,announced:true},{home:f.home,now:()=>f.now});
      await tracker.poll({entries:{[entry.key]:entry},states:[{surfaceId:entry.surface,state:'done',sessionId:other}]});
      assert.equal(tracker.status()[0].phase,'replaced');assert.match(formatTaskStatus(tracker.status()[0]),/conversa.*alterada/i);
    }finally{f.cleanup()}
  }
});
test('manual watcher resets transcript path and cursor when the same pane changes session',async()=>{
  const f=fixture();try{
    const tracker=f.create();await tracker.poll({entries:entries(f),states:native(f)});
    const other='22222222-2222-4222-8222-222222222222',path=join(dirname(f.transcript),`rollout-${other}.jsonl`);
    writeFileSync(path,JSON.stringify({type:'session_meta',payload:{id:other,cwd:f.home}})+'\n');
    const entry={...f.target,sessionId:other};f.advance(10);
    await tracker.poll({entries:{[entry.key]:entry},states:[{surfaceId:entry.surface,state:'working',sessionId:other}]});
    const state=JSON.parse(readFileSync(join(f.home,'.claude/telegram-tasks.json'),'utf8'));
    assert.equal(state.watches[entry.surface].transcriptPath,path);assert.equal(state.watches[entry.surface].transcriptOffset,statSync(path).size);
  }finally{f.cleanup()}
});
test('bounded UTF-8 tails retain byte-accurate cursor and do not replay progress',async()=>{
  const f=fixture();try{
    const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
    f.append({type:'event_msg',payload:{type:'agent_reasoning',text:'ação'.repeat(100000)}});
    f.append({type:'event_msg',payload:{type:'user_message',message:r.marker}});
    f.append({type:'event_msg',payload:{type:'agent_message',message:'resposta'}});
    await tracker.poll({entries:entries(f),states:native(f)});
    assert.equal(tracker.status()[0].phase,'processing');
    assert.equal(tracker.status()[0].transcriptOffset,statSync(f.transcript).size);
    const before=tracker.status()[0].lastActivityAt;f.advance(1000);
    await tracker.poll({entries:entries(f),states:native(f)});assert.equal(tracker.status()[0].lastActivityAt,before);
  }finally{f.cleanup()}
});
test('notice wrapper emits unique pending/final events and preserves thrown failures',async()=>{
  const f=fixture();try{
    await withActivityNotice({surface:f.target.surface,kind:'completed'},async()=>{}, {home:f.home,now:()=>f.now});
    await assert.rejects(withActivityNotice({surface:f.target.surface,kind:'blocked'},async()=>{throw Error('original')},{home:f.home,now:()=>f.now}),/original/);
    const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
    await tracker.poll({entries:entries(f),states:native(f,'blocked')});
    assert.ok(existsSync(join(f.home,'.claude/telegram-tasks.json')));
  }finally{f.cleanup()}
});
test('failed intervention push is retained and retried once after connection recovers',async()=>{
  const f=fixture();try{
    const tracker=f.create();await tracker.poll({entries:entries(f),states:native(f)});
    f.fail(true);recordActivity({surface:f.target.surface,kind:'blocked',announced:false,sessionId:sid},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f),states:native(f,'blocked')});const before=f.calls.length;
    f.fail(false);await tracker.poll({entries:entries(f),states:native(f,'blocked')});
    assert.equal(f.calls.slice(before).filter(c=>c.method==='sendMessage'&&/interven|permiss/i.test(c.body.text)).length,1);
    const sent=f.calls.length;await tracker.poll({entries:entries(f),states:native(f,'blocked')});assert.equal(f.calls.length,sent);
  }finally{f.cleanup()}
});
test('manual watcher status is available and a previously unknown task adopts its session',async()=>{
  const f=fixture();try{
    const tracker=f.create();await tracker.poll({entries:entries(f),states:native(f)});
    assert.equal(tracker.watchStatus(f.target.surface).phase,'processing');assert.ok(tracker.watchStatus(f.target.key).lastActivityAt);
    const target={...f.target};delete target.sessionId;const r=await tracker.received(target);await tracker.submitted(r.id);
    await tracker.poll({entries:entries(f),states:native(f)});assert.equal(tracker.status()[0].phase,'sent');assert.equal(tracker.status()[0].sessionId,sid);
  }finally{f.cleanup()}
});
test('watch control tokens expire on identity replacement while receipt bindings retain the old identity',async()=>{
  const f=fixture();try{
    const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
    await tracker.poll({entries:entries(f),states:native(f)});
    const old=tracker.watchStatus(f.target.surface).actionId;
    assert.equal(tracker.actionTarget(f.target.key,old).sessionId,sid);
    const other='22222222-2222-4222-8222-222222222222',entry={...f.target,agent:'claude',sessionId:other};
    await tracker.poll({entries:{[entry.key]:entry},states:[{surfaceId:entry.surface,state:'working',sessionId:other}]});
    assert.equal(tracker.actionTarget(entry.key,old),null);
    const current=tracker.watchStatus(entry.surface).actionId;assert.notEqual(current,old);
    assert.equal(tracker.actionTarget(entry.key,current).sessionId,other);
    const receipt=tracker.actionTarget(entry.key,r.id);assert.equal(receipt.sessionId,sid);assert.equal(receipt.agent,'codex');assert.equal(receipt.phase,'replaced');
    assert.ok(f.calls[0].body.reply_markup.inline_keyboard.flat().every(b=>b.callback_data.length<=64));
  }finally{f.cleanup()}
});
