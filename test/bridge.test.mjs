import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const script = pathToFileURL(fileURLToPath(new URL('../src/bridge.mjs', import.meta.url))).href;
const id = '11111111-1111-4111-8111-111111111111';
function run(action, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'telegram-bridge-test-'));
  try {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude/telegram.json'), JSON.stringify({ botToken: 'test', chatId: 123, requireTarget: true, openaiKey: 'fake', wmuxCli: join(home, 'wmux.mjs'), ...(options.localTranscription?{localTranscription:{python:'python-local',model:join(home,'model')}}:{}) }));
    writeFileSync(join(home, 'wmux.mjs'), '');
    writeFileSync(join(home, '.claude/telegram-surfaces.json'), JSON.stringify({
      aabbccdd: { surface: 'surf-aabbccdd-live', label: 'Atual', agent: options.agent || 'codex', cwd: home, sessionId: id, alias: 'principal', at: 10 },
      deadbeef: { surface: 'surf-deadbeef-closed', label: 'Antigo', agent: 'claude', cwd: home, at: 5 },
      __last: 'aabbccdd',
    }));
    const sessionDir = join(home, '.codex/sessions/2026/11/01');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, `rollout-${id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id, cwd: home, source: 'cli', timestamp: '2026-11-01T10:00:00Z' } }) + '\n' + JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Teste de retomada' } }));
    for (let i = 2; i <= (options.extraSessions || 0) + 1; i++) {
      const sessionId = `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`;
      writeFileSync(join(sessionDir, `rollout-${sessionId}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: home, source: 'cli', timestamp: '2026-10-01T10:00:00Z' } }));
    }
    writeFileSync(join(home, 'document.pdf'), '%PDF-test');
    const preload = join(home, 'mock.mjs');
    writeFileSync(preload, `
      import os from 'node:os';
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { appendFileSync, readFileSync } from 'node:fs';
      os.homedir = () => process.env.TEST_HOME;
      os.tmpdir = () => process.env.TEST_HOME;
      const opts = JSON.parse(process.env.TEST_OPTIONS);
      globalThis.testOptions = opts;
      let refreshCount=0, lastPaste='',readCount=0;
      const record = (kind, data) => appendFileSync(process.env.TEST_HOME + '/events.jsonl', JSON.stringify({kind, ...data})+'\\n');
      childProcess.execFile = (exe, args, settings, callback) => {
        if(exe==='python-local'){record('local-transcription',{args});callback(null,JSON.stringify({text:'s:aabbccdd execute o teste local'}),'');return;}
        const cmd = args.slice(1); record('wmux', {args:cmd});
        if (opts.fail === cmd[0]) { callback(new Error('test failure'), '', 'simulated failure'); return; }
        let data = {ok:true};
        if(cmd[0]==='list-workspaces')refreshCount++;
        if(opts.replaceOnDelivery && refreshCount>=2)opts.liveSessionId='33333333-3333-4333-8333-333333333333';
        const state = {surfaceId:'surf-aabbccdd-live',state:opts.state || 'idle',sessionProvider:opts.agent || 'codex',sessionId:opts.noSession ? undefined : opts.liveSessionId || '${id}'};
        if (cmd[0] === 'list-workspaces') data = {workspaces:[{id:'ws-1',cwd:process.env.TEST_HOME},{id:'ws-2',cwd:process.env.TEST_HOME}]};
        if (cmd[0] === 'list-surfaces') data = {surfaces:cmd.includes('ws-1') ? [{id:'surf-aabbccdd-live',type:'terminal'}] : (opts.openShell||opts.liveOther ? [{id:'surf-deadbeef-closed',type:'terminal'}] : [])};
        if (cmd[0] === 'agent-state') data = cmd.includes('--surface') ? {state:cmd.includes('surf-deadbeef-closed') ? {surfaceId:'surf-deadbeef-closed',state:'idle',sessionProvider:'claude',sessionId:'44444444-4444-4444-8444-444444444444'} : state} : {states:opts.noState ? [] : [state,...(opts.liveOther ? [{surfaceId:'surf-deadbeef-closed',state:'idle',sessionProvider:'claude',sessionId:'44444444-4444-4444-8444-444444444444'}] : [])]};
        if(cmd[0]==='send')lastPaste=cmd.at(-1);
        if (cmd[0] === 'read-screen') {readCount++;data = {text:opts.clippedDraft ? '› '+lastPaste.split(' tg:')[0]+'\\nGPT-6.1-Sol' : opts.stuckDraft || opts.lateDraft && readCount>=2 ? '› '+lastPaste+'\\nGPT-6.1-Sol\\nWorking (esc to interrupt) · tab to queue message' : opts.screen || (cmd.includes('surf-11223344-new')?'OpenAI Codex\\n› Ask Codex':'')};}
        if (cmd[0] === 'agent' && cmd[1] === 'list') data = {agents:opts.spawnExited ? [{agentId:'agent-test',surfaceId:'surf-11223344-new',status:'exited',exitCode:1}] : opts.managedCmd ? [{agentId:'managed',surfaceId:opts.managedSurface || 'surf-deadbeef-closed',status:'running',cmd:opts.managedCmd}] : []};
        if (cmd[0] === 'agent' && cmd[1] === 'spawn') data = {surfaceId:'surf-11223344-new',agentId:'agent-test'};
        callback(null, JSON.stringify(data), '');
      };
      syncBuiltinESMExports();
      globalThis.fetch = async (url, request={}) => {
        if (!url.startsWith('https://api.telegram.org/') && url !== 'https://api.openai.com/v1/audio/transcriptions') throw new Error('Unexpected network destination');
        const method = url.split('/').at(-1);
        let body = request.body && typeof request.body === 'string' ? JSON.parse(request.body) : {};
        if (request.body instanceof FormData) {
          body = Object.fromEntries([...request.body].map(([k,v])=>[k,typeof v==='string'?v:{name:v.name,size:v.size}]));
        }
        record('http', {method,body});
        if(opts.blockAfterReceipt && method==='sendMessage' && /Recebido pelo bot/.test(body.text||''))opts.state='blocked';
        if (method.startsWith('getFile')) return Response.json({ok:true,result:{file_path:'files/test.pdf',file_size:9}});
        if (url.includes('/file/bot')) return new Response(Buffer.from('%PDF-test'));
        if (method === 'transcriptions') return opts.invalidTranscriptionKey ? Response.json({error:{code:'invalid_api_key',message:'NEVER_ECHO_CREDENTIAL'}},{status:401}) : Response.json({text:'s:aabbccdd execute o teste'});
        return Response.json({ok:!opts.rejectApi,description:opts.rejectApi?'test rejection':undefined,result:{message_id:42}});
      };
    `);
    const code = `
      import * as bridge from ${JSON.stringify(script)};
      import {readFileSync,existsSync} from 'node:fs';
      const msg=(text,extra={})=>({message:{chat:{id:123},text,...extra}});
      const id=${JSON.stringify(id)};
      try { ${action}; console.log(JSON.stringify({ok:true})); }
      catch(error) { console.log(JSON.stringify({error:error.message})); }
    `;
    const child = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, '--input-type=module', '-e', code], {
      env: { ...process.env, TEST_HOME: home, TEST_OPTIONS: JSON.stringify(options), CLAUDE_TG_CONFIG: join(home, '.claude/telegram.json') },
      encoding: 'utf8', timeout: 15000, windowsHide: true,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const eventsPath = join(home, 'events.jsonl');
    let events = [];
    try { events = readFileSync(eventsPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch {}
    const result = JSON.parse(child.stdout.trim().split('\n').at(-1));
    const map = JSON.parse(readFileSync(join(home, '.claude/telegram-surfaces.json'), 'utf8'));
    return { ...result, events, map };
  } finally {
    assert.equal(dirname(resolve(home)), resolve(tmpdir()));
    assert.ok(basename(home).startsWith('telegram-bridge-test-'));
    rmSync(home, { recursive: true, force: true });
  }
}
const writes = (r) => r.events.filter(e => e.kind === 'wmux' && ['send', 'send-key'].includes(e.args[0]));
const messages = (r) => r.events.filter(e => e.kind === 'http' && e.method === 'sendMessage').map(e => e.body.text);

test('/panes includes only existing manual terminals across workspaces', () => {
  const r = run(`await bridge.handle(msg('/panes'))`);
  assert.equal(r.ok, true);
  assert.match(messages(r).join(''), /principal/);
  assert.doesNotMatch(messages(r).join(''), /Antigo|deadbeef/);
  assert.equal(r.events.filter(e => e.kind === 'wmux' && e.args[0] === 'list-surfaces').length, 2);
});
test('register/scan preserves alias cwd and session metadata', () => {
  const r = run(`bridge.registerSurface('surf-aabbccdd-live','Atual','agent-new','codex'); await bridge.handle(msg('/scan'))`);
  assert.equal(r.map.aabbccdd.alias, 'principal');
  assert.equal(r.map.aabbccdd.sessionId, id);
  assert.ok(r.map.aabbccdd.cwd);
});
test('an existing shell with an old agent record is not an active agent', () => {
  const r = run(`await bridge.handle(msg('/panes'))`, {openShell:true});
  assert.equal(r.ok, true);
  assert.doesNotMatch(messages(r).join(''), /Antigo|deadbeef/);
});
test('manual Codex without state is identified from its current TUI', () => {
  const r = run(`await bridge.handle(msg('/panes'))`, {noState:true,screen:'Codex gpt-test\n\u203a\n? for shortcuts'});
  assert.equal(r.ok, true);
  assert.match(messages(r).join(''), /principal/);
});

test('manual Codex stays visible when its shortcuts footer is absent', () => {
  const r = run(`await bridge.handle(msg('/panes'))`, {noState:true,screen:'› Continue a tarefa\nGPT-6.1-Sol high · projeto'});
  assert.equal(r.ok,true);
  assert.match(messages(r).join(''),/principal/);
});

test('renderer outage still delivers audio to an exactly confirmed managed agent', () => {
  const r=run(`await bridge.handle(msg('',{voice:{file_id:'audio'}}))`,{fail:'list-workspaces',noState:true,managedCmd:'codex',managedSurface:'surf-aabbccdd-live'});
  assert.equal(r.ok,true);
  assert.match(messages(r).join(''),/Ouvi/);
  assert.equal(writes(r).filter(e=>e.args[0]==='send').length,1);
});

test('renderer outage refuses an unconfirmed shell instead of trusting old metadata', () => {
  const r=run(`await bridge.handle(msg('s:aabbccdd teste'))`,{fail:'list-workspaces',noState:true});
  assert.match(r.error,/simulated failure/);
  assert.equal(writes(r).length,0);
});

test('late-painted busy Codex draft gets only Enter after delayed verification', () => {
  const r=run(`await bridge.handle(msg('s:aabbccdd teste'));const task=bridge.tracker.status()[0];await bridge.verifyDraftSubmission({surface:task.surface,agent:'codex'},task)`,{lateDraft:true,state:'working'});
  assert.equal(r.ok,true);
  assert.equal(writes(r).filter(e=>e.args[0]==='send').length,1);
  assert.equal(writes(r).filter(e=>e.args[0]==='send-key').length,2);
});

test('Claude limit screen becomes a blocked status and prevents a new instruction', () => {
  const r=run(`await bridge.handle(msg('s:aabbccdd teste'))`,{agent:'claude',state:'working',screen:"You've hit your weekly limit · resets Nov 6, 1am\\nStop and wait for limit to reset"});
  assert.match(r.error,/weekly limit/);
  assert.equal(writes(r).length,0);
});

test('Codex draft retries only Enter after verifying the exact receipt marker', () => {
  const r=run(`await bridge.handle(msg('s:aabbccdd teste'))`, {stuckDraft:true});
  assert.equal(r.ok,true);
  assert.equal(writes(r).filter(e=>e.args[0]==='send').length,1);
  assert.equal(writes(r).filter(e=>e.args[0]==='send-key').length,2);
});

test('clipped receipt marker still verifies the exact draft body and channel destination',()=>{
  const r=run(`await bridge.handle(msg('s:aabbccdd corpo exato da instrucao'))`,{clippedDraft:true});
  assert.equal(r.ok,true);
  assert.equal(writes(r).filter(e=>e.args[0]==='send').length,1);
  assert.equal(writes(r).filter(e=>e.args[0]==='send-key').length,2);
});

test('a node process under .claude is not classified as a running Claude', () => {
  const r=run(`await bridge.handle(msg('/panes'))`, {openShell:true,managedCmd:'node C:/Users/gabri/.claude/hooks/probe.cjs'});
  assert.equal(r.ok,true);
  assert.doesNotMatch(messages(r).join(''),/Antigo|deadbeef/);
});

test('resuming a CLI which exits immediately reports failure instead of success', () => {
  const r=run(`await bridge.resumeArgument('codex '+id)`, {spawnExited:true,liveSessionId:'33333333-3333-4333-8333-333333333333'});
  assert.match(r.error,/encerrou antes de ficar pronto/);
  assert.doesNotMatch(messages(r).join(''),/Conversa retomada/);
});
test('busy Codex receives a multiline paste and Enter immediately', () => {
  const r = run(`await bridge.handle(msg('s:aabbccdd primeira linha\\nsegunda linha'))`, { state: 'working' });
  assert.equal(r.ok, true);
  const commands = writes(r);
  assert.equal(commands.length, 2);
  assert.match(commands[0].args.at(-1), /^\x1b\[200~primeira linha\nsegunda linha/);
  assert.ok(commands[0].args.at(-1).endsWith('\x1b[201~'));
  assert.equal(commands[1].args[1], 'enter');
  assert.doesNotMatch(messages(r).join(''), /fila|Guardei/);
});
test('busy Claude uses native send-now chord', () => {
  const r = run(`await bridge.handle(msg('s:aabbccdd nova orientacao'))`, { state: 'working', agent: 'claude' });
  assert.equal(r.ok, true);
  assert.deepEqual(writes(r).slice(1).map(e=>e.args.slice(1,3)), [['x','--ctrl'], ['s','--ctrl']]);
});
test('failed Enter is not acknowledged as successful and text is not duplicated', () => {
  const r = run(`await bridge.handle(msg('s:aabbccdd teste'))`, { fail: 'send-key' });
  assert.match(r.error, /Texto colado.*nao foi confirmado/);
  assert.equal(writes(r).filter(e=>e.args[0]==='send').length, 1);
  assert.doesNotMatch(messages(r).join(''), /Enviado para/);
});
test('failed paste never presses Enter or confirms delivery', () => {
  const r = run(`await bridge.handle(msg('s:aabbccdd teste'))`, { fail: 'send' });
  assert.match(r.error, /simulated failure/);
  assert.equal(writes(r).filter(e=>e.args[0]==='send-key').length, 0);
});
test('failed Telegram receipt does not turn successful terminal submission into a retry', () => {
  const r = run(`await bridge.handle(msg('s:aabbccdd teste'))`, {rejectApi:true});
  assert.equal(r.ok, true);
  assert.equal(writes(r).filter(e=>e.args[0]==='send').length, 1);
  assert.equal(writes(r).filter(e=>e.args[0]==='send-key').length, 1);
});
test('reply to file caption routes to original terminal', () => {
  const r = run(`await bridge.handle(msg('continue',{reply_to_message:{caption:'Arquivo [s:aabbccdd]'}}))`);
  assert.equal(r.ok, true);
  assert.equal(writes(r).length, 2);
});
test('audio transcription follows the same verified submission path', () => {
  const r = run(`await bridge.handle(msg('',{voice:{file_id:'audio'}}))`);
  assert.equal(r.ok, true);
  assert.match(messages(r).join(''), /Ouvi:/);
  assert.equal(writes(r).at(-1).args[1], 'enter');
});

test('local audio uses the installed transcriber and never calls the OpenAI API',()=>{
  const r=run(`await bridge.handle(msg('',{voice:{file_id:'audio'}}))`,{localTranscription:true});
  assert.equal(r.ok,true);
  assert.ok(r.events.some(e=>e.kind==='local-transcription'));
  assert.equal(r.events.some(e=>e.method==='transcriptions'),false);
  assert.match(writes(r)[0].args.at(-1),/execute o teste local/);
});

test('invalid transcription key is reported without echoing the provider body',()=>{
  const r=run(`await bridge.handle(msg('',{voice:{file_id:'audio'}}))`,{invalidTranscriptionKey:true});
  assert.equal(r.ok,true);
  assert.match(messages(r).join(''),/chave OpenAI.*recusada/);
  assert.doesNotMatch(messages(r).join(''),/NEVER_ECHO_CREDENTIAL/);
  assert.equal(writes(r).length,0);
});
test('documents and video media download original bytes and deliver paths', () => {
  for (const attachment of [{document:{file_id:'doc',file_name:'../relatorio.xlsx'}},{video:{file_id:'video',file_name:'teste.mp4'}}]) {
    const r = run(`await bridge.handle(msg('',{...${JSON.stringify(attachment)},caption:'s:aabbccdd analise o arquivo'}))`);
    assert.equal(r.ok, true);
    assert.match(writes(r)[0].args.at(-1), /telegram-anexos/);
  }
});
test('/arquivo sends a binary artifact with terminal caption', () => {
  const r = run(`await bridge.handle(msg('/arquivo document.pdf',{reply_to_message:{text:'[s:aabbccdd]'}}))`);
  assert.equal(r.ok, true);
  const upload = r.events.find(e=>e.method==='sendDocument');
  assert.equal(upload.body.document.size, 9);
  assert.match(upload.body.caption, /\[s:aabbccdd\]/);
});
test('/resume lists saved sessions with working callback buttons', () => {
  const r = run(`await bridge.handle(msg('/resume')); await bridge.handle({callback_query:{id:'q',message:{chat:{id:123}},data:'sr:codex:'+id}})`);
  assert.equal(r.ok, true);
  const menu = r.events.find(e=>e.method==='sendMessage' && e.body.reply_markup);
  assert.match(menu.body.reply_markup.inline_keyboard[0][0].callback_data, /^sr:codex:/);
  assert.match(messages(r).join(''), /ja esta aberta/);
});
test('saved sessions have working pagination, keeping earlier conversations accessible', () => {
  const r = run(`await bridge.handle(msg('/sessoes codex')); await bridge.handle({callback_query:{id:'q',message:{message_id:42,chat:{id:123}},data:'sp:1:8'}})`, {extraSessions:12});
  assert.equal(r.ok, true);
  assert.ok(r.events.find(e=>e.method==='sendMessage').body.reply_markup.inline_keyboard.flat().some(b=>b.text==='Mais antigas'));
  const page = r.events.find(e=>e.method==='editMessageText');
  assert.equal(page.body.message_id,42);
  assert.match(page.body.text,/9 a 13 de 13/);
});
test('/retomar uses exact saved Codex id rather than last session', () => {
  const r = run(`await bridge.resumeArgument('s:deadbeef')`);
  assert.match(r.error, /id de conversa salvo/);
  const resume = run(`const map=JSON.parse(readFileSync(process.env.TEST_HOME+'/.claude/telegram-surfaces.json','utf8')); map.aabbccdd.sessionId='22222222-2222-4222-8222-222222222222'; (await import('node:fs')).writeFileSync(process.env.TEST_HOME+'/.claude/telegram-surfaces.json',JSON.stringify(map)); await bridge.resumeArgument('codex '+id)`);
  // The live wmux session matches the saved conversation: reuse instead of duplicate.
  assert.equal(resume.ok, true);
  assert.match(messages(resume).join(''), /ja esta aberta/);
  const spawned = run(`await bridge.resumeArgument('codex '+id)`, {liveSessionId:'33333333-3333-4333-8333-333333333333'});
  assert.equal(spawned.ok,true);
  const args = spawned.events.find(e=>e.kind==='wmux'&&e.args[0]==='agent'&&e.args[1]==='spawn').args;
  assert.equal(args[args.indexOf('--cmd')+1], 'codex resume '+id);
  assert.doesNotMatch(args.join(' '), /--last/);
});
test('foreign messages and resume callbacks cannot invoke wmux or HTTP', () => {
  const r = run(`await bridge.handle({message:{chat:{id:999},text:'/panes'}}); await bridge.handle({callback_query:{id:'x',message:{chat:{id:999}},data:'sr:codex:'+id}})`);
  assert.equal(r.events.length, 0);
});
test('permission prompt receives no arbitrary task text', () => {
  const r = run(`await bridge.handle(msg('s:aabbccdd teste'))`, { state: 'blocked' });
  assert.match(r.error, /pedindo permissao/);
  assert.equal(writes(r).length, 0);
});
test('stale terminal is rejected instead of silently routing elsewhere', () => {
  const r = run(`await bridge.handle(msg('s:deadbeef teste'))`);
  assert.equal(writes(r).length, 0);
  assert.match(messages(r).join(''), /Nao achei terminal/);
});
test('panel selection routes ordinary text without an id', () => {
  const r=run(`await bridge.handle({callback_query:{id:'q',message:{chat:{id:123}},data:'ui:select:aabbccdd'}});await bridge.handle(msg('continue a tarefa'))`);
  assert.equal(r.ok,true);assert.equal(writes(r).filter(e=>e.args[0]==='send').length,1);
  assert.match(writes(r)[0].args.at(-1),/^\x1b\[200~continue a tarefa/);
});

test('spoken alias preserves provider and session for verified delivery',()=>{
  const r=run(`await bridge.handle(msg('principal execute o teste falado'))`);
  assert.equal(r.ok,true);
  assert.equal(writes(r).filter(e=>e.args[0]==='send').length,1);
  assert.match(writes(r)[0].args.at(-1),/execute o teste falado/);
});

test('audio destination captured before transcription does not follow a later selection change',()=>{
  const r=run(`await bridge.handle({callback_query:{id:'q1',message:{chat:{id:123}},data:'ui:select:aabbccdd'}});const original=bridge.panel.selectedTarget();await bridge.handle({callback_query:{id:'q2',message:{chat:{id:123}},data:'ui:select:deadbeef'}});await bridge.handle({...msg('resposta da transcricao'),destinationCaptured:true,capturedSelection:original})`,{liveOther:true});
  assert.equal(r.ok,true);
  assert.equal(writes(r)[0].args[2],'surf-aabbccdd-live');
});

test('selecting a new agent survives first session metadata and routes the next message', () => {
  const r=run(`const fs=await import('node:fs');const path=process.env.TEST_HOME+'/.claude/telegram-surfaces.json';const map=JSON.parse(fs.readFileSync(path,'utf8'));delete map.aabbccdd.sessionId;fs.writeFileSync(path,JSON.stringify(map));await bridge.handle({callback_query:{id:'q',message:{chat:{id:123}},data:'ui:select:aabbccdd'}});globalThis.testOptions.noSession=false;await bridge.handle(msg('proxima instrucao'))`,{noSession:true,screen:'OpenAI Codex\n› Ask Codex'});
  assert.equal(r.ok,true);
  assert.equal(writes(r).filter(e=>e.args[0]==='send').length,1);
  assert.doesNotMatch(messages(r).at(-1),/Nao achei terminal/);
});
test('explicit reply overrides the sticky selected agent', () => {
  const r=run(`await bridge.handle({callback_query:{id:'q',message:{chat:{id:123}},data:'ui:select:aabbccdd'}});await bridge.handle(msg('continue',{reply_to_message:{text:'[s:deadbeef]'}}))`,{liveOther:true});
  assert.equal(r.ok,true);assert.equal(writes(r)[0].args[2],'surf-deadbeef-closed');
});
test('selected agent receives attachments without a destination caption', () => {
  const r=run(`await bridge.handle({callback_query:{id:'q',message:{chat:{id:123}},data:'ui:select:aabbccdd'}});await bridge.handle(msg('',{document:{file_id:'doc',file_name:'relatorio.pdf'},caption:'analise este arquivo'}))`);
  assert.equal(r.ok,true);assert.match(writes(r)[0].args.at(-1),/analise este arquivo/);
});
test('closed sticky target is rejected rather than inferred from another agent', () => {
  const r=run(`await bridge.handle({callback_query:{id:'q',message:{chat:{id:123}},data:'ui:select:aabbccdd'}});globalThis.testOptions.noState=true;await bridge.handle(msg('continue'))`);
  assert.equal(r.ok,true);assert.equal(writes(r).length,0);
  assert.match(messages(r).join(''),/Nao achei terminal/);
});
test('delivery receipts keep bot receive and PTY send separate from processing evidence', () => {
  const r=run(`await bridge.handle(msg('s:aabbccdd teste'));const tasks=bridge.tracker.status();if(tasks[0].phase!=='sent')throw new Error('false processing stage')`,{state:'working'});
  assert.equal(r.ok,true);
  assert.match(messages(r).join(''),/Recebido pelo bot/);
  assert.ok(r.events.some(e=>e.method==='editMessageText' && /Enviado ao terminal/.test(e.body.text)));
  assert.match(writes(r)[0].args.at(-1),/tg:[a-f0-9]{12}/);
});
test('delivery revalidates conversation identity after routing and before pasting', () => {
  const r=run(`await bridge.handle(msg('s:aabbccdd teste'))`,{replaceOnDelivery:true});
  assert.match(r.error,/conversa mudou/);
  assert.equal(writes(r).length,0);
});
test('a permission prompt arising while the receipt is sent prevents pasting task text', () => {
  const r=run(`await bridge.handle(msg('s:aabbccdd teste'))`,{blockAfterReceipt:true});
  assert.match(r.error,/pedindo permissao/);assert.equal(writes(r).length,0);
});
