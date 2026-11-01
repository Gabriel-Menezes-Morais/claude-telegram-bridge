// Observable delivery receipts and long-task notices. No model calls or transcript
// bodies are persisted: only stage, transcript cursors, hashes and delivery metadata.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, openSync, readSync, closeSync, unlinkSync, renameSync } from 'node:fs';
import { join, dirname, resolve, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes, randomUUID, createHash } from 'node:crypto';

const FINAL = new Set(['completed', 'failed', 'closed', 'replaced']);
const KINDS = new Set(['accepted', 'progress', 'blocked', 'completed', 'blocked_pending', 'completed_pending']);
const phaseText = {
  received: 'Recebido pelo bot', sent: 'Enviado ao terminal; aguardando sinal do agente',
  processing: 'Agente processando', blocked: 'Agente precisa de intervenção',
  completed: 'Turno concluído', failed: 'Envio não confirmado', closed: 'Terminal fechado', replaced: 'Conversa do terminal alterada',
};
const clean = (value, length = 180) => String(value || '').replace(/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, '[credencial omitida]').replace(/sk-[A-Za-z0-9_-]{15,}/g, '[credencial omitida]').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, length);
const keyOf = (surface) => String(surface || '').replace(/^surf-/, '').slice(0, 8).toLowerCase();
const validSurface = (surface) => /^surf-[a-f0-9]{8}(?:-[a-z0-9-]+)?$/i.test(String(surface || ''));
export const activityMarkers = (text) => [...new Set(String(text || '').match(/\btg:[a-f0-9]{12}\b/gi) || [])].slice(0, 12).map(s => s.toLowerCase());
export const finalAnswerHash = text => createHash('sha256').update(String(text || '').replace(/\r\n/g, '\n').trim()).digest('hex');

/** The hooks and recovery send identical, independently acknowledged pieces. */
export function finalAnswerParts(body, key) {
  const text = String(body || '').replace(/\r\n/g, '\n').trim();
  if (!text) return [];
  const chunks = [];
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(offset + 3500, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    chunks.push(text.slice(offset, end)); offset = end;
  }
  const footer = /^[a-f0-9]{8}$/i.test(key || '') ? `\n\n[s:${key}]` : '';
  return chunks.map((chunk, i) => `${chunks.length > 1 ? `(${i + 1}/${chunks.length}) ` : ''}${chunk}${footer}`);
}

/** Each hook writes its own tiny file, avoiding shared read/modify/write races. */
export function recordActivity(activity, { home = homedir(), now = Date.now } = {}) {
  try {
    if (!validSurface(activity?.surface) || !KINDS.has(activity?.kind)) return;
    const at = Number(now()), directory = join(home, '.claude', 'telegram-activity');
    const markers = Array.isArray(activity.markers) ? activity.markers.filter(s => /^tg:[a-f0-9]{12}$/i.test(s)).map(s => s.toLowerCase()).slice(0, 12) : [];
    const event = { surface: activity.surface, key: keyOf(activity.surface), kind: activity.kind, at, markers,
      ...(activity.sessionId ? { sessionId: clean(activity.sessionId, 160) } : {}),
      ...(activity.tool ? { tool: clean(activity.tool, 70) } : {}),
      ...(typeof activity.announced === 'boolean' ? { announced: activity.announced } : {}),
      ...(activity.silent === true ? { silent: true } : {}),
      ...(/^[a-f0-9]{64}$/.test(activity.answerHash || '') ? { answerHash: activity.answerHash } : {}),
      ...(Number.isInteger(activity.answerNext) && activity.answerNext >= 0 ? { answerNext: activity.answerNext } : {}),
      ...(Number.isInteger(activity.answerParts) && activity.answerParts > 0 ? { answerParts: activity.answerParts } : {}),
      ...(activity.answerUncertain === true ? { answerUncertain: true } : {}),
    };
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${at}-${randomUUID()}.json`), JSON.stringify(event), { flag: 'wx' });
  } catch { /* Observation must never break an agent hook. */ }
}

/** Mark pending announcements so polling cannot duplicate an in-flight hook. */
export async function withActivityNotice(activity, announce, options) {
  recordActivity({ ...activity, kind: `${activity.kind}_pending` }, options);
  try {
    const result = await announce();
    recordActivity({ ...activity, announced: true }, options);
    return result;
  } catch (error) {
    recordActivity({ ...activity, announced: false }, options);
    throw error;
  }
}

export function formatTaskStatus(task) {
  if (!task) return 'Nenhuma tarefa acompanhada neste terminal.';
  return `${clean(task.label || task.agent)} [s:${task.key}]\n${phaseText[task.phase] || task.phase}${task.lastProgress ? `\n${task.lastProgress}` : ''}${task.reason ? `\n${task.reason}` : ''}`;
}

function within(root, path) {
  const rel = relative(resolve(root), resolve(path));
  return !rel.startsWith('..') && !isAbsolute(rel);
}

function findTranscript(home, agent, sessionId, cache) {
  if (!['claude', 'codex'].includes(agent)) return null;
  if (!/^[a-z0-9_-]{8,160}$/i.test(String(sessionId || ''))) return null;
  const cached = cache.get(`${agent}:${sessionId}`);
  if (cached) { try { if (statSync(cached).isFile()) return cached; } catch {} }
  const root = join(home, agent === 'codex' ? '.codex' : '.claude', agent === 'codex' ? 'sessions' : 'projects');
  const stack = [[root, 0]];
  let visited = 0;
  while (stack.length && visited++ < 12000) {
    const [directory, depth] = stack.pop();
    let children; try { children = readdirSync(directory, { withFileTypes: true }); } catch { continue; }
    for (const child of children) {
      if (child.isSymbolicLink()) continue;
      const path = join(directory, child.name);
      if (child.isDirectory() && depth < 7 && child.name !== 'subagents' && !child.name.startsWith('.')) stack.push([path, depth + 1]);
      else if (child.isFile() && child.name.endsWith('.jsonl') && child.name.includes(sessionId)) {
        cache.set(`${agent}:${sessionId}`, path); return path;
      }
    }
  }
  return null;
}

function readNewEvents(path, offset) {
  let descriptor;
  try {
    const size = statSync(path).size;
    const begin = Math.max(0, Math.min(Number(offset) || 0, size));
    if (begin === size) return { events: [], offset: size };
    descriptor = openSync(path, 'r');
    const buffer = Buffer.alloc(size - begin), count = readSync(descriptor, buffer, 0, buffer.length, begin), bytes = buffer.subarray(0, count);
    const text = bytes.toString('utf8');
    const lines = text.split('\n'), events = [];
    let consumed = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      try { if (line.trim()) events.push({ event: JSON.parse(line), start: begin + consumed, end: begin + consumed + Buffer.byteLength(line, 'utf8') }); }
      catch { if (i === lines.length - 1) break; }
      consumed += Buffer.byteLength(line, 'utf8') + (i < lines.length - 1 ? 1 : 0);
    }
    return { events, offset: begin + consumed };
  } catch { return { events: [], offset: Number(offset) || 0 }; }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(c => ['text', 'input_text', 'output_text'].includes(c?.type)).map(c => c.text || '').join('\n') : '';
}
function userText(event) {
  if (event.type === 'event_msg' && event.payload?.type === 'user_message') return event.payload.message || '';
  if (event.type === 'user' && event.message?.role !== 'assistant') return textOf(event.message?.content);
  if (event.type === 'response_item' && event.payload?.role === 'user') return textOf(event.payload.content);
  return '';
}

function assistantText(event) {
  if (event.type === 'event_msg' && event.payload?.type === 'task_complete') return typeof event.payload.last_agent_message === 'string' ? event.payload.last_agent_message : '';
  if (event.type === 'event_msg' && event.payload?.type === 'agent_message') return typeof event.payload.message === 'string' ? event.payload.message : '';
  if (event.type === 'response_item' && event.payload?.type === 'message' && event.payload.role === 'assistant') return textOf(event.payload.content);
  if (event.type === 'assistant') return textOf(event.message?.content);
  return '';
}
const isTurnComplete = event => event.type === 'event_msg' && event.payload?.type === 'task_complete'
  || event.type === 'assistant' && ['end_turn', 'stop_sequence'].includes(event.message?.stop_reason)
  || event.type === 'system' && event.subtype === 'stop_hook_summary';

function answerFromRecord(path, source) {
  let descriptor;
  try {
    if (!source || !Number.isInteger(source.start) || !Number.isInteger(source.end) || source.start < 0 || source.end <= source.start) return '';
    descriptor = openSync(path, 'r');
    const buffer = Buffer.alloc(source.end - source.start);
    const count = readSync(descriptor, buffer, 0, buffer.length, source.start);
    return assistantText(JSON.parse(buffer.subarray(0, count).toString('utf8')));
  } catch { return ''; }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
}

export function createTaskTracker({ home = homedir(), api, getChatId, now = Date.now, inactivityMs = 600000, progressMs = 120000 } = {}) {
  const file = join(home, '.claude', 'telegram-tasks.json'), eventDirectory = join(home, '.claude', 'telegram-activity');
  let stored = {};
  try { stored = JSON.parse(readFileSync(file, 'utf8')); } catch {}
  const tasks = Array.isArray(stored.tasks) ? stored.tasks.filter(t => /^[a-f0-9]{12}$/.test(t.id) && validSurface(t.surface)).slice(-200) : [];
  const watches = stored.watches && typeof stored.watches === 'object' && !Array.isArray(stored.watches) ? stored.watches : {};
  // Older watchers did not acknowledge final answers. Their stale activity cursor
  // cannot tell us which historical responses were already sent by a Stop hook.
  if (stored.version !== 2) for (const watch of Object.values(watches)) delete watch.transcriptOffset;
  const transcriptCache = new Map(), answerBodies = new Map(), rendering = new Map();
  let polling = false, lastPollAt = Number(stored.lastPollAt) || 0, attemptedAlerts = new Set();
  const persist = () => {
    try {
      mkdirSync(dirname(file), { recursive: true });
      const temp = `${file}.tmp`; writeFileSync(temp, JSON.stringify({ version: 2, tasks: tasks.slice(-200), watches, lastPollAt }, null, 2)); renameSync(temp, file);
    } catch { /* Receipts remain available in memory if a disk is temporarily busy. */ }
  };
  const call = async (method, body) => {
    try { return await api(method, { chat_id: getChatId(), ...body }); }
    catch (error) { return { ok: false, deliveryUnknown: !!(error?.deliveryUnknown || error?.ambiguous || error?.uncertain) }; }
  };
  const buttons = (task) => ({ inline_keyboard: [[
    { text: 'Andamento', callback_data: `tr:status:${task.key}:${task.id || task.actionId}` },
    { text: 'Interromper', callback_data: `tr:stop:${task.key}:${task.id || task.actionId}` },
    { text: 'Arquivos', callback_data: `tr:files:${task.key}:${task.id || task.actionId}` },
  ]] });
  const render = (task) => {
    const previous = rendering.get(task.id) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      if (!task.messageId && task.cardUncertain) return;
      const text = formatTaskStatus(task);
      if (task.lastCardText === text && task.messageId) return;
      const result = await call(task.messageId ? 'editMessageText' : 'sendMessage', {
        text, ...(task.messageId ? { message_id: task.messageId } : {}), reply_markup: buttons(task),
      });
      if (result?.ok) {
        task.messageId ||= result.result?.message_id;
        task.lastCardText = text;
      } else if (!task.messageId && (result?.deliveryUnknown || result?.ambiguous || result?.uncertain)) {
        task.cardUncertain = true; persist();
      }
    });
    rendering.set(task.id, next);
    return next.finally(() => { if (rendering.get(task.id) === next) rendering.delete(task.id); });
  };
  const pending = (surface) => tasks.filter(t => t.surface === surface && !['completed', 'closed', 'replaced'].includes(t.phase));
  const latest = (surface) => pending(surface).at(-1);
  const changed = (task, phase, at = Number(now()), proof = false) => {
    if (!task || FINAL.has(task.phase) && !(proof && task.phase === 'failed' && phase === 'processing')) return;
    task.phase = phase; task.updatedAt = at;
    if (phase === 'processing') { task.startedAt ||= at; if (proof) delete task.reason; }
  };
  const activity = (watch, at) => {
    watch.lastActivityAt = Math.max(Number(watch.lastActivityAt) || 0, Math.min(Number(at) || Number(now()), Number(now())));
    watch.inactivityNotified = false;
  };
  const alert = async (watch, kind, text, task) => {
    if (watch.lastAlertPhase === kind) { delete watch.pendingAlert; return; }
    watch.pendingAlert = { kind, text, taskId: task?.id };
    attemptedAlerts.add(watch.surface);
    const result = await call('sendMessage', { text, reply_markup: buttons(task || watch) });
    if (result?.ok) { watch.lastAlertPhase = kind; delete watch.pendingAlert; }
  };
  const queueAnswer = (watch, record, source, body, eventAt, at) => {
    if (!body.trim() || !source) return;
    const hash = finalAnswerHash(body), id = `${watch.agent}:${watch.sessionId}:${record.start}`;
    const deliveries = watch.answerDeliveries ||= [];
    if (deliveries.some(item => item.id === id || item.hash === hash && item.source.start === source.start)) return;
    const notice = watch.answerNotice;
    const matched = notice?.answerHash === hash && notice.at >= (watch.turnStartedAt || eventAt - 5000);
    const delivery = { id, hash, source, at: eventAt, readyAt: at + 20000, next: matched ? notice.answerNext || 0 : 0,
      ...(matched && notice.announced ? { done: true } : {}), ...(matched && notice.answerUncertain ? { uncertain: true } : {}) };
    deliveries.push(delivery); if (!delivery.done && !delivery.uncertain) answerBodies.set(id, body);
    watch.observedPhase = 'completed'; watch.completedAt = eventAt; watch.nativePending = null;
    watch.progressPending = false; delete watch.pendingAlert;
    for (const candidate of pending(watch.surface)) if (candidate.startedAt || candidate.accepted) changed(candidate, 'completed', at);
  };
  const recoverAnswers = async (watch, task, at) => {
    for (const delivery of watch.answerDeliveries || []) {
      if (delivery.done || delivery.uncertain || at < delivery.readyAt || at < (watch.pendingUntil || 0)) continue;
      const body = answerBodies.get(delivery.id) || (watch.transcriptPath && within(home, watch.transcriptPath) ? answerFromRecord(watch.transcriptPath, delivery.source) : '');
      if (!body || finalAnswerHash(body) !== delivery.hash) continue;
      const parts = finalAnswerParts(body, watch.key);
      for (; delivery.next < parts.length;) {
        let result;
        try { result = await api('sendMessage', { chat_id: getChatId(), text: parts[delivery.next], reply_markup: buttons(task || watch) }); }
        catch (error) { if (error?.ambiguous || error?.uncertain || error?.deliveryUnknown) delivery.uncertain = true; persist(); return; }
        if (!result?.ok) { if (result?.ambiguous || result?.uncertain || result?.deliveryUnknown) delivery.uncertain = true; persist(); return; }
        delivery.next++; persist();
      }
      delivery.done = true; watch.lastAlertPhase = 'completed'; answerBodies.delete(delivery.id); persist();
    }
  };
  const received = async (target, { messageId } = {}) => {
    if (!validSurface(target?.surface)) throw new Error('Terminal inválido para acompanhamento.');
    const id = randomBytes(6).toString('hex'), at = Number(now());
    const task = { id, marker: `tg:${id}`, surface: target.surface, key: keyOf(target.surface), label: clean(target.alias || target.label || target.agent), agent: target.agent,
      cwd: target.cwd, sessionId: target.sessionId, phase: 'received', receivedAt: at, updatedAt: at, lastActivityAt: at, lastProgress: '',
      ...(messageId ? { sourceMessageId: messageId } : {}),
    };
    const transcript = findTranscript(home, task.agent, task.sessionId, transcriptCache);
    if (transcript) { task.transcriptPath = transcript; task.transcriptIdentity = `${task.agent}:${task.sessionId}`; try { task.transcriptOffset = statSync(transcript).size; } catch {} }
    tasks.push(task); if (tasks.length > 200) tasks.splice(0, tasks.length - 200);
    persist(); await render(task); persist();
    return { id, marker: task.marker };
  };
  const submitted = async (id) => {
    const task = tasks.find(t => t.id === id); if (!task) return;
    task.submittedAt = Number(now());
    if (task.phase === 'received') changed(task, 'sent');
    persist(); await render(task); persist();
  };
  const failed = async (id, error) => {
    const task = tasks.find(t => t.id === id); if (!task) return;
    changed(task, 'failed'); task.reason = clean(error?.message || error); persist(); await render(task); persist();
  };
  const drainEvents = () => {
    let names; try { names = readdirSync(eventDirectory).filter(n => /^\d+-[a-f0-9-]+\.json$/.test(n)).slice(0, 4000); } catch { return []; }
    const events = [];
    for (const name of names) {
      const path = join(eventDirectory, name);
      try {
        if (statSync(path).size <= 12000) { const event = JSON.parse(readFileSync(path, 'utf8')); if (validSurface(event.surface) && KINDS.has(event.kind)) events.push(event); }
        unlinkSync(path);
      } catch { /* A writer may still be closing its unique event file. */ }
    }
    const priority = e => e.kind === 'accepted' ? 0 : e.kind === 'progress' ? 1 : e.kind.endsWith('_pending') ? 2 : 3;
    return events.sort((a, b) => a.at - b.at || priority(a) - priority(b));
  };
  const observeTranscript = (observer, watch, entry, task, at) => {
    const sessionId = task ? task.sessionId || entry.sessionId : entry.sessionId || observer.sessionId;
    const identity = `${entry.agent || observer.agent}:${sessionId}`;
    if (observer.transcriptIdentity !== identity) {
      delete observer.transcriptPath; delete observer.transcriptOffset; delete observer.toolNames;
      observer.transcriptIdentity = identity;
    }
    const path = observer.transcriptPath && within(home, observer.transcriptPath) ? observer.transcriptPath : findTranscript(home, entry.agent || observer.agent, sessionId, transcriptCache);
    if (!path) return;
    observer.transcriptPath = path;
    if (!task && observer.transcriptOffset === undefined) { try { observer.transcriptOffset = statSync(path).size; } catch {} return; }
    const growth = readNewEvents(path, observer.transcriptOffset || 0); observer.transcriptOffset = growth.offset;
    const calls = observer.toolNames ||= {};
    for (const record of growth.events) {
      const event = record.event;
      const user = userText(event);
      if (task && user.includes(task.marker)) {
        task.accepted = true; task.markerObservedAt = at;
        // Session discovery can finish after receipt creation. The unique user
        // marker is a safe starting point when no watcher cursor exists yet.
        if (watch.transcriptOffset === undefined && watch.transcriptIdentity !== identity) {
          watch.transcriptIdentity = identity; watch.transcriptPath = path; watch.transcriptOffset = record.start;
        }
      }
      const payload = event.payload || {}, content = event.message?.content;
      const eventAt = Date.parse(event.timestamp) || at;
      if (observer === watch) {
        if (user || event.type === 'event_msg' && payload.type === 'task_started') {
          delete watch.lastAssistant; watch.turnStartedAt = eventAt;
        }
        const body = assistantText(event);
        if (body.trim()) watch.lastAssistant = { start: record.start, end: record.end };
        if (isTurnComplete(event)) {
          const source = body.trim() ? { start: record.start, end: record.end } : watch.lastAssistant;
          queueAnswer(watch, record, source, body || answerFromRecord(path, source), eventAt, at);
        }
      }
      const blocks = Array.isArray(content) ? content : [];
      for (const block of blocks) if (block.type === 'tool_use' && block.id) calls[block.id] = clean(block.name, 70);
      if (event.type === 'response_item' && payload.type === 'function_call') calls[payload.call_id] = clean(payload.name, 70);
      const isAssistant = event.type === 'assistant'
        || event.type === 'event_msg' && ['agent_message', 'agent_reasoning', 'task_started'].includes(payload.type)
        || event.type === 'response_item' && (['function_call', 'function_call_output', 'reasoning'].includes(payload.type) || payload.type === 'message' && payload.role === 'assistant');
      const result = blocks.find(block => block.type === 'tool_result');
      const completedTool = payload.type === 'function_call_output' ? calls[payload.call_id] || 'ferramenta' : result ? calls[result.tool_use_id] || 'ferramenta' : '';
      if ((!task || task.accepted) && (isAssistant || completedTool) && eventAt > (watch.completedAt || 0)) {
        activity(watch, at); watch.observedPhase = 'processing';
        if (task) { task.lastActivityAt = at; changed(task, 'processing', at, true); }
        if (completedTool) {
          watch.lastProgress = `Ferramenta concluída: ${completedTool}`; watch.progressPending = true;
          if (task) task.lastProgress = watch.lastProgress;
        }
      }
      if (Object.keys(calls).length > 80) delete calls[Object.keys(calls)[0]];
    }
  };
  const poll = async ({ entries = {}, states = [], presentSurfaces, offline = false } = {}) => {
    if (polling) return;
    polling = true;
    try {
      attemptedAlerts = new Set();
      const at = Number(now()), list = offline ? Object.values(watches).filter(watch => !watch.closed)
        : Array.isArray(entries) ? entries : Object.entries(entries).map(([key, value]) => ({ key, ...value }));
      const active = new Map(list.filter(e => validSurface(e.surface)).map(e => [e.surface, e]));
      const present = offline ? new Set(Object.keys(watches))
        : presentSurfaces ? new Set(presentSurfaces.map(s => typeof s === 'string' ? s : s.id || s.surfaceId)) : new Set(active.keys());
      const resumed = !lastPollAt || at - lastPollAt > 60000; lastPollAt = offline ? 0 : at;
      for (const [surface, entry] of active) {
        const state = states.find(s => s.surfaceId === surface), old = watches[surface];
        if (offline) { old.offline = true; continue; }
        const identityChanged = old && (old.agent && entry.agent && old.agent !== entry.agent || old.sessionId && entry.sessionId && old.sessionId !== entry.sessionId);
        if (identityChanged) {
          for (const delivery of old.answerDeliveries || []) answerBodies.delete(delivery.id);
          delete watches[surface];
        }
        const watch = watches[surface] ||= { surface, key: keyOf(surface), label: clean(entry.alias || entry.label || entry.agent), agent: entry.agent, sessionId: entry.sessionId, lastActivityAt: at, lastProgressAt: at };
        if (!watch.transcriptIdentity) {
          const baseline = pending(surface).find(candidate => candidate.transcriptIdentity === `${entry.agent}:${entry.sessionId}` && candidate.transcriptOffset !== undefined);
          if (baseline) { watch.transcriptIdentity = baseline.transcriptIdentity; watch.transcriptPath = baseline.transcriptPath; watch.transcriptOffset = baseline.transcriptOffset; }
        }
        if (!/^[a-f0-9]{12}$/.test(watch.actionId || '')) watch.actionId = randomBytes(6).toString('hex');
        watch.agent = entry.agent; if (entry.cwd) watch.cwd = entry.cwd; if (entry.sessionId) watch.sessionId = entry.sessionId;
        for (const candidate of pending(surface)) {
          if (candidate.agent && entry.agent && candidate.agent !== entry.agent || candidate.sessionId && entry.sessionId && candidate.sessionId !== entry.sessionId) {
            candidate.phase = 'replaced'; candidate.updatedAt = at; candidate.reason = 'O agente ou a conversa deste terminal mudou; o acompanhamento anterior foi encerrado.';
          } else if (!candidate.sessionId && entry.sessionId) candidate.sessionId = entry.sessionId;
        }
        watch.label = clean(entry.alias || entry.label || entry.agent); watch.closed = false; watch.offline = false;
        if (state?.state && (!state.sessionId || !watch.sessionId || state.sessionId === watch.sessionId)) {
          const reason = state.state === 'blocked' ? clean(state.reason, 600) : '';
          if (reason) watch.reason = reason;
          else if (watch.reason) {
            const previousReason = watch.reason; delete watch.reason; delete watch.blockedReasonNotified;
            for (const candidate of pending(surface)) if (candidate.reason === previousReason) {
              delete candidate.reason;
              if (state.state === 'working' && candidate.phase === 'blocked') changed(candidate, 'processing', at, true);
            }
          }
        }
        if (resumed) activity(watch, at);
        if (state?.updatedAt && Number(state.updatedAt) > (Number(watch.lastNativeAt) || 0)) {
          watch.lastNativeAt = Number(state.updatedAt); activity(watch, state.updatedAt);
        }
        if (watch.state !== state?.state) {
          if (state?.state === 'blocked') watch.nativePending = { kind: 'blocked', at };
          else if (watch.state === 'working' && ['idle', 'done'].includes(state?.state)) watch.nativePending = { kind: 'completed', at };
          else if (state?.state === 'working') { watch.lastAlertPhase = null; watch.nativePending = null; watch.observedPhase = 'processing'; delete watch.pendingAlert; }
          watch.state = state?.state || null;
        }
      }
      const hookEvents = drainEvents();
      for (const event of hookEvents) {
        const watch = watches[event.surface]; if (!watch || !active.has(event.surface)) continue;
        const entry = active.get(event.surface);
        if (event.sessionId && (entry.sessionId || watch.sessionId) && event.sessionId !== (entry.sessionId || watch.sessionId)) continue;
        const task = latest(event.surface), candidates = pending(event.surface), eventAt = Math.min(Number(event.at) || at, at);
        if (event.answerHash) {
          const previous = watch.answerNotice?.answerHash === event.answerHash ? watch.answerNotice : null;
          watch.answerNotice = { answerHash: event.answerHash, answerNext: Math.max(previous?.answerNext || 0, event.answerNext || 0), answerParts: event.answerParts,
            answerUncertain: previous?.answerUncertain === true || event.answerUncertain === true, announced: previous?.announced === true || event.announced === true || event.silent === true, at: eventAt };
          for (const delivery of watch.answerDeliveries || []) if (delivery.hash === event.answerHash && eventAt >= delivery.at - 5000) {
            delivery.next = Math.max(delivery.next, event.answerNext || 0);
            if (event.answerUncertain) delivery.uncertain = true;
            if (event.announced || event.silent) { delivery.done = true; answerBodies.delete(delivery.id); }
          }
        }
        if (event.kind.startsWith('completed') && event.answerHash && watch.turnStartedAt) {
          const matching = (watch.answerDeliveries || []).filter(delivery => delivery.hash === event.answerHash);
          if (matching.length && matching.every(delivery => delivery.at < watch.turnStartedAt)) continue;
        }
        if (event.kind.endsWith('_pending')) { watch.pendingUntil = eventAt + 30000; continue; }
        if (event.kind === 'accepted') {
          watch.pendingUntil = 0; watch.lastAlertPhase = null; watch.observedPhase = 'processing'; delete watch.pendingAlert; activity(watch, eventAt);
          for (const candidate of candidates) if (eventAt >= candidate.receivedAt && event.markers?.includes(candidate.marker)) {
            candidate.sessionId ||= event.sessionId || entry.sessionId;
            candidate.accepted = true; candidate.lastActivityAt = eventAt; changed(candidate, 'processing', eventAt, true);
          }
        } else if (event.kind === 'progress') {
          activity(watch, eventAt); watch.observedPhase = 'processing'; delete watch.pendingAlert; watch.lastProgress = `Ferramenta concluída: ${clean(event.tool || 'atividade', 70)}`; watch.progressPending = true;
          for (const candidate of candidates) if (candidate.accepted) { candidate.lastProgress = watch.lastProgress; candidate.lastActivityAt = eventAt; changed(candidate, 'processing', eventAt, true); }
        } else {
          watch.pendingUntil = 0; watch.nativePending = null; activity(watch, eventAt);
          const phase = event.kind === 'blocked' ? 'blocked' : 'completed';
          watch.observedPhase = phase;
          if (phase === 'completed') watch.completedAt = eventAt;
          for (const candidate of candidates) if (eventAt >= candidate.receivedAt && (phase === 'blocked' || candidate.startedAt || candidate.phase === 'blocked')) changed(candidate, phase, eventAt);
          if (event.announced || event.silent) { watch.lastAlertPhase = phase; if (phase === 'completed' && !event.answerHash) watch.announcedAt = eventAt; delete watch.pendingAlert; }
          else if (phase === 'blocked') await alert(watch, phase, `${watch.label} [s:${watch.key}]\nO agente precisa de intervenção ou permissão.`, task);
          if (phase === 'completed') watch.completionEvidence = { at: eventAt, answerHash: event.answerHash, announced: event.announced === true || event.silent === true };
        }
      }
      for (const [surface, watch] of Object.entries(watches)) {
        const entry = active.get(surface), task = latest(surface);
        if (!entry) {
          if (present.has(surface)) continue;
          watch.closed = true;
          for (const item of tasks.filter(t => t.surface === surface && !FINAL.has(t.phase))) changed(item, 'closed', at);
          continue;
        }
        const candidates = pending(surface).filter(candidate => ['received', 'sent', 'processing', 'blocked', 'failed'].includes(candidate.phase));
        for (const candidate of candidates) observeTranscript(candidate, watch, entry, candidate, at);
        observeTranscript(watch, watch, entry, null, at);
        if (watch.completionEvidence && watch.lastAssistant && watch.completionEvidence.at >= (watch.turnStartedAt || 0)) {
          const evidence = watch.completionEvidence;
          const body = answerFromRecord(watch.transcriptPath, watch.lastAssistant);
          if (!evidence.answerHash || evidence.answerHash === finalAnswerHash(body)) queueAnswer(watch, watch.lastAssistant, watch.lastAssistant, body, evidence.at, at);
          if (evidence.announced) for (const delivery of watch.answerDeliveries || []) {
            if (evidence.answerHash ? delivery.hash === evidence.answerHash : delivery.source.start === watch.lastAssistant.start) delivery.done = true;
          }
          delete watch.completionEvidence;
        }
        if (watch.announcedAt) for (const delivery of watch.answerDeliveries || []) if (delivery.at <= watch.announcedAt) { delivery.done = true; answerBodies.delete(delivery.id); }
        await recoverAnswers(watch, task, at);
        if (watch.reason) {
          watch.observedPhase = 'blocked'; watch.nativePending = null; watch.progressPending = false;
          for (const candidate of pending(surface)) if (!FINAL.has(candidate.phase)) {
            changed(candidate, 'blocked', at); candidate.reason = watch.reason;
          }
          if (watch.blockedReasonNotified !== watch.reason) {
            const kind = `blocked-reason:${finalAnswerHash(watch.reason)}`;
            await alert(watch, kind, `${watch.label} [s:${watch.key}]\n${watch.reason}`, task);
            if (watch.lastAlertPhase === kind) watch.blockedReasonNotified = watch.reason;
          }
        }
        if (!offline && watch.nativePending && at - watch.nativePending.at >= 20000 && at >= (watch.pendingUntil || 0)) {
          const kind = watch.nativePending.kind;
          await alert(watch, kind, `${watch.label} [s:${watch.key}]\n${kind === 'blocked' ? 'O agente precisa de intervenção ou permissão.' : 'O agente concluiu o turno.'}`, task);
          for (const candidate of pending(surface)) if (kind === 'blocked' || candidate.startedAt) changed(candidate, kind, at);
          watch.nativePending = null;
        }
        if (watch.pendingAlert && !attemptedAlerts.has(surface)) {
          const queued = watch.pendingAlert;
          await alert(watch, queued.kind, queued.text, tasks.find(t => t.id === queued.taskId));
        }
        if (!offline && watch.progressPending && at - (watch.lastProgressAt || 0) >= progressMs) {
          const result = await call('sendMessage', { text: `${watch.label} [s:${watch.key}]\nEtapa registrada: ${watch.lastProgress}`, reply_markup: buttons(task || watch) });
          if (result?.ok) { watch.lastProgressAt = at; watch.progressPending = false; }
        }
        const processing = task ? task.phase === 'processing' : watch.observedPhase === 'processing';
        if (!offline && processing && !watch.inactivityNotified && at - watch.lastActivityAt >= inactivityMs) {
          const minutes = Math.max(1, Math.floor((at - watch.lastActivityAt) / 60000));
          const result = await call('sendMessage', { text: `${watch.label} [s:${watch.key}]\nSem atividade observada há ${minutes} min. Isso pode ser uma operação longa; consulte o andamento antes de interromper.`, reply_markup: buttons(task || watch) });
          if (result?.ok) watch.inactivityNotified = true;
        }
      }
      if (!offline) for (const task of tasks) if (!FINAL.has(task.phase) && !present.has(task.surface)) changed(task, 'closed', at);
      for (const task of tasks) await render(task);
      for (const watch of Object.values(watches)) if (watch.answerDeliveries?.length > 20) {
        const keep = new Set(watch.answerDeliveries.filter(delivery => delivery.done).slice(-20));
        watch.answerDeliveries = watch.answerDeliveries.filter(delivery => !delivery.done || keep.has(delivery));
      }
      const old = Object.keys(watches).filter(surface => watches[surface].closed);
      for (const surface of old.slice(0, Math.max(0, old.length - 100))) delete watches[surface];
      persist();
    } finally { polling = false; }
  };
  const status = (surface) => tasks.filter(t => !surface || t.surface === surface || t.key === surface).map(t => ({ ...t })).reverse();
  const watchStatus = (surface) => {
    if (!surface) return Object.keys(watches).map(key => watchStatus(key));
    const watch = watches[surface] || Object.values(watches).find(w => w.key === surface);
    if (!watch) return null;
    const phase = watch.closed ? 'closed' : watch.observedPhase || (watch.state === 'working' ? 'processing' : watch.state === 'blocked' ? 'blocked' : 'idle');
    return { surface: watch.surface, key: watch.key, agent: watch.agent, label: watch.label, cwd: watch.cwd, phase, lastActivityAt: watch.lastActivityAt, lastProgress: watch.lastProgress || '', sessionId: watch.sessionId, actionId: watch.actionId,
      reason: watch.reason, offline: watch.offline === true, answerUncertain: (watch.answerDeliveries || []).some(delivery => delivery.uncertain && !delivery.done) };
  };
  const actionTarget = (key, binding) => {
    if (!/^[a-f0-9]{8}$/.test(key || '') || !/^[a-f0-9]{12}$/.test(binding || '')) return null;
    const task = tasks.find(t => t.key === key && t.id === binding);
    if (task) return { surface: task.surface, agent: task.agent, sessionId: task.sessionId, phase: task.phase };
    const watch = Object.values(watches).find(w => w.key === key && w.actionId === binding && !w.closed);
    return watch ? { surface: watch.surface, agent: watch.agent, sessionId: watch.sessionId, phase: watchStatus(watch.surface).phase } : null;
  };
  // An explicit user request may read a historical final, including when the
  // normal hook sent it or the renderer is unavailable. This never enqueues it.
  const readFinalAnswer = (key, binding) => {
    if (!/^[a-f0-9]{8}$/.test(key || '') || binding && !/^[a-f0-9]{12}$/.test(binding)) return null;
    const watch = Object.values(watches).find(item => item.key === key);
    const target = binding ? tasks.find(item => item.key === key && item.id === binding)
      || (watch?.actionId === binding ? watch : null) : watch;
    if (!target?.sessionId || !['claude', 'codex'].includes(target.agent)) return null;
    const identity = `${target.agent}:${target.sessionId}`;
    const path = target.transcriptIdentity === identity && target.transcriptPath && within(home, target.transcriptPath)
      ? target.transcriptPath : findTranscript(home, target.agent, target.sessionId, transcriptCache);
    if (!path) return null;
    let lastAssistant = null, final = null;
    for (const record of readNewEvents(path, 0).events) {
      const event = record.event;
      if (userText(event) || event.type === 'event_msg' && event.payload?.type === 'task_started') lastAssistant = null;
      const body = assistantText(event);
      if (body.trim()) lastAssistant = { body, source: { start: record.start, end: record.end } };
      if (isTurnComplete(event) && lastAssistant) final = lastAssistant;
    }
    if (!final) return null;
    const delivery = watch?.agent === target.agent && watch.sessionId === target.sessionId
      ? watch.answerDeliveries?.find(item => item.hash === finalAnswerHash(final.body) && item.source.start === final.source.start) : null;
    return { body: final.body, surface: target.surface, key, agent: target.agent, sessionId: target.sessionId,
      label: target.label, cwd: target.cwd, answerUncertain: delivery?.uncertain === true && !delivery.done };
  };
  return { received, submitted, failed, poll, status, watchStatus, actionTarget, readFinalAnswer };
}
