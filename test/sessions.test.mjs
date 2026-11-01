import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { discoverSessions, buildResumeCommand } from '../src/sessions.mjs';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
function fixture(fn) {
  const home = mkdtempSync(join(tmpdir(), 'telegram-sessions-test-'));
  const put = (relative, rows, time = '2026-10-30T10:00:00Z') => {
    const p = join(home, relative); mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, typeof rows === 'string' ? rows : rows.map(x => JSON.stringify(x)).join('\n') + '\n');
    utimesSync(p, new Date(time), new Date(time)); return p;
  };
  try { return fn(home, put); } finally {
    assert.equal(dirname(resolve(home)), resolve(tmpdir()));
    rmSync(home, { recursive: true, force: true });
  }
}
const claude = (id = A) => [
  { type: 'user', sessionId: id, cwd: 'C:/Projetos/Ação', timestamp: '2026-10-30T09:00:00Z', message: { content: '# AGENTS.md instructions\n<INSTRUCTIONS>boilerplate</INSTRUCTIONS>' } },
  { type: 'user', sessionId: id, cwd: 'C:/Projetos/Ação', message: { content: [{ type: 'text', text: 'Prepare a planilha de vendas' }] } },
  { type: 'ai-title', sessionId: id, aiTitle: 'Planilha de vendas' },
];
const codex = (id = B, source = 'cli') => [
  { type: 'session_meta', payload: { id, cwd: 'C:/Projetos/Financeiro', source, timestamp: '2026-10-31T09:00:00Z' } },
  { type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '<environment_context>system context</environment_context>' }] } },
  { type: 'event_msg', payload: { type: 'user_message', message: 'Corrigir orçamento mensal' } },
];

test('discovers both providers, meaningful titles and newest-first metadata', () => fixture((home, put) => {
  put(`.claude/projects/project/${A}.jsonl`, claude());
  put(`.codex/sessions/2026/10/31/rollout-${B}.jsonl`, codex(), '2026-10-31T10:00:00Z');
  const sessions = discoverSessions({ home });
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].id, B);
  assert.equal(sessions[0].title, 'Corrigir orçamento mensal');
  assert.equal(sessions[1].title, 'Planilha de vendas');
  assert.equal(sessions[1].cwd, 'C:/Projetos/Ação');
  assert.equal(typeof sessions[0].updatedAt, 'number');
}));

test('Telegram channel helper is excluded from conversation titles',()=>fixture((home,put)=>{
  const rows=codex().map(row=>row.payload?.type==='user_message'?{...row,payload:{...row.payload,message:'Prepare o relatorio\n\n[Canal Telegram s:aabbccdd tg:112233445566. Se precisar enviar um arquivo, execute: node caminho]'}}:row);
  put(`.codex/sessions/rollout-${B}.jsonl`,rows);
  assert.equal(discoverSessions({home})[0].title,'Prepare o relatorio');
}));

test('ignores malformed files, Claude sidechains and Codex subagents and archived records', () => fixture((home, put) => {
  put(`.claude/projects/project/${A}.jsonl`, claude());
  put(`.claude/projects/project/subagents/${B}.jsonl`, claude(B));
  put(`.claude/projects/project/${C}.jsonl`, claude(C).map(x => ({ ...x, isSidechain: true })));
  put(`.codex/sessions/rollout-${B}.jsonl`, codex(B, { subagent: { thread_spawn: {} } }));
  put(`.codex/archived_sessions/rollout-${C}.jsonl`, codex(C));
  put('.codex/sessions/bad.jsonl', '{broken\n');
  assert.deepEqual(discoverSessions({ home }).map(x => x.id), [A]);
}));

test('filters agent, accent-insensitive project/title/id and limits after sorting', () => fixture((home, put) => {
  put(`.claude/projects/project/${A}.jsonl`, claude());
  put(`.codex/sessions/rollout-${B}.jsonl`, codex(), '2026-10-31T10:00:00Z');
  assert.equal(discoverSessions({ home, agent: 'claude', query: 'acao' })[0].id, A);
  assert.equal(discoverSessions({ home, query: 'orcamento' })[0].id, B);
  assert.equal(discoverSessions({ home, query: A.slice(0, 13) })[0].id, A);
  assert.equal(discoverSessions({ home, limit: 1 })[0].id, B);
  assert.deepEqual(discoverSessions({ home, agent: 'unknown' }), []);
}));

test('deduplicates provider IDs, preferring newest file', () => fixture((home, put) => {
  put(`.codex/sessions/2026/01/rollout-${B}.jsonl`, codex());
  put(`.codex/sessions/2026/02/rollout-${B}.jsonl`, codex().map(x => x.type === 'session_meta' ? { ...x, payload: { ...x.payload, cwd: 'C:/new-project' } } : x), '2026-10-31T10:00:00Z');
  const sessions = discoverSessions({ home });
  assert.equal(sessions.length, 1); assert.equal(sessions[0].cwd, 'C:/new-project');
}));

test('handles large transcripts without parsing their entire body and reads latest tail title', () => fixture((home, put) => {
  const head = claude().slice(0, 2).map(x => JSON.stringify(x)).join('\n');
  put(`.claude/projects/project/${A}.jsonl`, head + '\n' + 'x'.repeat(2 * 1024 * 1024) + '\n' + JSON.stringify({ type: 'custom-title', sessionId: A, customTitle: 'Título final' }) + '\n');
  assert.equal(discoverSessions({ home })[0].title, 'Título final');
}));

test('uses Claude session index metadata when transcript lacks cwd', () => fixture((home, put) => {
  put(`.claude/projects/project/${A}.jsonl`, [{ type: 'user', sessionId: A, message: { content: 'Task' } }]);
  put('.claude/projects/project/sessions-index.json', JSON.stringify({ version: 1, entries: [{ sessionId: A, projectPath: 'C:/Indexed', summary: 'Indexed title' }] }));
  const result = discoverSessions({ home });
  assert.equal(result[0].cwd, 'C:/Indexed'); assert.equal(result[0].title, 'Indexed title');
}));

test('malformed index cwd does not abort discovery of valid sessions', () => fixture((home, put) => {
  put(`.claude/projects/project/${A}.jsonl`, [{ type: 'file-history-snapshot' }]);
  put(`.claude/projects/project/${C}.jsonl`, [{ type: 'file-history-snapshot' }]);
  put('.claude/projects/project/sessions-index.json', JSON.stringify({ entries: [
    { sessionId: A, projectPath: { invalid: 'object' } },
    { sessionId: C, projectPath: 42 },
  ], originalPath: ['not', 'a', 'path'] }));
  put(`.codex/sessions/rollout-${B}.jsonl`, codex());
  assert.deepEqual(discoverSessions({ home }).map(session => session.id), [B]);
}));

test('resume commands select exact UUID; rejects untrusted IDs and providers', () => {
  assert.equal(buildResumeCommand({ agent: 'claude', id: A }), `claude --resume ${A}`);
  assert.equal(buildResumeCommand({ agent: 'codex', id: B }, '--dangerously-bypass-approvals-and-sandbox'), `codex resume ${B} --dangerously-bypass-approvals-and-sandbox`);
  assert.throws(() => buildResumeCommand({ agent: 'codex', id: 'id & echo injected' }), /sess.o|session/i);
  assert.throws(() => buildResumeCommand({ agent: 'unknown', id: A }), /agent/i);
});

test('missing homes return an empty list and cached metadata refreshes on changes', () => fixture((home, put) => {
  assert.deepEqual(discoverSessions({ home }), []);
  put(`.codex/sessions/rollout-${B}.jsonl`, codex());
  assert.equal(discoverSessions({ home })[0].title, 'Corrigir orçamento mensal');
  put(`.codex/sessions/rollout-${B}.jsonl`, [...codex(), { type: 'event_msg', payload: { type: 'user_message', message: 'A second request' } }], '2026-10-31T10:00:00Z');
  assert.equal(discoverSessions({ home })[0].updatedAt, Date.parse('2026-10-31T10:00:00Z'));
}));
