import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { listProjectFiles, recordSentFile } from '../src/catalog.mjs';

function temporary(run) {
  const root = mkdtempSync(join(tmpdir(), 'telegram-catalog-test-'));
  try { return run(root); }
  finally {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('telegram-catalog-test-'));
    rmSync(root, {recursive:true,force:true});
  }
}
function file(path, body='artifact', time=1700000000) {
  mkdirSync(dirname(path), {recursive:true}); writeFileSync(path,body); utimesSync(path,time,time); return path;
}

test('recent project documents and videos have stable opaque IDs and sort newest first', () => temporary(home => {
  const project = join(home,'project');
  file(join(project,'outputs','dados.XLSX'),'excel',1700000002);
  file(join(project,'outputs','ação.pdf'),'pdf',1700000001);
  file(join(project,'video.mp4'),'video',1700000003);
  file(join(project,'src','main.js'),'code',1700000004);
  const records = listProjectFiles(project,{home});
  assert.deepEqual(records.map(r=>r.name),['video.mp4','dados.XLSX','ação.pdf']);
  assert.equal(records[0].bytes,5);
  assert.equal(records[0].source,'project');
  assert.ok(records.every(r=>/^[a-f0-9]{16}$/.test(r.id)));
  assert.equal(listProjectFiles(project,{home})[0].id,records[0].id);
  assert.equal(listProjectFiles(project,{home,query:'acao',limit:1})[0].name,'ação.pdf');
}));

test('dependency, hidden, incoming and build folders are skipped; filesystem/home are not scanned', () => temporary(home => {
  const project = join(home,'project');
  for (const directory of ['node_modules','.git','.private','AppData','cache','build','dist','telegram-anexos']) file(join(project,directory,'hidden.pdf'));
  file(join(project,'report.pdf'));
  assert.deepEqual(listProjectFiles(project,{home}).map(r=>r.name),['report.pdf']);
  assert.throws(()=>listProjectFiles(home,{home}),/pasta.*projeto|diretorio.*pessoal/i);
  assert.throws(()=>listProjectFiles(dirname(resolve(home)),{home:dirname(resolve(home))}),/pasta.*projeto|diretorio.*pessoal/i);
}));

test('missing/non-directory project paths return useful errors', () => temporary(home => {
  assert.throws(()=>listProjectFiles(join(home,'missing'),{home}),/pasta.*existe|pasta.*encontrada/i);
  const path=file(join(home,'file.pdf'));
  assert.throws(()=>listProjectFiles(path,{home}),/pasta|diretorio/i);
}));

test('external directory junctions are never followed', () => temporary(home => {
  const project=join(home,'project'),outside=join(home,'outside');
  mkdirSync(project); file(join(outside,'secret.pdf'));
  symlinkSync(outside,join(project,'linked'),process.platform==='win32'?'junction':'dir');
  assert.deepEqual(listProjectFiles(project,{home}),[]);
}));

test('tracked sent artifacts outside project are merged only into their exact project', () => temporary(home => {
  const project=join(home,'project'),other=join(home,'other');mkdirSync(project);mkdirSync(other);
  const external=file(join(home,'generated','result.pdf'));
  const tracked=recordSentFile(external,{home,projectDir:project,surface:'surf-abcdef12-test',sentAt:1700000010000});
  assert.match(tracked.id,/^[a-f0-9]{16}$/);
  const records=listProjectFiles(project,{home});
  assert.equal(records.length,1);assert.equal(records[0].source,'sent');assert.equal(records[0].name,'result.pdf');
  assert.deepEqual(listProjectFiles(other,{home}),[]);
  rmSync(external);assert.deepEqual(listProjectFiles(project,{home}),[]);
}));

test('surface registry infers project, repeated sends deduplicate and malformed metadata is ignored', () => temporary(home => {
  const project=join(home,'project');mkdirSync(project);mkdirSync(join(home,'.claude'));
  writeFileSync(join(home,'.claude','telegram-surfaces.json'),JSON.stringify({abcdef12:{surface:'surf-abcdef12-test',cwd:project}}));
  const external=file(join(home,'generated','result.xlsx'));
  recordSentFile(external,{home,surface:'surf-abcdef12-test'});
  recordSentFile(external,{home,surface:'surf-abcdef12-test'});
  assert.equal(listProjectFiles(project,{home}).length,1);
  writeFileSync(join(home,'.claude','telegram-artifacts.json'),JSON.stringify([{path:{bad:true},projectDir:project},{path:external,projectDir:{bad:true}}]));
  assert.deepEqual(listProjectFiles(project,{home}),[]);
  writeFileSync(join(home,'.claude','telegram-artifacts.json'),'invalid JSON');
  recordSentFile(external,{home,projectDir:project});
  assert.equal(listProjectFiles(project,{home}).length,1);
}));

test('scanning is depth bounded and zero result limit is honored', () => temporary(home => {
  const project=join(home,'project');file(join(project,'visible.pdf'));
  file(join(project,'1','2','3','4','5','6','deep.pdf'));
  assert.deepEqual(listProjectFiles(project,{home}).map(r=>r.name),['visible.pdf']);
  assert.deepEqual(listProjectFiles(project,{home,limit:0}),[]);
}));

test('CLI records only confirmed uploads and catalogue failure does not fail successful sending', () => temporary(home => {
  const project=join(home,'project');const artifact=file(join(project,'result.pdf'));
  mkdirSync(join(home,'.claude'));
  writeFileSync(join(home,'.claude','telegram.json'),JSON.stringify({botToken:'fake',chatId:123}));
  const preload=join(home,'preload.mjs');
  writeFileSync(preload,`
    import os from 'node:os';import {syncBuiltinESMExports} from 'node:module';
    os.homedir=()=>process.env.TEST_HOME;syncBuiltinESMExports();
    globalThis.fetch=async()=>Response.json({ok:process.env.REJECT!=='1',description:'test rejection',result:{message_id:42}});
  `);
  const cli=new URL('../src/telegram-send.mjs',import.meta.url);
  const invoke=reject=>spawnSync(process.execPath,['--import',pathToFileURL(preload).href,fileURLToPath(cli),artifact],{env:{...process.env,TEST_HOME:home,CLAUDE_TG_CONFIG:join(home,'.claude','telegram.json'),WMUX_SURFACE_ID:'',REJECT:reject?'1':'0'},encoding:'utf8',windowsHide:true,timeout:10000});
  const rejected=invoke(true);assert.equal(rejected.status,1);assert.equal(listProjectFiles(project,{home})[0].source,'project');
  const success=invoke(false);assert.equal(success.status,0,success.stderr);assert.match(success.stdout,/message_id=42/);assert.equal(listProjectFiles(project,{home})[0].source,'sent');
  rmSync(join(home,'.claude','telegram-artifacts.json'));mkdirSync(join(home,'.claude','telegram-artifacts.json'));
  const indexFailure=invoke(false);assert.equal(indexFailure.status,0,indexFailure.stderr);assert.match(indexFailure.stdout,/Enviado:/);assert.match(indexFailure.stderr,/catalogo/i);
}));
