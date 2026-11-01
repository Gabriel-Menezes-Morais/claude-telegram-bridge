// Recent project artifacts and the files actually sent through the Telegram CLI.
import { readdirSync, readFileSync, writeFileSync, statSync, realpathSync, existsSync, mkdirSync, renameSync, unlinkSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join, dirname, basename, extname, relative, isAbsolute, parse, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const EXTENSIONS = new Set(['.pdf','.xlsx','.xls','.xlsm','.csv','.ods','.doc','.docx','.odt','.ppt','.pptx','.mp4','.mov','.webm','.mkv','.avi','.zip','.png','.jpg','.jpeg','.svg']);
const SKIP = new Set(['node_modules','appdata','cache','caches','__pycache__','build','dist','vendor','target','telegram-anexos','coverage']);
const MAX_DEPTH = 5, MAX_ENTRIES = 10000, MAX_SENT = 500;
const normalize = value => String(value).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
const keyFor = path => {
  const absolute = resolve(path).replace(/\\/g,'/').replace(/\/$/,'');
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
};
const idFor = path => createHash('sha256').update(keyFor(path)).digest('hex').slice(0,16);
const statePath = home => join(home,'.claude','telegram-artifacts.json');

function readSent(home) {
  try {
    const data=JSON.parse(readFileSync(statePath(home),'utf8'));
    return Array.isArray(data) ? data.filter(row => row && typeof row.path === 'string' && typeof row.projectDir === 'string' && Number.isFinite(row.sentAt)).slice(0,MAX_SENT) : [];
  } catch { return []; }
}

function projectPath(directory) {
  if (typeof directory !== 'string' || !directory.trim()) throw new Error('Informe a pasta do projeto.');
  try {
    const actual=realpathSync(resolve(directory));
    if (!statSync(actual).isDirectory()) throw new Error('not-directory');
    return actual;
  } catch { throw new Error('Pasta do projeto nao encontrada ou nao e um diretorio.'); }
}

function inside(root,path) {
  const delta=relative(root,path);
  return delta === '' || delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta);
}

function record(path,projectDir,source) {
  try {
    const actual=realpathSync(path), info=statSync(actual);
    if (!info.isFile()) return null;
    return {id:idFor(actual),name:basename(actual),path:actual,projectDir,bytes:info.size,modifiedAt:info.mtimeMs,source};
  } catch { return null; }
}

/** Bounded on-demand scanning; the full home directory is never traversed. */
export function listProjectFiles(directory,{limit=100,query='',home=homedir()}={}) {
  const projectDir=projectPath(directory);
  const maximum=Number.isFinite(Number(limit)) ? Math.max(0,Math.floor(Number(limit))) : 100;
  if (!maximum) return [];
  const files=new Map();
  const saved=readSent(home).filter(row => keyFor(row.projectDir) === keyFor(projectDir));
  const isBroad=keyFor(projectDir) === keyFor(home) || keyFor(projectDir) === keyFor(parse(projectDir).root);
  if (isBroad && !saved.length) throw new Error('Escolha uma pasta de projeto especifica; o diretorio pessoal inteiro nao e varrido.');
  let visited=0;
  const walk=(directory,depth) => {
    if (depth > MAX_DEPTH || visited >= MAX_ENTRIES) return;
    let entries;
    try { entries=readdirSync(directory,{withFileTypes:true}); } catch { return; }
    for (const entry of entries) {
      if (++visited > MAX_ENTRIES) break;
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      const path=join(directory,entry.name);
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name.toLowerCase())) walk(path,depth+1);
      } else if (entry.isFile() && EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        const item=record(path,projectDir,'project');
        if (item && inside(projectDir,item.path)) files.set(item.id,item);
      }
    }
  };
  if (!isBroad) walk(projectDir,0);
  for (const savedFile of saved) {
    const item=record(savedFile.path,projectDir,'sent');
    if (item) files.set(item.id,item);
  }
  const search=normalize(query).trim();
  return [...files.values()].filter(item => !search || normalize(item.name).includes(search))
    .sort((a,b) => b.modifiedAt-a.modifiedAt || a.name.localeCompare(b.name))
    .slice(0,maximum);
}

function inferProject(filePath,home,surface,explicit) {
  if (explicit) return projectPath(explicit);
  const short=String(surface || '').match(/^(?:surf-)?([a-f0-9]{8})(?:-|$)/i)?.[1]?.toLowerCase();
  if (short) {
    try {
      const registry=JSON.parse(readFileSync(join(home,'.claude','telegram-surfaces.json'),'utf8'));
      const cwd=registry[short]?.cwd;
      if (typeof cwd === 'string' && cwd) return projectPath(cwd);
    } catch { /* A missing or closed terminal does not make the upload fail. */ }
  }
  return dirname(filePath);
}

/** Call only after Telegram confirms an upload. This function never sends data. */
export function recordSentFile(filePath,{home=homedir(),projectDir='',surface='',sentAt=Date.now()}={}) {
  const actual=realpathSync(resolve(filePath));
  if (!statSync(actual).isFile()) throw new Error('Somente arquivos podem entrar no catalogo.');
  const project=inferProject(actual,home,surface,projectDir);
  const timestamp=Number(sentAt);
  if (!Number.isFinite(timestamp)) throw new Error('Data de envio invalida.');
  const path=statePath(home),lock=join(dirname(path),'telegram-artifacts.lock');
  mkdirSync(dirname(path),{recursive:true});
  let acquired=false;
  for (let attempt=0;attempt<10;attempt++) {
    try { mkdirSync(lock);acquired=true;break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // Recover only an abandoned, empty lock, never recursively remove paths.
      try { if (Date.now()-statSync(lock).mtimeMs > 60000) { rmdirSync(lock);continue; } } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
    }
  }
  if (!acquired) throw new Error('Catalogo ocupado; tente consultar novamente mais tarde.');
  const temporary=`${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const item={id:idFor(actual),path:actual,projectDir:project,surface:String(surface || ''),sentAt:timestamp};
    const rows=readSent(home).filter(row => !(keyFor(row.path) === keyFor(actual) && keyFor(row.projectDir) === keyFor(project)));
    rows.push(item);rows.sort((a,b)=>b.sentAt-a.sentAt);
    writeFileSync(temporary,JSON.stringify(rows.slice(0,MAX_SENT),null,2));
    renameSync(temporary,path);
    return item;
  } finally {
    try { if (existsSync(temporary)) unlinkSync(temporary); } catch {}
    try { rmdirSync(lock); } catch {}
  }
}
