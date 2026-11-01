import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { createPanel } from '../src/panel.mjs';
import { createTaskTracker, recordActivity, finalAnswerParts, finalAnswerHash } from '../src/tracking.mjs';

async function fixture(action) {
  const home = mkdtempSync(join(tmpdir(), 'telegram-panel-test-'));
  try {
    const cwd = join(home, 'project'); mkdirSync(cwd);
    writeFileSync(join(cwd, 'relatorio.pdf'), '%PDF-panel-test');
    const target = {surface:'surf-aabbccdd-live',label:'Projeto',alias:'principal',agent:'codex',sessionId:'session-test',cwd};
    let entries = {aabbccdd:target};
    const events=[],stops=[],uploads=[];
    const api=async(method,body)=>{events.push({method,body});return {ok:true,result:{message_id:events.length}};};
    const dependencies={home,api,getChatId:()=>123,getActive:()=>entries,refreshLive:async()=>entries,getProjects:()=>[{cwd,label:'Projeto'}],showSessions:async()=>events.push({method:'sessions'}),stopAgent:async(key)=>stops.push(key),sendFile:async(...args)=>uploads.push(args),getTracker:()=>({status:()=>[]})};
    const panel=createPanel(dependencies);
    const msg=(text,chat=123)=>({chat:{id:chat},text});
    const callback=(data,chat=123)=>({id:'q',message:{message_id:1,chat:{id:chat}},data});
    await action({home,cwd,target,panel,dependencies,events,stops,uploads,msg,callback,setEntries:value=>{entries=value;}});
  } finally {
    assert.equal(dirname(resolve(home)),resolve(tmpdir()));assert.ok(basename(home).startsWith('telegram-panel-test-'));rmSync(home,{recursive:true,force:true});
  }
}

test('home offers persistent controls and explicit destination',()=>fixture(async({panel,events,msg})=>{
  assert.equal(await panel.handleMessage(msg('/menu')),true);
  const home=events.find(e=>e.body?.reply_markup?.keyboard);
  assert.ok(home);assert.equal(home.body.reply_markup.is_persistent,true);
  assert.match(home.body.text,/Destino|Escolha/);
  assert.ok(home.body.reply_markup.keyboard.flat().some(b=>(b.text||b)==='Arquivos'));
}));

test('native quota block overrides a generic processing status and displays its reason',()=>fixture(async({dependencies,target,events})=>{
  const panel=createPanel({...dependencies,
    getStates:()=>[{surfaceId:target.surface,state:'blocked',reason:'Claude: weekly limit · resets Nov 6, 1am'}],
    getTracker:()=>({status:()=>[{...target,key:'aabbccdd',id:'112233445566',phase:'processing',lastProgress:'Ferramenta anterior'}]})});
  await panel.showStatus('aabbccdd');
  const text=events.at(-1).body.text;
  assert.match(text,/Aguardando sua interven/);
  assert.match(text,/weekly limit.*Nov 6/);
}));
test('selection persists and exposes the selected label across restart',()=>fixture(async({panel,dependencies,callback})=>{
  await panel.handleCallback(callback('ui:select:aabbccdd'));
  assert.equal(panel.selectedTarget().key,'aabbccdd');
  const reopened=createPanel(dependencies);
  assert.equal(reopened.selectedTarget().surface,'surf-aabbccdd-live');
}));
test('newly selected conversation adopts its first known session and persists it',()=>fixture(async({panel,dependencies,callback,setEntries,target})=>{
  setEntries({aabbccdd:{...target,sessionId:undefined}});
  await panel.handleCallback(callback('ui:select:aabbccdd'));
  setEntries({aabbccdd:target});
  assert.equal(panel.selectedTarget().staleSelection,undefined);
  assert.equal(panel.selectedTarget().sessionId,target.sessionId);
  assert.equal(createPanel(dependencies).selectedTarget().sessionId,target.sessionId);
  setEntries({aabbccdd:{...target,sessionId:'another-session'}});
  assert.equal(panel.selectedTarget().staleSelection,true);
  assert.equal(createPanel(dependencies).selectedTarget().staleSelection,true);
}));
test('unknown-session selection cannot adopt a replacement surface or provider',()=>fixture(async({panel,callback,setEntries,target})=>{
  setEntries({aabbccdd:{...target,sessionId:undefined}});
  await panel.handleCallback(callback('ui:select:aabbccdd'));
  setEntries({aabbccdd:{...target,surface:'surf-aabbccdd-replacement'}});
  assert.equal(panel.selectedTarget().staleSelection,true);
  setEntries({aabbccdd:{...target,agent:'claude'}});
  assert.equal(panel.selectedTarget().staleSelection,true);
}));
test('closed selection does not silently pick another agent',()=>fixture(async({panel,callback,setEntries})=>{
  await panel.handleCallback(callback('ui:select:aabbccdd'));
  setEntries({deadbeef:{surface:'surf-deadbeef-other',label:'Outro',agent:'claude'}});
  assert.equal(panel.selectedTarget().staleSelection,true);
}));
test('a reused pane running another provider requires a new explicit selection',()=>fixture(async({panel,callback,setEntries,target})=>{
  await panel.handleCallback(callback('ui:select:aabbccdd'));
  setEntries({aabbccdd:{...target,agent:'claude'}});
  assert.equal(panel.selectedTarget().staleSelection,true);
}));
test('old receipt controls cannot interrupt a replacement conversation',()=>fixture(async({dependencies,callback,stops,target})=>{
  const bound=createPanel({...dependencies,getTracker:()=>({actionTarget:()=>({...target,sessionId:'old-session'}),status:()=>[]})});
  await assert.rejects(bound.handleCallback(callback('tr:stop:aabbccdd:112233445566')),/conversa anterior/);
  assert.equal(stops.length,0);
}));
test('unbound legacy stop requires an explicit valid selected agent',()=>fixture(async({panel,callback,stops})=>{
  await assert.rejects(panel.handleCallback(callback('tr:stop:aabbccdd')),/Escolha esse agente/);
  assert.equal(stops.length,0);
}));
test('agent picker and stop are bound to the chosen live surface',()=>fixture(async({panel,events,callback,stops})=>{
  await panel.handleCallback(callback('ui:agents'));
  assert.ok(events.some(e=>e.body?.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data==='ui:select:aabbccdd')));
  await panel.handleCallback(callback('ui:select:aabbccdd'));
  await panel.handleCallback(callback('tr:stop:aabbccdd'));
  assert.deepEqual(stops,['aabbccdd']);
}));
test('project files can be listed and resent by button without a path',()=>fixture(async({panel,events,callback,uploads})=>{
  await panel.handleCallback(callback('ui:select:aabbccdd'));
  await panel.handleCallback(callback('ui:files'));
  const send=events.flatMap(e=>e.body?.reply_markup?.inline_keyboard?.flat()||[]).find(b=>b.callback_data?.startsWith('af:'));
  assert.ok(send,'catalogue needs a resend button');
  await panel.handleCallback(callback(send.callback_data));
  assert.equal(uploads.length,1);assert.match(uploads[0][0],/relatorio\.pdf$/);
}));
test('foreign messages/callbacks cannot select, send files or interrupt',()=>fixture(async({panel,events,callback,msg,stops,uploads})=>{
  assert.equal(await panel.handleMessage(msg('/menu',999)),false);
  assert.equal(await panel.handleCallback(callback('ui:select:aabbccdd',999)),false);
  assert.equal(events.length,0);assert.equal(stops.length,0);assert.equal(uploads.length,0);
}));
test('changed artifacts are rejected instead of resending a different snapshot',()=>fixture(async({panel,events,callback,cwd,uploads})=>{
  await panel.handleCallback(callback('ui:select:aabbccdd'));await panel.handleCallback(callback('ui:files'));
  const button=events.flatMap(e=>e.body?.reply_markup?.inline_keyboard?.flat()||[]).find(b=>b.callback_data?.startsWith('af:'));
  writeFileSync(join(cwd,'relatorio.pdf'),'%PDF-alterado-com-outro-conteudo');
  await assert.rejects(panel.handleCallback(callback(button.callback_data)),/alterado|movido/);
  assert.equal(uploads.length,0);
}));
test('catalogue resend does not attach a footer for a replacement conversation',()=>fixture(async({panel,events,callback,uploads,setEntries,target})=>{
  await panel.handleCallback(callback('ui:select:aabbccdd'));await panel.handleCallback(callback('ui:files'));
  const button=events.flatMap(e=>e.body?.reply_markup?.inline_keyboard?.flat()||[]).find(b=>b.callback_data?.startsWith('af:'));
  setEntries({aabbccdd:{...target,sessionId:'replacement-session'}});
  await panel.handleCallback(callback(button.callback_data));
  assert.equal(uploads.length,1);assert.equal(uploads[0][1].surface,'');
}));
test('expired catalogue tokens cannot send files',()=>fixture(async({panel,events,callback,dependencies,uploads})=>{
  let at=1000;const timed=createPanel({...dependencies,now:()=>at});
  await timed.handleCallback(callback('ui:select:aabbccdd'));await timed.handleCallback(callback('ui:files'));
  const button=events.flatMap(e=>e.body?.reply_markup?.inline_keyboard?.flat()||[]).find(b=>b.callback_data?.startsWith('af:'));
  at+=31*60*1000;
  await assert.rejects(timed.handleCallback(callback(button.callback_data)),/expirou/);
  assert.equal(uploads.length,0);
}));
test('status shows current conversation and newer manual work rather than old final receipts',()=>fixture(async({dependencies,events,target})=>{
  let old={...target,phase:'replaced',sessionId:'old-session',updatedAt:1,lastActivityAt:1};
  const current=createPanel({...dependencies,getTracker:()=>({status:()=>[old],watchStatus:()=>({...target,phase:'processing',lastActivityAt:2000,lastProgress:'Ferramenta concluída: Read'})})});
  await current.showStatus('aabbccdd');
  assert.match(events.at(-1).body.text,/Agente processando/);
  assert.doesNotMatch(events.at(-1).body.text,/Conversa do terminal alterada/);
  old={...target,phase:'completed',updatedAt:1,lastActivityAt:1};
  await current.showStatus('aabbccdd');
  assert.match(events.at(-1).body.text,/Agente processando/);
}));

test('completed receipt status and files remain usable after its pane closes',()=>fixture(async({dependencies,events,target,setEntries,callback,uploads})=>{
  const receipt={...target,key:'aabbccdd',id:'112233445566',phase:'completed',lastProgress:'PDF final disponível',lastActivityAt:1000};
  const tracker={status:()=>[receipt],actionTarget:()=>receipt};
  const saved=createPanel({...dependencies,getTracker:()=>tracker});
  setEntries({});
  await saved.handleCallback(callback('tr:status:aabbccdd:112233445566'));
  assert.match(events.at(-1).body.text,/Concluído/);
  assert.match(events.at(-1).body.text,/PDF final disponível/);
  assert.match(events.at(-1).body.text,/salvo|fechado/i);
  assert.ok(events.at(-1).body.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='tr:status:aabbccdd:112233445566'));
  await saved.handleCallback(callback('tr:files:aabbccdd:112233445566'));
  const file=events.at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.callback_data.startsWith('af:'));
  assert.ok(file);
  await saved.handleCallback(callback(file.callback_data));
  assert.equal(uploads.length,1);
  assert.equal(uploads[0][1].surface,'');
}));

test('generic and bound status show saved evidence when wmux refresh fails',()=>fixture(async({dependencies,events,target,setEntries,callback,msg})=>{
  const receipt={...target,key:'aabbccdd',id:'112233445566',phase:'processing',lastProgress:'Executando verificação',lastActivityAt:1000};
  const saved=createPanel({...dependencies,refreshLive:async()=>{setEntries({});throw new Error('workspace.list timed out');},getTracker:()=>({status:()=>[receipt],actionTarget:()=>receipt})});
  await saved.handleMessage(msg('Andamento'));
  assert.match(events.at(-1).body.text,/wmux indisponível/i);
  assert.match(events.at(-1).body.text,/Executando verificação/);
  await saved.handleCallback(callback('tr:status:aabbccdd:112233445566'));
  assert.match(events.at(-1).body.text,/wmux indisponível/i);
  assert.match(events.at(-1).body.text,/Agente processando/);
}));

test('read-only status reports partial wmux availability even when refresh resolves',()=>fixture(async({dependencies,events,target,msg})=>{
  const receipt={...target,key:'aabbccdd',phase:'processing',lastProgress:'Verificação salva'};
  const partial=createPanel({...dependencies,getOffline:()=>true,getTracker:()=>({status:()=>[receipt]})});
  await partial.handleMessage(msg('Andamento'));
  assert.match(events.at(-1).body.text,/informações parciais/);
  assert.match(events.at(-1).body.text,/Verificação salva/);
}));

test('partial agent discovery lists confirmed targets without declaring missing terminals closed',()=>fixture(async({panel,dependencies,events,target,setEntries,callback})=>{
  await panel.handleCallback(callback('ui:select:aabbccdd'));
  const partial=createPanel({...dependencies,getOffline:()=>true});
  setEntries({});
  await partial.handleCallback(callback('ui:agents'));
  assert.match(events.at(-1).body.text,/não confirmado/);
  assert.doesNotMatch(events.at(-1).body.text,/fechado|Nenhum agente ativo/);
  setEntries({deadbeef:{...target,surface:'surf-deadbeef-confirmed',label:'Confirmado'}});
  await partial.handleCallback(callback('ui:agents'));
  assert.match(events.at(-1).body.text,/informações parciais/);
  assert.match(events.at(-1).body.text,/confirmados pelo processo/);
  const choices=events.at(-1).body.reply_markup.inline_keyboard.flat().filter(b=>b.callback_data.startsWith('ui:select:'));
  assert.deepEqual(choices.map(b=>b.callback_data),['ui:select:deadbeef']);
}));

test('offline generic status prefers newer observed work over an old completed receipt',()=>fixture(async({dependencies,events,target,setEntries,msg})=>{
  const receipt={...target,key:'aabbccdd',phase:'completed',updatedAt:1,lastActivityAt:1};
  const watch={...target,key:'aabbccdd',phase:'processing',lastActivityAt:2000,lastProgress:'Ferramenta concluída: Read'};
  setEntries({});
  const saved=createPanel({...dependencies,refreshLive:async()=>{throw new Error('wmux unavailable');},getTracker:()=>({status:()=>[receipt],watchStatus:key=>key?watch:[watch]})});
  await saved.handleMessage(msg('Andamento'));
  assert.match(events.at(-1).body.text,/Agente processando/);
  assert.match(events.at(-1).body.text,/Ferramenta concluída: Read/);
  assert.doesNotMatch(events.at(-1).body.text,/Concluído/);
}));

test('known project files and downloads work offline without an agent footer',()=>fixture(async({dependencies,events,callback,uploads,setEntries})=>{
  setEntries({});
  const saved=createPanel({...dependencies,refreshLive:async()=>{throw new Error('wmux unavailable');}});
  await saved.handleCallback(callback('ui:files'));
  const project=events.at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.callback_data.startsWith('pr:'));
  assert.ok(project);
  await saved.handleCallback(callback(project.callback_data));
  const file=events.at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.callback_data.startsWith('af:'));
  await saved.handleCallback(callback(file.callback_data));
  assert.equal(uploads.length,1);assert.equal(uploads[0][1].surface,'');
}));

test('historical receipt controls show the old conversation and refuse to stop its replacement',()=>fixture(async({dependencies,events,target,setEntries,callback,stops})=>{
  const receipt={...target,key:'aabbccdd',id:'112233445566',phase:'replaced',lastProgress:'Resultado antigo'};
  const saved=createPanel({...dependencies,getTracker:()=>({status:()=>[receipt],actionTarget:()=>receipt,watchStatus:()=>({...target,sessionId:'new-session',phase:'processing',lastProgress:'Trabalho novo'})})});
  setEntries({aabbccdd:{...target,sessionId:'new-session'}});
  await saved.handleCallback(callback('tr:status:aabbccdd:112233445566'));
  assert.match(events.at(-1).body.text,/Conversa do terminal alterada/);
  assert.match(events.at(-1).body.text,/Resultado antigo/);
  assert.doesNotMatch(events.at(-1).body.text,/Trabalho novo/);
  await assert.rejects(saved.handleCallback(callback('tr:stop:aabbccdd:112233445566')),/conversa anterior/);
  setEntries({});
  await assert.rejects(saved.handleCallback(callback('tr:stop:aabbccdd:112233445566')),/ativo|conversa anterior/);
  assert.equal(stops.length,0);
}));

test('a bound stop refuses a live pane whose session can no longer be verified',()=>fixture(async({dependencies,target,setEntries,callback,stops})=>{
  const receipt={...target,phase:'processing'};
  const saved=createPanel({...dependencies,getTracker:()=>({status:()=>[],actionTarget:()=>receipt})});
  setEntries({aabbccdd:{...target,sessionId:undefined}});
  await assert.rejects(saved.handleCallback(callback('tr:stop:aabbccdd:112233445566')),/conversa anterior/);
  assert.equal(stops.length,0);
}));

test('a selected stop also refuses a pane whose session can no longer be verified',()=>fixture(async({panel,target,setEntries,callback,stops})=>{
  await panel.handleCallback(callback('ui:select:aabbccdd'));
  setEntries({aabbccdd:{...target,sessionId:undefined}});
  assert.equal(panel.selectedTarget().staleSelection,true);
  await assert.rejects(panel.handleCallback(callback('tr:stop:aabbccdd')),/Escolha esse agente/);
  assert.equal(stops.length,0);
}));

test('read-only refresh recovery does not hide send or interruption errors',()=>fixture(async({dependencies,callback,stops})=>{
  const failed=createPanel({...dependencies,refreshLive:async()=>{throw new Error('wmux unavailable');}});
  await assert.rejects(failed.handleCallback(callback('ui:stop')),/wmux unavailable/);
  assert.equal(stops.length,0);
  const denied=createPanel({...dependencies,api:async(method)=>{if(method==='sendMessage')throw new Error('Telegram send failed');}});
  await assert.rejects(denied.handleCallback(callback('ui:status')),/Telegram send failed/);
}));

test('persisted tracker receipt supplies its project after restart and a closed terminal',()=>fixture(async({home,dependencies,events,target,setEntries,callback,uploads})=>{
  let at=1000;
  const options={home,api:dependencies.api,getChatId:dependencies.getChatId,now:()=>at};
  const tracker=createTaskTracker(options),receipt=await tracker.received({key:'aabbccdd',...target});
  await tracker.submitted(receipt.id);
  at+=1000;
  recordActivity({surface:target.surface,kind:'accepted',sessionId:target.sessionId,markers:[receipt.marker]},{home,now:()=>at});
  recordActivity({surface:target.surface,kind:'completed',sessionId:target.sessionId,announced:true},{home,now:()=>at});
  await tracker.poll({entries:{aabbccdd:target}});
  assert.equal(tracker.status()[0].phase,'completed');
  const reopened=createTaskTracker(options);
  assert.equal(reopened.actionTarget('aabbccdd',receipt.id).cwd,undefined,'actionTarget intentionally returns only identity');
  setEntries({});
  const saved=createPanel({...dependencies,getTracker:()=>reopened,refreshLive:async()=>{throw new Error('workspace.list timed out');}});
  await saved.handleCallback(callback(`tr:status:aabbccdd:${receipt.id}`));
  assert.match(events.at(-1).body.text,/Concluído/);
  await saved.handleCallback(callback(`tr:files:aabbccdd:${receipt.id}`));
  const file=events.at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.callback_data.startsWith('af:'));
  assert.ok(file);
  await saved.handleCallback(callback(file.callback_data));
  assert.equal(uploads.length,1);assert.equal(uploads[0][1].surface,'');
}));

test('persisted manual watcher supplies offline status and files without a Telegram receipt',()=>fixture(async({home,dependencies,events,target,setEntries,callback,msg,uploads,stops})=>{
  let at=1000;
  const options={home,api:dependencies.api,getChatId:dependencies.getChatId,now:()=>at};
  const tracker=createTaskTracker(options);
  await tracker.poll({entries:{aabbccdd:target}});
  at+=1000;
  recordActivity({surface:target.surface,kind:'progress',sessionId:target.sessionId,tool:'Read'},{home,now:()=>at});
  await tracker.poll({entries:{aabbccdd:target}});
  await tracker.poll({entries:{}});
  const reopened=createTaskTracker(options),watch=reopened.watchStatus('aabbccdd');
  assert.equal(reopened.status().length,0);
  assert.equal(watch.phase,'closed');
  setEntries({});
  const saved=createPanel({...dependencies,getTracker:()=>reopened,refreshLive:async()=>{throw new Error('wmux unavailable');}});
  await saved.handleMessage(msg('Andamento'));
  assert.match(events.at(-1).body.text,/Terminal fechado/);
  assert.match(events.at(-1).body.text,/Ferramenta concluída: Read/);
  await saved.handleCallback(callback(`tr:status:aabbccdd:${watch.actionId}`));
  assert.match(events.at(-1).body.text,/Terminal fechado/);
  await saved.handleCallback(callback(`tr:files:aabbccdd:${watch.actionId}`));
  const file=events.at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.callback_data.startsWith('af:'));
  assert.ok(file);
  await saved.handleCallback(callback(file.callback_data));
  assert.equal(uploads.length,1);assert.equal(uploads[0][1].surface,'');
  await assert.rejects(saved.handleCallback(callback(`tr:stop:aabbccdd:${watch.actionId}`)),/wmux unavailable/);
  assert.equal(stops.length,0);
}));

test('uncertain final delivery is visible and only an explicit bound click retrieves it offline',()=>fixture(async({dependencies,events,target,setEntries,callback})=>{
  const receipt={...target,key:'aabbccdd',id:'112233445566',phase:'completed'};
  const watch={...receipt,actionId:'667788990011',answerUncertain:true};
  const body='Resposta final 😀 '.repeat(600);
  let reads=0;
  const tracker={status:()=>[receipt],watchStatus:key=>key?watch:[watch],actionTarget:()=>receipt,readFinalAnswer:()=>{reads++;return {...receipt,body,answerUncertain:true};}};
  setEntries({});
  const saved=createPanel({...dependencies,getTracker:()=>tracker,refreshLive:async()=>{throw new Error('wmux unavailable');}});
  await saved.handleCallback(callback('tr:status:aabbccdd:112233445566'));
  assert.match(events.at(-1).body.text,/Entrega da última resposta não confirmada/);
  const button=events.at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.text==='Última resposta');
  assert.equal(button.callback_data,'tr:answer:aabbccdd:112233445566');
  assert.equal(reads,0,'status does not automatically resend uncertain answers');
  const start=events.length;
  await saved.handleCallback(callback(button.callback_data));
  assert.equal(reads,1);
  const messages=events.slice(start).filter(e=>e.method==='sendMessage').map(e=>e.body.text);
  assert.deepEqual(messages,finalAnswerParts(body,'aabbccdd'));
  assert.ok(messages.length>1);assert.ok(messages.every(text=>text.length<=4096));
}));

test('last-answer button refuses a different conversation and propagates Telegram rejection',()=>fixture(async({dependencies,target,callback,events})=>{
  const receipt={...target,key:'aabbccdd',id:'112233445566',phase:'completed'};
  let answer={...receipt,sessionId:'another-session',body:'Outra conversa'};
  const tracker={status:()=>[receipt],actionTarget:()=>receipt,readFinalAnswer:()=>answer};
  const saved=createPanel({...dependencies,getTracker:()=>tracker});
  await assert.rejects(saved.handleCallback(callback('tr:answer:aabbccdd:112233445566')),/outra conversa/);
  assert.equal(events.filter(e=>e.method==='sendMessage').length,0);
  answer={...receipt,body:'Resposta final'};
  const rejected=createPanel({...dependencies,getTracker:()=>tracker,api:async(method)=>({ok:method!=='sendMessage'})});
  await assert.rejects(rejected.handleCallback(callback('tr:answer:aabbccdd:112233445566')),/Telegram não confirmou/);
}));

test('explicit last-answer button reads an already-announced genuine final after tracker restart and pane closure',()=>fixture(async({home,dependencies,target,setEntries,callback,events})=>{
  const sessionId='11111111-1111-4111-8111-111111111111',entry={...target,sessionId};
  const path=join(home,'.codex/sessions/2026/11/01',`rollout-${sessionId}.jsonl`);
  mkdirSync(dirname(path),{recursive:true});
  writeFileSync(path,JSON.stringify({type:'session_meta',payload:{id:sessionId,cwd:entry.cwd}})+'\n');
  let at=Date.parse('2026-11-01T12:00:00Z');
  const options={home,api:dependencies.api,getChatId:dependencies.getChatId,now:()=>at};
  const tracker=createTaskTracker(options);
  await tracker.poll({entries:{aabbccdd:entry}});
  at+=1000;
  const body='Resposta final completa 😀 '.repeat(400),parts=finalAnswerParts(body,'aabbccdd');
  const record=payload=>JSON.stringify({timestamp:new Date(at).toISOString(),type:'event_msg',payload})+'\n';
  appendFileSync(path,record({type:'agent_message',message:body})+record({type:'task_complete',last_agent_message:body}));
  recordActivity({surface:entry.surface,kind:'completed',sessionId,announced:true,answerHash:finalAnswerHash(body),answerNext:parts.length,answerParts:parts.length},{home,now:()=>at});
  await tracker.poll({entries:{aabbccdd:entry}});
  await tracker.poll({entries:{}});
  const reopened=createTaskTracker(options),watch=reopened.watchStatus('aabbccdd');
  setEntries({});
  const saved=createPanel({...dependencies,getTracker:()=>reopened,refreshLive:async()=>{throw new Error('wmux unavailable');}});
  await saved.handleCallback(callback(`tr:status:aabbccdd:${watch.actionId}`));
  const button=events.at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.text==='Última resposta');
  assert.ok(button);
  const start=events.length;
  await saved.handleCallback(callback(button.callback_data));
  assert.deepEqual(events.slice(start).filter(e=>e.method==='sendMessage').map(e=>e.body.text),parts);
}));
