import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, copyFileSync, rmSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

function run(provider, payloads, { reject = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'telegram-notifier-activity-'));
  try {
    mkdirSync(join(home, '.claude/hooks'), { recursive: true });
    mkdirSync(join(home, 'temp'), { recursive: true });
    writeFileSync(join(home, '.claude/telegram.json'), JSON.stringify({ botToken: 'test', chatId: 123, minTurnSeconds: 15 }));
    copyFileSync(fileURLToPath(new URL('../src/tracking.mjs', import.meta.url)), join(home, '.claude/hooks/tracking.mjs'));
    const preload = join(home, 'mock.mjs');
    writeFileSync(preload, `
      import os from 'node:os'; import net from 'node:net'; import {EventEmitter} from 'node:events';
      import {syncBuiltinESMExports} from 'node:module'; import {appendFileSync} from 'node:fs';
      os.homedir=()=>process.env.TEST_HOME;os.tmpdir=()=>process.env.TEST_HOME+'/temp';
      net.connect=()=>{const socket=new EventEmitter();socket.unref=()=>{};socket.destroy=()=>{};socket.setTimeout=()=>{};queueMicrotask(()=>socket.emit('connect'));return socket};
      syncBuiltinESMExports();
      globalThis.fetch=async(url,request)=>{
        if(url!=='https://api.telegram.org/bottest/sendMessage')throw Error('unexpected destination');
        appendFileSync(process.env.TEST_HOME+'/http.jsonl',request.body+'\\n');
        return {ok:${!reject},status:${reject ? 403 : 200},json:async()=>({ok:${!reject},description:${reject ? "'rejected for test'" : 'undefined'},result:{message_id:1}})};
      };
    `);
    const source = pathToFileURL(fileURLToPath(new URL(`../src/${provider === 'claude' ? 'notify.mjs' : provider === 'codex' ? 'codex-notify.mjs' : 'opencode-plugin.js'}`, import.meta.url))).href;
    const env = { ...process.env, TEST_HOME: home, TEMP: join(home, 'temp'), TMPDIR: join(home, 'temp'), CLAUDE_TG_CONFIG: join(home, '.claude/telegram.json'), WMUX_SURFACE_ID: 'surf-aabbccdd-test' };
    if (provider === 'opencode') {
      const code = `const {TelegramPlugin}=await import(${JSON.stringify(source)});const plugin=await TelegramPlugin({directory:'C:/Test'});for(const event of ${JSON.stringify(payloads)})await plugin.event({event});`;
      const child = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, '--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 20000, windowsHide: true });
      assert.ifError(child.error); assert.equal(child.status, 0, child.stderr);
    } else {
      for (const payload of payloads) {
        const child = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, fileURLToPath(source), ...(provider === 'codex' ? ['--stdin'] : [])], { env, input: JSON.stringify(payload), encoding: 'utf8', timeout: 15000, windowsHide: true });
        assert.ifError(child.error); assert.equal(child.status, 0, child.stderr); assert.equal(child.stdout, '');
      }
    }
    let events = [], sent = [];
    try { events = readdirSync(join(home, '.claude/telegram-activity')).map(name => JSON.parse(readFileSync(join(home, '.claude/telegram-activity', name), 'utf8'))); } catch {}
    try { sent = readFileSync(join(home, 'http.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch {}
    return { events, sent };
  } finally {
    assert.equal(dirname(resolve(home)), resolve(tmpdir())); assert.ok(basename(home).startsWith('telegram-notifier-activity-'));
    rmSync(home, { recursive: true, force: true });
  }
}

test('Claude prompt observation stores marker and metadata without prompt contents', () => {
  const r = run('claude', [{ hook_event_name: 'UserPromptSubmit', session_id: 'session-test', cwd: 'C:/Test', prompt: 'private instruction tg:123456abcdef' }]);
  assert.equal(r.sent.length, 0); assert.equal(r.events.length, 1);
  assert.equal(r.events[0].kind, 'accepted'); assert.deepEqual(r.events[0].markers, ['tg:123456abcdef']);
  assert.doesNotMatch(JSON.stringify(r.events), /private instruction/);
});
test('Claude successful permission notification emits pending and announced evidence', () => {
  const r = run('claude', [{ hook_event_name: 'Notification', session_id: 'session-test', cwd: 'C:/Test', message: 'permission required' }]);
  assert.equal(r.sent.length, 1); assert.ok(r.events.some(e=>e.kind==='blocked_pending'));
  assert.ok(r.events.some(e=>e.kind==='blocked'&&e.announced===true));
});
test('Claude short-turn policy suppresses duplicate monitor completion notices', () => {
  const r = run('claude', [{ hook_event_name: 'UserPromptSubmit', session_id: 'session-test', cwd: 'C:/Test', prompt: 'quick' }, { hook_event_name: 'Stop', session_id: 'session-test', cwd: 'C:/Test' }]);
  assert.equal(r.sent.length, 0); assert.ok(r.events.some(e=>e.kind==='completed'&&e.silent===true));
});
test('Claude failed Telegram announcement is observable as unannounced, not success', () => {
  const r = run('claude', [{ hook_event_name: 'Stop', session_id: 'session-test', cwd: 'C:/Test' }], { reject: true });
  assert.ok(r.events.some(e=>e.kind==='completed'&&e.announced===false));
  assert.ok(!r.events.some(e=>e.announced===true));
});
test('Codex completion records announcement result and never persists response body', () => {
  const r = run('codex', [{ hook_event_name: 'Stop', session_id: 'session-test', cwd: 'C:/Test', last_assistant_message: 'private assistant answer' }]);
  assert.equal(r.sent.length, 1); assert.ok(r.events.some(e=>e.kind==='completed'&&e.announced===true));
  assert.doesNotMatch(JSON.stringify(r.events), /private assistant answer/);
});
test('OpenCode observes accepted user marker, tool completion and existing final announcement', () => {
  const r = run('opencode', [
    { type: 'message.updated', properties: { info: { role: 'user', id: 'user-1' } } },
    { type: 'message.part.updated', properties: { part: { type: 'text', text: 'private tg:123456abcdef', messageID: 'user-1', sessionID: 'session-test' } } },
    { type: 'message.updated', properties: { info: { role: 'assistant', id: 'assistant-1' } } },
    { type: 'message.part.updated', properties: { part: { type: 'tool', tool: 'write', id: 'tool-1', state: { status: 'completed' }, sessionID: 'session-test' } } },
    { type: 'message.part.updated', properties: { part: { type: 'text', text: 'private answer', messageID: 'assistant-1', sessionID: 'session-test' } } },
    { type: 'session.idle', properties: { sessionID: 'session-test' } },
  ]);
  assert.equal(r.sent.length, 1); assert.ok(r.events.some(e=>e.kind==='accepted'&&e.markers.includes('tg:123456abcdef')));
  assert.ok(r.events.some(e=>e.kind==='progress'&&e.tool==='write'));
  assert.ok(r.events.some(e=>e.kind==='completed'&&e.announced===true));
  assert.doesNotMatch(JSON.stringify(r.events), /private/);
});
