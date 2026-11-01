// Saved conversations only: active panes are discovered independently by wmux.
// Archived Codex sessions are deliberately excluded: resuming them requires an
// explicit unarchive operation, which listing conversations must never perform.
import { openSync, readSync, closeSync, readdirSync, statSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename, dirname } from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cache = new Map();
const normalize = value => String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const textContent = content => typeof content === 'string' ? content : Array.isArray(content)
  ? content.filter(x => x && ['text', 'input_text'].includes(x.type)).map(x => x.text || '').join(' ') : '';

function meaningfulTitle(text) {
  const value = typeof text === 'string' ? text.split(/\s*\[Canal Telegram s:[a-f0-9]{8}\b/i)[0].trim() : '';
  if (!value || /^(?:#\s*AGENTS\.md\s+instructions|<environment_context>|<user_instructions>|<permissions instructions>|<INSTRUCTIONS>|<system-reminder>|This session is being continued|Caveat:)/i.test(value)) return '';
  return value.replace(/\s+/g, ' ').slice(0, 140);
}

function* transcripts(root, depth = 0) {
  if (depth > 6) return;
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && !['subagents', 'node_modules', '.git'].includes(entry.name.toLowerCase())) yield* transcripts(path, depth + 1);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield path;
  }
}

// Transcripts may reach hundreds of MB. Only inspect complete JSON lines from
// the first 256 KiB and final 128 KiB; a single oversized line is safely skipped.
function sampledRows(path, size) {
  const headSize = Math.min(size, 256 * 1024);
  const tailStart = Math.max(headSize, size - 128 * 1024);
  let fd;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(headSize);
    const bytes = readSync(fd, head, 0, head.length, 0);
    let chunks = head.subarray(0, bytes).toString('utf8');
    if (size > headSize) chunks = chunks.slice(0, chunks.lastIndexOf('\n') + 1);
    if (size > headSize) {
      const tail = Buffer.alloc(size - tailStart);
      const count = readSync(fd, tail, 0, tail.length, tailStart);
      let rest = tail.subarray(0, count).toString('utf8');
      // The chunk starts within an arbitrary line when there is a sampling gap.
      if (tailStart > headSize) rest = rest.slice(rest.indexOf('\n') + 1);
      chunks += '\n' + rest;
    }
    const result = [];
    for (const line of chunks.split('\n')) {
      try { const row = JSON.parse(line); if (row && typeof row === 'object') result.push(row); } catch {}
    }
    return result;
  } catch { return []; } finally { if (fd !== undefined) closeSync(fd); }
}

function indexFor(directory, indices) {
  if (indices.has(directory)) return indices.get(directory);
  const indexed = new Map();
  try {
    const file = join(directory, 'sessions-index.json');
    if (statSync(file).size <= 4 * 1024 * 1024) {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      for (const item of Array.isArray(data?.entries) ? data.entries : []) {
        if (!item || typeof item !== 'object') continue;
        if (UUID.test(item.sessionId || '')) indexed.set(item.sessionId.toLowerCase(), {
          cwd: typeof item.projectPath === 'string' && item.projectPath.trim() ? item.projectPath
            : typeof data.originalPath === 'string' ? data.originalPath : '',
          title: meaningfulTitle(item.summary) || meaningfulTitle(item.firstPrompt),
        });
      }
    }
  } catch {}
  indices.set(directory, indexed);
  return indexed;
}

function parseSession(path, agent, indices) {
  let info;
  try { info = statSync(path); } catch { return null; }
  const cached = cache.get(path);
  // Claude's independent index can change while the transcript is unchanged,
  // so cache just the parsed transcript data, then merge fresh index metadata.
  let session;
  if (cached && cached.mtime === info.mtimeMs && cached.size === info.size) session = cached.session;
  else {
    const rows = sampledRows(path, info.size);
    let id = '', cwd = '', title = '', firstPrompt = '', hidden = false;
    if (agent === 'claude') {
      const fileId = basename(path, '.jsonl');
      if (UUID.test(fileId)) id = fileId.toLowerCase();
      for (const row of rows) {
        if (row.isSidechain === true) hidden = true;
        if (!id && UUID.test(row.sessionId || '')) id = row.sessionId.toLowerCase();
        if (!cwd && typeof row.cwd === 'string') cwd = row.cwd;
        if (row.type === 'custom-title' || row.type === 'ai-title') title = meaningfulTitle(row.customTitle || row.aiTitle) || title;
        if (!firstPrompt && row.type === 'user' && !row.isMeta) firstPrompt = meaningfulTitle(textContent(row.message?.content));
      }
    } else {
      const meta = rows.find(row => row.type === 'session_meta')?.payload;
      if (meta) {
        const candidate = meta.id || meta.session_id;
        if (UUID.test(candidate || '')) id = candidate.toLowerCase();
        cwd = typeof meta.cwd === 'string' ? meta.cwd : '';
        hidden = Boolean(meta.source && (typeof meta.source === 'object' && meta.source.subagent
          || typeof meta.source === 'string' && /subagent/i.test(meta.source)));
        hidden ||= Boolean(meta.thread_source && typeof meta.thread_source === 'object' && meta.thread_source.subagent);
      }
      for (const row of rows) {
        const payload = row.payload;
        if (!firstPrompt && row.type === 'event_msg' && payload?.type === 'user_message') firstPrompt = meaningfulTitle(payload.message);
        if (!firstPrompt && row.type === 'response_item' && payload?.role === 'user') firstPrompt = meaningfulTitle(textContent(payload.content));
        if (payload?.type === 'thread_name_updated') title = meaningfulTitle(payload.name) || title;
      }
    }
    session = hidden || !UUID.test(id) ? null : { id, agent, cwd, title, firstPrompt, updatedAt: info.mtimeMs };
    cache.set(path, { mtime: info.mtimeMs, size: info.size, session });
  }
  if (!session) return null;
  const indexed = agent === 'claude' ? indexFor(dirname(path), indices).get(session.id) : null;
  const cwd = session.cwd || indexed?.cwd || '';
  if (!cwd) return null;
  const title = session.title || indexed?.title || session.firstPrompt || basename(cwd.replace(/\\/g, '/')) || agent;
  return { id: session.id, agent, cwd, title, updatedAt: session.updatedAt };
}

/** Synchronous local metadata discovery; never starts, resumes or unarchives agents. */
export function discoverSessions({ home = homedir(), agent = '', query = '', limit = 100 } = {}) {
  const provider = String(agent).toLowerCase();
  if (provider && !['claude', 'codex'].includes(provider)) return [];
  const roots = [
    ['claude', join(home, '.claude', 'projects')],
    ['codex', join(home, '.codex', 'sessions')],
  ];
  const indices = new Map(), sessions = new Map();
  for (const [name, root] of roots) {
    if (provider && provider !== name) continue;
    for (const file of transcripts(root)) {
      const session = parseSession(file, name, indices);
      if (!session) continue;
      const key = `${name}:${session.id}`, previous = sessions.get(key);
      if (!previous || session.updatedAt > previous.updatedAt) sessions.set(key, session);
    }
  }
  const search = normalize(query).trim();
  const maximum = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : 100;
  return [...sessions.values()]
    .filter(session => !search || normalize(`${session.id} ${session.agent} ${session.cwd} ${session.title}`).includes(search))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    .slice(0, maximum);
}

/** Only UUIDs enter the shell command; directory and title belong in separate spawn arguments. */
export function buildResumeCommand(session, flags = '') {
  if (!UUID.test(session?.id || '')) throw new Error('ID de sessão inválido.');
  if (!['claude', 'codex'].includes(session.agent)) throw new Error('Agente não suportado para retomar.');
  const options = String(flags || '').trim();
  if (/[;&|<>\r\n`]|\$\(/.test(options)) throw new Error('Flags de retomada inválidas.');
  const command = session.agent === 'claude' ? 'claude --resume' : 'codex resume';
  return `${command} ${session.id}${options ? ' ' + options : ''}`;
}
