import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { createPanel } from '../src/panel.mjs';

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
test('selection persists and exposes the selected label across restart',()=>fixture(async({panel,dependencies,callback})=>{
  await panel.handleCallback(callback('ui:select:aabbccdd'));
  assert.equal(panel.selectedTarget().key,'aabbccdd');
  const reopened=createPanel(dependencies);
  assert.equal(reopened.selectedTarget().surface,'surf-aabbccdd-live');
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
