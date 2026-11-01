import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import { createTaskTracker, recordActivity, withActivityNotice, formatTaskStatus, finalAnswerHash, finalAnswerParts } from '../src/tracking.mjs';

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

test('genuine Codex completion recovers the full answer without native state or Stop hook',async()=>{
  const f=fixture();try{
    const tracker=f.create();await tracker.poll({entries:entries(f)});
    f.append({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'Resposta final real.'}]}});
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Resposta final real.'}});
    await tracker.poll({entries:entries(f)});assert.equal(f.calls.length,0);
    f.advance(20001);await tracker.poll({entries:entries(f)});
    const messages=f.calls.filter(c=>c.method==='sendMessage');
    assert.equal(messages.length,1);assert.match(messages[0].body.text,/Resposta final real\./);assert.match(messages[0].body.text,/\[s:aabbccdd\]/);
    assert.equal(tracker.watchStatus(f.target.surface).phase,'completed');
    assert.doesNotMatch(readFileSync(join(f.home,'.claude/telegram-tasks.json'),'utf8'),/Resposta final real/);
    await f.create().poll({entries:entries(f)});assert.equal(f.calls.length,1);
  }finally{f.cleanup()}
});

test('historical completions baseline without replay and assistant prose alone never completes',async()=>{
  const f=fixture();try{
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Resposta histórica'}});
    const tracker=f.create();await tracker.poll({entries:entries(f)});f.advance(30000);
    f.append({type:'event_msg',payload:{type:'agent_message',message:'Ainda trabalhando'}});
    await tracker.poll({entries:entries(f)});f.advance(30000);await tracker.poll({entries:entries(f)});
    assert.equal(f.calls.filter(c=>c.method==='sendMessage'&&/Resposta histórica|Ainda trabalhando/.test(c.body.text)).length,0);
  }finally{f.cleanup()}
});

test('upgrading legacy activity-only cursors baselines finals instead of replaying previously notified history',async()=>{
  const f=fixture();try{
    const tracker=f.create();await tracker.poll({entries:entries(f)});
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Resposta de antes da atualização'}});
    const path=join(f.home,'.claude/telegram-tasks.json'),stored=JSON.parse(readFileSync(path,'utf8'));
    stored.version=1;writeFileSync(path,JSON.stringify(stored));
    const upgraded=f.create();await upgraded.poll({entries:entries(f)});f.advance(30000);await upgraded.poll({entries:entries(f)});
    assert.equal(f.calls.length,0);
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Resposta depois da atualização'}});
    await upgraded.poll({entries:entries(f)});f.advance(20001);await upgraded.poll({entries:entries(f)});
    assert.equal(f.calls.length,1);assert.match(f.calls[0].body.text,/depois da atualização/);
  }finally{f.cleanup()}
});

test('recovered multipart finals resume only unacknowledged parts after restart',async()=>{
  const f=fixture();try{
    let sends=0, reject=true;
    const api=async(method,body)=>{f.calls.push({method,body});if(method==='sendMessage'&&++sends===2&&reject)return {ok:false};return {ok:true,result:{message_id:f.calls.length}}};
    const create=()=>createTaskTracker({home:f.home,api,getChatId:()=>123,now:()=>f.now});
    const tracker=create();await tracker.poll({entries:entries(f)});
    const body='Resposta completa '+('á😀'.repeat(4000));
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:body}});
    await tracker.poll({entries:entries(f)});f.advance(20001);await tracker.poll({entries:entries(f)});
    assert.equal(sends,2);const first=f.calls[0].body.text;
    reject=false;await create().poll({entries:entries(f)});
    assert.equal(f.calls.filter(c=>c.body.text===first).length,1);
    assert.ok(f.calls.every(c=>c.body.text.length<=4096));
    assert.doesNotMatch(readFileSync(join(f.home,'.claude/telegram-tasks.json'),'utf8'),/Resposta completa/);
  }finally{f.cleanup()}
});

test('a receipt is completed when acceptance, assistant text and genuine completion arrive in one poll',async()=>{
  const f=fixture();try{
    const tracker=f.create(),r=await tracker.received(f.target);await tracker.submitted(r.id);
    f.append({type:'event_msg',payload:{type:'user_message',message:r.marker}});
    f.append({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'Resposta do recibo'}]}});
    f.append({type:'event_msg',payload:{type:'task_complete'}});
    await tracker.poll({entries:entries(f)});
    assert.equal(tracker.status()[0].phase,'completed');
    f.advance(20001);await tracker.poll({entries:entries(f)});
    assert.equal(f.calls.filter(c=>c.method==='sendMessage'&&/Resposta do recibo/.test(c.body.text)).length,1);
  }finally{f.cleanup()}
});

test('a newly discovered session recovers a receipt final from its unique marker without replaying earlier history',async()=>{
  const f=fixture();try{
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Final histórico de outro turno'}});
    const tracker=f.create(),r=await tracker.received({...f.target,sessionId:undefined});await tracker.submitted(r.id);
    f.append({type:'event_msg',payload:{type:'user_message',message:r.marker}});
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Resposta da sessão descoberta'}});
    await tracker.poll({entries:entries(f)});f.advance(20001);await tracker.poll({entries:entries(f)});
    assert.equal(tracker.status()[0].phase,'completed');
    const messages=f.calls.filter(c=>c.method==='sendMessage'&&/Final histórico|Resposta da sessão/.test(c.body.text));
    assert.equal(messages.length,1);assert.match(messages[0].body.text,/sessão descoberta/);
  }finally{f.cleanup()}
});

test('Claude end_turn and Stop summary provide one final answer, while tool_use is intermediate',async()=>{
  const f=fixture();try{
    f.target.agent='claude';
    const path=join(f.home,'.claude/projects/project',`${sid}.jsonl`);mkdirSync(dirname(path),{recursive:true});writeFileSync(path,'');
    const append=event=>appendFileSync(path,JSON.stringify({timestamp:new Date(f.now).toISOString(),...event})+'\n');
    const tracker=f.create();await tracker.poll({entries:entries(f)});
    append({type:'assistant',message:{role:'assistant',stop_reason:'tool_use',content:[{type:'text',text:'Vou conferir.'}]}});
    await tracker.poll({entries:entries(f)});f.advance(21000);await tracker.poll({entries:entries(f)});
    assert.equal(f.calls.filter(c=>/Vou conferir/.test(c.body.text)).length,0);
    append({type:'assistant',message:{role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'Resposta Claude completa.'}]}});
    append({type:'system',subtype:'stop_hook_summary'});
    await tracker.poll({entries:entries(f)});f.advance(20001);await tracker.poll({entries:entries(f)});
    assert.equal(f.calls.filter(c=>/Resposta Claude completa/.test(c.body.text)).length,1);
  }finally{f.cleanup()}
});

test('pending Stop delays recovery and a successful hashed hook prevents duplicates before and after restart',async()=>{
  for(const timing of ['before','after']){
    const f=fixture();try{
      const tracker=f.create(),body='Final pelo hook',answerHash=finalAnswerHash(body);
      await tracker.poll({entries:entries(f)});
      const completion=()=>recordActivity({surface:f.target.surface,sessionId:sid,kind:'completed',answerHash,answerNext:1,answerParts:1,announced:true},{home:f.home,now:()=>f.now});
      if(timing==='before')completion();
      f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:body}});
      recordActivity({surface:f.target.surface,sessionId:sid,kind:'completed_pending',answerHash},{home:f.home,now:()=>f.now});
      await tracker.poll({entries:entries(f)});f.advance(21000);await tracker.poll({entries:entries(f)});
      assert.equal(f.calls.length,0);
      if(timing==='after')completion();
      await tracker.poll({entries:entries(f)});f.advance(30001);await f.create().poll({entries:entries(f)});
      assert.equal(f.calls.length,0);
    }finally{f.cleanup()}
  }
});

test('a delayed successful hook only acknowledges its own final hash',async()=>{
  const f=fixture();try{
    const tracker=f.create();await tracker.poll({entries:entries(f)});
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Primeira resposta'}});
    await tracker.poll({entries:entries(f)});f.advance(1000);
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Segunda resposta'}});
    await tracker.poll({entries:entries(f)});f.advance(1000);
    recordActivity({surface:f.target.surface,sessionId:sid,kind:'completed',answerHash:finalAnswerHash('Primeira resposta'),answerNext:1,answerParts:1,announced:true},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f)});f.advance(20001);await tracker.poll({entries:entries(f)});
    assert.deepEqual(f.calls.map(c=>c.body.text),finalAnswerParts('Segunda resposta',f.target.key));
  }finally{f.cleanup()}
});

test('a previous-turn completion hook cannot finish the next accepted receipt',async()=>{
  const f=fixture();try{
    const tracker=f.create();await tracker.poll({entries:entries(f)});
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Turno anterior'}});
    await tracker.poll({entries:entries(f)});f.advance(1000);
    const receipt=await tracker.received(f.target);await tracker.submitted(receipt.id);
    f.append({type:'event_msg',payload:{type:'user_message',message:receipt.marker}});
    f.append({type:'event_msg',payload:{type:'agent_reasoning',text:'trabalhando no segundo turno'}});
    await tracker.poll({entries:entries(f)});f.advance(1000);
    recordActivity({surface:f.target.surface,sessionId:sid,kind:'completed',answerHash:finalAnswerHash('Turno anterior'),announced:true},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f)});
    assert.equal(tracker.status()[0].phase,'processing');assert.equal(tracker.watchStatus(f.target.surface).phase,'processing');
  }finally{f.cleanup()}
});

test('wmux offline polling recovers proven finals and acknowledges hooks without inventing liveness',async()=>{
  const f=fixture();try{
    const tracker=f.create();await tracker.poll({entries:entries(f)});
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Final com renderer offline'}});
    await tracker.poll({offline:true});f.advance(20001);await tracker.poll({offline:true});
    assert.deepEqual(f.calls.map(c=>c.body.text),finalAnswerParts('Final com renderer offline',f.target.key));
    assert.equal(tracker.watchStatus(f.target.surface).offline,true);
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Final já entregue pelo hook'}});
    recordActivity({surface:f.target.surface,sessionId:sid,kind:'completed',answerHash:finalAnswerHash('Final já entregue pelo hook'),announced:true},{home:f.home,now:()=>f.now});
    await tracker.poll({offline:true});f.advance(20001);await f.create().poll({offline:true});
    assert.equal(f.calls.length,1);
    await tracker.poll({entries:{}});assert.equal(tracker.watchStatus(f.target.surface).phase,'closed');
    await tracker.poll({offline:true});assert.equal(tracker.watchStatus(f.target.surface).phase,'closed');
  }finally{f.cleanup()}
});

test('explicit latest-answer reads remain bound, include acknowledged and uncertain finals, and work offline or closed',async()=>{
  const f=fixture();try{
    const tracker=f.create(),receipt=await tracker.received(f.target);await tracker.submitted(receipt.id);
    f.append({type:'event_msg',payload:{type:'user_message',message:receipt.marker}});
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Final conhecido'}});
    recordActivity({surface:f.target.surface,sessionId:sid,kind:'completed',answerHash:finalAnswerHash('Final conhecido'),announced:true},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f)});
    const token=tracker.watchStatus(f.target.surface).actionId;
    assert.equal(tracker.readFinalAnswer(f.target.key,receipt.id).body,'Final conhecido');
    assert.equal(tracker.readFinalAnswer(f.target.key,token).sessionId,sid);
    assert.equal(tracker.readFinalAnswer(f.target.key,'ffffffffffff'),null);
    f.advance(1);f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Final incerto recuperável'}});
    recordActivity({surface:f.target.surface,sessionId:sid,kind:'completed',answerHash:finalAnswerHash('Final incerto recuperável'),answerUncertain:true,announced:false},{home:f.home,now:()=>f.now});
    await tracker.poll({offline:true});
    assert.equal(tracker.readFinalAnswer(f.target.key,token).answerUncertain,true);
    await tracker.poll({entries:{}});
    assert.equal(tracker.readFinalAnswer(f.target.key,token).body,'Final incerto recuperável');
    f.target.agent='claude';f.target.sessionId='22222222-2222-4222-8222-222222222222';
    await tracker.poll({entries:entries(f)});
    assert.equal(tracker.readFinalAnswer(f.target.key,token),null);
    assert.equal(tracker.readFinalAnswer(f.target.key,receipt.id).body,'Final incerto recuperável');
  }finally{f.cleanup()}
});

test('explicit final retrieval can read acknowledged historical output without enqueueing or exposing intermediate text',async()=>{
  const f=fixture();try{
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Final histórico solicitado'}});
    f.append({type:'event_msg',payload:{type:'agent_message',message:'Mensagem intermediária atual'}});
    const tracker=f.create();await tracker.poll({entries:entries(f)});
    const final=tracker.readFinalAnswer(f.target.key);
    assert.equal(final.body,'Final histórico solicitado');assert.equal(f.calls.length,0);
    assert.doesNotMatch(readFileSync(join(f.home,'.claude/telegram-tasks.json'),'utf8'),/Final histórico solicitado|Mensagem intermediária/);
  }finally{f.cleanup()}
});

test('failed partial hooks resume their acknowledged prefix using shared chunks and monotonic checkpoints',async()=>{
  const f=fixture();try{
    const tracker=f.create(),body='Prefixo '+('á😀'.repeat(4000)),answerHash=finalAnswerHash(body),parts=finalAnswerParts(body,f.target.key);
    await tracker.poll({entries:entries(f)});
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:body}});
    for(const answerNext of [2,1])recordActivity({surface:f.target.surface,sessionId:sid,kind:'completed_pending',answerHash,answerNext,answerParts:parts.length},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f)});f.advance(30001);await f.create().poll({entries:entries(f)});
    assert.deepEqual(f.calls.map(c=>c.body.text),parts.slice(2));
  }finally{f.cleanup()}
});

test('ambiguous hook delivery is explicit and is never blindly resent after restart',async()=>{
  const f=fixture();try{
    const tracker=f.create(),body='Entrega incerta',answerHash=finalAnswerHash(body);
    await tracker.poll({entries:entries(f)});
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:body}});
    recordActivity({surface:f.target.surface,sessionId:sid,kind:'completed',answerHash,answerUncertain:true,announced:false},{home:f.home,now:()=>f.now});
    await tracker.poll({entries:entries(f)});f.advance(40000);const restarted=f.create();await restarted.poll({entries:entries(f)});
    assert.equal(f.calls.length,0);assert.equal(restarted.watchStatus(f.target.surface).answerUncertain,true);
  }finally{f.cleanup()}
});

test('uncertain fallback HTTP outcomes are persisted and not blindly resent',async()=>{
  const f=fixture();try{
    let sends=0;
    const api=async()=>{sends++;throw Object.assign(Error('response lost'),{deliveryUnknown:true})};
    const create=()=>createTaskTracker({home:f.home,api,getChatId:()=>123,now:()=>f.now});
    const tracker=create();await tracker.poll({entries:entries(f)});
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Final incerto'}});
    await tracker.poll({entries:entries(f)});f.advance(20001);await tracker.poll({entries:entries(f)});
    const restarted=create();await restarted.poll({entries:entries(f)});
    assert.equal(sends,1);assert.equal(restarted.watchStatus(f.target.surface).answerUncertain,true);
  }finally{f.cleanup()}
});

test('large final records are recovered in full without splitting surrogate pairs or persisting bodies',async()=>{
  const f=fixture();try{
    const tracker=f.create(),body='Texto integral '+('á😀'.repeat(90000));
    await tracker.poll({entries:entries(f)});
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:body}});
    await tracker.poll({entries:entries(f)});f.advance(20001);await f.create().poll({entries:entries(f)});
    const parts=f.calls.map(c=>c.body.text);
    assert.deepEqual(parts,finalAnswerParts(body,f.target.key));
    assert.ok(parts.every(part=>part.length<=4096&&!/[\uD800-\uDBFF]\n/.test(part)));
    assert.doesNotMatch(readFileSync(join(f.home,'.claude/telegram-tasks.json'),'utf8'),/Texto integral/);
    assert.equal(finalAnswerHash('a\r\nb '),finalAnswerHash(' a\nb'));
    assert.deepEqual(finalAnswerParts('fora do wmux',''),['fora do wmux']);
  }finally{f.cleanup()}
});

test('replacing the provider clears a pending answer and offline watch status retains cwd',async()=>{
  const f=fixture();try{
    const tracker=f.create();await tracker.poll({entries:entries(f)});
    assert.equal(tracker.watchStatus()[0].cwd,f.home);
    f.append({type:'event_msg',payload:{type:'task_complete',last_agent_message:'Final da sessão anterior'}});
    await tracker.poll({entries:entries(f)});f.advance(20001);
    await tracker.poll({entries:{[f.target.key]:{...f.target,agent:'claude',sessionId:undefined}}});
    assert.equal(f.calls.length,0);assert.equal(tracker.watchStatus(f.target.surface).sessionId,undefined);
  }finally{f.cleanup()}
});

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

test('overlapping receipt creation, polling and submission serialize one card creation',async()=>{
  const f=fixture();try{
    const calls=[];let release;
    const api=async(method,body)=>{calls.push({method,body});if(method==='sendMessage'&&calls.length===1)return new Promise(resolve=>{release=()=>resolve({ok:true,result:{message_id:41}})});return {ok:true,result:{message_id:41}}};
    const tracker=createTaskTracker({home:f.home,api,getChatId:()=>123,now:()=>f.now});
    const received=tracker.received(f.target);await new Promise(resolve=>setImmediate(resolve));
    const id=tracker.status()[0].id;
    const polled=tracker.poll({entries:entries(f)}),submitted=tracker.submitted(id);
    await new Promise(resolve=>setImmediate(resolve));release();await Promise.all([received,polled,submitted]);
    assert.equal(calls.filter(call=>call.method==='sendMessage').length,1);
    assert.ok(calls.some(call=>call.method==='editMessageText'&&/aguardando sinal/.test(call.body.text)));
    assert.equal(tracker.status()[0].messageId,41);
  }finally{f.cleanup()}
});

test('an uncertain initial card creation is not automatically posted again after polling or restart',async()=>{
  const f=fixture();try{
    let creates=0;
    const api=async()=>{creates++;throw Object.assign(Error('HTTP result lost'),{deliveryUnknown:true})};
    const create=()=>createTaskTracker({home:f.home,api,getChatId:()=>123,now:()=>f.now});
    const tracker=create(),receipt=await tracker.received(f.target);await tracker.submitted(receipt.id);
    await tracker.poll({entries:entries(f)});const restarted=create();await restarted.poll({entries:entries(f)});
    assert.equal(creates,1);assert.equal(restarted.status()[0].cardUncertain,true);
    assert.match(formatTaskStatus(restarted.status()[0]),/aguardando sinal/);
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

test('native quota reason blocks matching receipts, survives late hooks, alerts once and clears when work resumes',async()=>{
  const f=fixture();try{
    f.target.agent='claude';
    const tracker=f.create(),receipt=await tracker.received(f.target);await tracker.submitted(receipt.id);
    const reason='Limite semanal do Claude atingido. Reinicio informado pelo terminal: Nov 6, 1am (America/Sao_Paulo).';
    const blocked=[{...native(f,'blocked')[0],reason}];
    await tracker.poll({entries:entries(f),states:blocked});
    assert.equal(tracker.status()[0].phase,'blocked');assert.equal(tracker.status()[0].reason,reason);
    assert.equal(tracker.watchStatus(f.target.surface).reason,reason);
    recordActivity({surface:f.target.surface,sessionId:sid,kind:'accepted',markers:[receipt.marker]},{home:f.home,now:()=>f.now});
    recordActivity({surface:f.target.surface,sessionId:sid,kind:'progress',tool:'LateHook'},{home:f.home,now:()=>f.now});
    f.advance(30000);await tracker.poll({entries:entries(f),states:blocked});await tracker.poll({offline:true});
    assert.equal(tracker.status()[0].phase,'blocked');assert.equal(tracker.status()[0].reason,reason);
    assert.equal(tracker.watchStatus(f.target.surface).phase,'blocked');
    const notices=f.calls.filter(call=>call.method==='sendMessage'&&call.body.text.includes(reason));assert.equal(notices.length,1);
    await tracker.poll({entries:entries(f),states:native(f,'working')});
    assert.equal(tracker.watchStatus(f.target.surface).reason,undefined);
    assert.equal(tracker.status()[0].reason,undefined);assert.equal(tracker.status()[0].phase,'processing');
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
