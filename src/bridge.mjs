// Ponte de volta: le as suas respostas no Telegram e digita no terminal wmux certo.
// Roda como daemon. Config e logs ficam em ~/.claude/.
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { createServer } from "node:net";
import { pathToFileURL } from "node:url";
import { sendFile, downloadFile, telegramUrl } from "./files.mjs";
import { discoverSessions, buildResumeCommand } from "./sessions.mjs";
import { createPanel } from "./panel.mjs";
import { createTaskTracker } from "./tracking.mjs";
import { recordSentFile } from "./catalog.mjs";
import { createNotificationTransport } from "./notifier-transport.mjs";

const HOME = homedir().split(String.fromCharCode(92)).join("/");
const CONFIG = process.env.CLAUDE_TG_CONFIG || `${HOME}/.claude/telegram.json`;
const SURFACES = `${HOME}/.claude/telegram-surfaces.json`;
const OFFSET = `${HOME}/.claude/telegram-bridge.offset`;
const LOG = `${HOME}/.claude/telegram-bridge.log`;
const STATE = join(tmpdir(), "claude-tg-state");
// Node 24 no Windows recusa spawn de .cmd, entao chamamos o wmux.js direto.

// Onde esta o CLI do wmux. Ordem: config, variavel que o proprio wmux injeta,
// caminho padrao da instalacao.
function cfgWmux() {
  try {
    const c = JSON.parse(readFileSync(CONFIG, "utf8"));
    if (c.wmuxCli && existsSync(c.wmuxCli)) return c.wmuxCli;
  } catch {}
  if (process.env.WMUX_CLI && existsSync(process.env.WMUX_CLI)) return process.env.WMUX_CLI;
  return `${HOME}/wmux/app/resources/cli/wmux.js`;
}

const WMUX_JS = cfgWmux();

const log = (m) => { try { appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`); } catch {} };
let cfg = JSON.parse(readFileSync(CONFIG, "utf8"));
// Relido a cada mensagem: mudar requireTarget/minTurnSeconds nao exige reiniciar.
const reloadCfg = () => { try { cfg = JSON.parse(readFileSync(CONFIG, "utf8")); } catch {} };

// Wi-Fi oscila: uma falha de rede nao pode engolir um audio em silencio.
// Com `as` ("json" | "blob" | "text") o corpo e lido DENTRO do retry e do timeout:
// sem isso um download lento estourava fora do try e nunca era tentado de novo.
const fetchRetry = async (url, opts = {}, tries = 4) => {
  let last;
  let host = url; try { host = new URL(url).host; } catch {}
  for (let i = 0; i < tries; i++) {
    try {
      const { timeoutMs = 8000, as, ...rest } = opts;
      const r = await fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
      if (!as) return r;
      const body = as === "json" ? await r.json() : as === "blob" ? await r.blob() : await r.text();
      return { ok: r.ok, status: r.status, body };
    } catch (e) { last = e; log(`rede falhou (${i + 1}/${tries}) ${host}: ${e.cause?.code || e.message}`); }
    if(i+1<tries)await new Promise((r) => setTimeout(r, 700 * (i + 1)));
  }
  throw last;
};

const api = async (m, body, options = {}) => {
  const response = await fetchRetry(telegramUrl(cfg, m), {
  // long-poll precisa de folga; o resto falha rapido
  timeoutMs: options.timeoutMs ?? (m === "getUpdates" ? 45000 : 8000),
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    as: "json",
  }, options.tries ?? 4);
  if (!response.ok || !response.body?.ok) throw new Error(`Telegram ${m}: ${response.body?.description || response.status}`);
  return response.body;
};

const reply = async (text) => {
  if (text.length > 3800) {
    await sendDocument("resposta.md", text, text.slice(0, 200) + " ..."); return { ok: true };
  }
  const r = await api("sendMessage", { chat_id: cfg.chatId, text: text.slice(0, 3800) });
  log(r?.ok ? `reply enviado msg_id=${r.result?.message_id}: ${text.slice(0, 60)}` : `reply falhou: ${r?.description || "sem resposta"}`);
  return r;
};

// A failed progress/receipt message must not abort or repeat terminal work.
const notify = async (text) => {
  try { await reply(text); }
  catch (error) { log(`aviso Telegram falhou: ${error.message}`); }
};

const wmux = (args) => new Promise((res, reject) => {
  execFile(process.execPath, [WMUX_JS, ...args], { windowsHide: true, timeout: 20000, maxBuffer: 4e6,
    env: { ...process.env, WMUX_RPC_TIMEOUT_MS: "12000" } }, (err, out, errOut) => {
    if (err) {
      const detail = String(errOut || err.code || "comando falhou").trim();
      log(`wmux erro ${args[0]}: ${detail}`);
      reject(new Error(`wmux ${args[0]}: ${detail}`));
      return;
    }
    res(String(out || ""));
  });
});


const SURFACES_W = SURFACES;
const readScreen = async (surface, lines = 80) => {
  const out = await wmux(["read-screen", "--surface", surface, "--lines", String(lines)]);
  try { return JSON.parse(out).text || ""; } catch { return ""; }
};

// Espera o Claude do pane novo ficar pronto, respondendo o "trust this folder".
const waitReady = async (surface, seconds = 90) => {
  const deadline=Date.now()+seconds*1000;
  while(Date.now()<deadline) {
    let screen="";
    try {screen=await readScreen(surface);} catch(error) {log(`aguardando Claude: ${error.message}`);}
    if (/trust this folder/i.test(screen)) {
      await wmux(["send-key", "down", "--surface", surface]);
      await new Promise((r) => setTimeout(r, 500));
      await wmux(["send-key", "enter", "--surface", surface]);
      log(`pasta confirmada em ${surface}`);
    } else if (/shift\+tab to cycle|❯ Try "/.test(screen)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
};

const waitAgentReady = async (ids, agent, seconds = 90) => {
  const deadline=Date.now()+seconds*1000;
  while(Date.now()<deadline) {
    const managed=JSON.parse(await wmux(["agent","list"])).agents?.find(row=>row.agentId===ids.agentId);
    if(managed?.status==="exited")throw new Error(`${agent} encerrou antes de ficar pronto (codigo ${managed.exitCode ?? "desconhecido"}). A conversa nao foi retomada.`);
    let screen="";
    try {screen=await readScreen(ids.surfaceId);} catch(error) {log(`aguardando ${agent}: ${error.message}`);}
    if(agent==="codex" && /›/.test(screen) && /codex|gpt-|openai/i.test(screen) || agent==="opencode" && /opencode/i.test(screen))return true;
    await pause(2000);
  }
  throw new Error(`O ${agent} ainda nao ficou pronto. Abra Andamento ou /tela para conferir antes de enviar.`);
};

const registerSurface = (surface, label, agentId, agent = "claude", extra = {}) => {
  const short = surface.replace(/^surf-/, "").slice(0, 8);
  try {
    const map = existsSync(SURFACES_W) ? JSON.parse(readFileSync(SURFACES_W, "utf8")) : {};
    map[short] = { ...map[short], surface, label, ...(agentId ? { agentId } : {}), agent, at: Date.now(), ...extra };
    writeFileSync(SURFACES_W, JSON.stringify(map, null, 2));
  } catch {}
  return short;
};

// /novo [pasta] | tarefa  -> abre um terminal Claude novo e ja manda a tarefa
const spawnAgent = async (arg, cli = "claude") => {
  const [rawCwd, ...rest] = arg.split("|");
  const task = rest.join("|").trim();
  if (!task) { await reply("Use: /novo <pasta ou apelido> | <tarefa>" + String.fromCharCode(10) + "Ex: /novo hunter | rode os testes" + String.fromCharCode(10) + "/pastas mostra os apelidos."); return; }

  const dir = resolveDir(task ? rawCwd : "");
  if (dir.none) { await reply(`Nao achei pasta "${dir.none}". Mande /pastas <parte do nome> para ver as opcoes.`); return; }
  if (dir.options) {
    await reply(["Varias pastas combinam. Repita com o nome exato:", ...dir.options.map((d) => `  ${d.name}`)].join(String.fromCharCode(10)));
    return;
  }
  const cwd = dir.full;

  const out = await wmux(["agent", "spawn", "--cmd", `${cli}${flagsFor(cli)}`, "--cwd", cwd, "--label", cwd.split(/[\/]/).filter(Boolean).pop() || cli]);
  let ids;
  try { ids = JSON.parse(out); } catch { await reply(`Nao consegui abrir o terminal em ${cwd}.`); return; }

  const label = cwd.split(/[\/]/).filter(Boolean).pop() || "claude";
  const short = registerSurface(ids.surfaceId, label, ids.agentId, cli, { cwd });
  await notify(`Abrindo ${cli} em ${label} [s:${short}]. Mando a tarefa quando ele subir.`);

  if (cli === "claude") {
    const ready = await waitReady(ids.surfaceId);
    if (!ready) { await reply(`O terminal [s:${short}] demorou a subir. Mande a tarefa na mao com s:${short} <texto>.`); return; }
  } else {
    await waitAgentReady(ids, cli);
  }

  await submitTracked({key:short,surface:ids.surfaceId,label,agent:cli,cwd},task);
  log(`novo agente ${label} [${short}]: ${task.slice(0, 80)}`);
  await notify(`Tarefa enviada para ${label} [s:${short}].`);
};

const HELP = [
  "Comandos:",
  "/status  - painel: quem roda, quem espera voce, ultima linha",
  "/panes  - somente agentes ativos e ids",
  "/sessoes [claude|codex] [filtro]  - escolher conversa salva",
  "/resume [agente] <id>  - retomar a conversa exata",
  "/arquivo s:<id> <caminho>  - receber um arquivo do projeto",
  "/enviar s:<id>  - enviar um rascunho que ficou no terminal",
  "/parar s:<id>  - manda Esc, interrompe sem matar",
  "/diff s:<id> [arquivo]  - o que o agente mudou de verdade",
  "/tela s:<id>  - ultimas 25 linhas do pane",
  "/retomar s:<id>  - reabre a conversa de um terminal fechado",
  "",
  "Foto ou arquivo: mande respondendo a notificacao do terminal;",
  "a legenda vira a ordem e o caminho do arquivo vai junto.",
  "/pastas [filtro]  - lista os apelidos de pasta",
  "/novo <apelido> | <tarefa>  - abre um Claude novo ja com a tarefa",
  "/codex <apelido> | <tarefa>  - o mesmo, com o Codex",
  "/opencode <apelido> | <tarefa>  - o mesmo, com o OpenCode",
  "/scan  - registra panes abertos na mao",
  "/nome s:<id> <apelido>  - da um nome falavel ao terminal",
  "/matar s:<id>  - encerra aquele terminal",
  "",
  "Para falar com um terminal: responda a notificacao dele,",
  "ou use  s:<id> texto  ou  @pasta texto",
].join(String.fromCharCode(10));


// Voce nao decora caminho: o bot resolve apelido -> pasta.
// Onde procurar projetos quando voce diz so o apelido da pasta.
// Sobrescreva com "projectRoots": [{ "dir": "...", "deep": true }] no config.
const DEFAULT_ROOTS = [
  { dir: `${HOME}/Documents`, deep: true },
  { dir: `${HOME}/Desktop`, deep: false },
  { dir: `${HOME}/projects`, deep: true },
  { dir: HOME, deep: false },
];
const ROOTS = (() => {
  try {
    const c = JSON.parse(readFileSync(CONFIG, "utf8"));
    if (Array.isArray(c.projectRoots) && c.projectRoots.length) {
      return c.projectRoots.map((r) => (typeof r === "string" ? { dir: r, deep: true } : r));
    }
  } catch {}
  return DEFAULT_ROOTS;
})();
const SKIP = /^(AppData|OneDrive|node_modules|\.git|Meus |Minhas |Ambiente |Dados de|Configura|Menu |Modelos|Recent|SendTo|Searches|Links|Cookies|Favorites|Contacts|Saved Games|Music|Pictures|Videos|Downloads)/i;

// Varre as pastas conhecidas (nivel 1, e nivel 2 onde faz sentido) e poe
// repositorio git na frente, que e o que ele costuma querer abrir.
const projectDirs = () => {
  const found = [];
  const push = (root, name, full) => {
    if (found.some((f) => f.full.toLowerCase() === full.toLowerCase())) return null;
    let mtime = 0;
    try { mtime = statSync(full).mtimeMs; } catch {}
    const isRepo = existsSync(`${full}/.git`);
    const entry = { name, full, mtime, isRepo, root };
    found.push(entry);
    return entry;
  };
  for (const { dir, deep } of ROOTS) {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || SKIP.test(e.name)) continue;
      const full = `${dir}/${e.name}`;
      const added = push(dir, e.name, full);
      if (!deep || (added && added.isRepo)) continue;
      let kids = [];
      try { kids = readdirSync(full, { withFileTypes: true }); } catch { continue; }
      for (const k of kids) {
        if (!k.isDirectory() || k.name.startsWith(".") || SKIP.test(k.name)) continue;
        push(full, k.name, `${full}/${k.name}`);
      }
    }
  }
  return found.sort((a, b) => (b.isRepo - a.isRepo) || (b.mtime - a.mtime));
};

// Aceita caminho completo, ou apelido. Devolve {full} ou {options} ou {none}.
const resolveDir = (raw) => {
  const q = raw.trim().replace(/^["']|["']$/g, "");
  if (!q) return { full: HOME };
  if (/^[a-z]:/i.test(q)) { const full = q.split(String.fromCharCode(92)).join("/"); return existsSync(full) ? { full } : { none: q }; }
  const dirs = projectDirs();
  const low = q.toLowerCase();
  const exact = dirs.filter((d) => d.name.toLowerCase() === low);
  const partial = exact.length ? exact : dirs.filter((d) => d.name.toLowerCase().includes(low));
  if (partial.length === 1) return { full: partial[0].full };
  if (partial.length > 1) return { options: partial.slice(0, 12) };
  return { none: q };
};


// Audio do Telegram -> texto. Voce fala, o terminal recebe digitado.
// Tres etapas com timeout proprio. Os 8 s padrao serviam para JSON pequeno; o
// download do audio e o Whisper (~10% da duracao do audio) estouravam nele.
const transcribe = async (fileId) => {
  const local=cfg.localTranscription;
  if (!local && !cfg.openaiKey) throw new Error("Transcricao nao configurada. Configure a transcricao local ou uma chave OpenAI valida.");
  let etapa = "getFile";
  try {
    const info = (await fetchRetry(`https://api.telegram.org/bot${cfg.botToken}/getFile?file_id=${fileId}`, { as: "json" })).body;
    if (!info.ok) { log(`getFile falhou: ${info.description}`); return null; }

    etapa = "download";
    const blob = (await fetchRetry(`https://api.telegram.org/file/bot${cfg.botToken}/${info.result.file_path}`,
      { as: "blob", timeoutMs: 45000 }, 3)).body;
    log(`audio baixado: ${Math.round(blob.size / 1024)} KB`);

    if(local) {
      etapa="transcricao local";
      const directory=await mkdtemp(join(tmpdir(),"telegram-audio-")),file=join(directory,"audio.ogg");
      try {
        await writeFile(file,Buffer.from(await blob.arrayBuffer()));
        const language=String(cfg.transcribeLang || "pt");
        const result=await new Promise((resolve,reject)=>execFile(local.python,[`${HOME}/.claude/hooks/transcribe-local.py`,file,"--model",local.model,"--language",language],
          {windowsHide:true,timeout:180000,maxBuffer:4e6,encoding:"utf8"},(error,out)=>error?reject(new Error("A transcricao local falhou. Confira a instalacao do modelo local.")):resolve(out)));
        return String(JSON.parse(result).text || "").trim();
      } finally {await unlink(file).catch(()=>{});await rmdir(directory).catch(()=>{});}
    }

    const form = new FormData();
    form.append("file", blob, "audio.ogg");
    form.append("model", cfg.transcribeModel || "whisper-1");
    if (cfg.transcribeLang) form.append("language", cfg.transcribeLang);

    etapa = "whisper";
    const r = await fetchRetry("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST", headers: { authorization: `Bearer ${cfg.openaiKey}` }, body: form, as: "json", timeoutMs: 90000,
    }, 2);
    if (!r.ok) {
      log(`transcricao recusada: HTTP ${r.status}; codigo ${r.body?.error?.code || "desconhecido"}`);
      if(r.status===401)throw new Error("A chave OpenAI de transcricao foi recusada. Configure uma chave valida ou a transcricao local.");
      throw new Error(`A transcricao foi recusada pelo provedor (HTTP ${r.status}).`);
    }
    return (r.body.text || "").trim();
  } catch (e) {
    log(`transcricao falhou na etapa ${etapa}: ${e.cause?.code || e.message}`);
    if(/transcricao.*(?:recusada|local falhou)|chave OpenAI/i.test(e.message))throw e;
    return null;
  }
};


// Serialize writes to each terminal without holding messages until a turn ends.
const deliveries = new Map();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const launchInBackground = operation => {
  Promise.resolve().then(operation).catch(async error=>{
    log(`abertura de agente falhou: ${error.message}`);
    await notify(`Nao consegui preparar a conversa: ${error.message}`);
  });
};
const telegramPrompt = (body, key, marker = "") => `${body}\n\n[Canal Telegram s:${key}${marker ? ` ${marker}` : ""}. Se precisar enviar um arquivo ao usuario, execute: node "${HOME}/.claude/hooks/telegram-send.mjs" "CAMINHO_DO_ARQUIVO" --surface "surf-${key}". Use o caminho real do arquivo gerado; o comando envia PDF, Excel, videos e outros anexos ao chat.]`;

const paneState = async (surface) => {
  const data = JSON.parse(await wmux(["agent-state", "--surface", surface]));
  return data.state?.state || null;
};

const typeInto = async (surface, body, agent = "", state = null) => {
  // Acknowledge both writes. Bracketed paste preserves newlines as a single draft.
  const text = String(body).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  const result = JSON.parse(await wmux(["send", "--surface", surface, `\x1b[200~${text}\x1b[201~`]));
  if (!result.ok) throw new Error("O wmux nao confirmou a colagem. A mensagem nao sera repetida automaticamente.");
  await pause(1500);
  try {
    const keys = agent === "claude" && state === "working"
      ? [["x", "--ctrl"], ["s", "--ctrl"]] : [["enter"]];
    for (const keyspec of keys) {
      const sent = JSON.parse(await wmux(["send-key", ...keyspec, "--surface", surface]));
      if (!sent.ok) throw new Error("tecla nao confirmada");
    }
    // ConPTY may acknowledge Enter while Codex is still consuming the paste.
    // Retry only the key, and only when the exact draft remains after the last
    // prompt. A submitted turn has a new empty prompt or an interrupt indicator.
    const marker = text.match(/\btg:[a-f0-9]{12}\b/i)?.[0];
    if (agent === "codex" && marker) {
      await pause(1200);
      let screen = "";
      try { screen = await readScreen(surface); } catch { /* Tracker awaits actual acceptance. */ }
      if (pendingCodexDraft(screen,marker,text)) {
        const sent = JSON.parse(await wmux(["send-key", "enter", "--surface", surface]));
        if (!sent.ok) throw new Error("tecla nao confirmada");
        log(`Enter reaplicado ao rascunho confirmado em ${surface}`);
      }
    }
  } catch {
    throw new Error(`Texto colado, mas o envio nao foi confirmado. Use /enviar s:${surface.replace(/^surf-/, "").slice(0, 8)} para enviar o rascunho sem colar de novo.`);
  }
};

const pendingCodexDraft = (screen, marker, prompt="") => {
  const draft=screen.slice(screen.lastIndexOf("›")+1);
  const key=prompt.match(/\[Canal Telegram s:([a-f0-9]{8})\b/i)?.[1];
  const body=prompt.split(/\s*\[Canal Telegram s:/)[0].replace(/\s+/g," ").trim().slice(0,80);
  const matching=draft.includes(marker) || key && body && draft.replace(/\s+/g," ").includes(body) && draft.includes(`Telegram s:${key}`);
  return screen.includes("›") && matching
    && (/tab to queue message/i.test(draft) || !/esc to interrupt|working\s*\(/i.test(draft));
};

const marcaCelular = (key) => {
  try { mkdirSync(STATE, { recursive: true }); writeFileSync(join(STATE, `phone-${key}.txt`), String(Date.now())); } catch {}
};

const submitTracked = async (target, body) => {
  let receipt;
  try {
    receipt = await tracker.received(target);
    const native=JSON.parse(await wmux(["agent-state","--surface",target.surface])).state;
    const provider=native?.sessionProvider || native?.agent;
    if(provider && provider!==target.agent || target.sessionId && native?.sessionId && target.sessionId!==native.sessionId)throw new Error("O agente ou a conversa mudou antes do envio. Escolha o destino novamente em Agentes.");
    const state=native?.state || null;
    const observed=liveSnapshot?.states.find(row=>row.surfaceId===target.surface);
    if(observed?.state==="blocked" && observed.reason)throw new Error(observed.reason);
    if (state === "blocked") throw new Error("O agente esta pedindo permissao. Responda pelos botoes antes de enviar uma nova instrucao.");
    marcaCelular(target.key);
    await typeInto(target.surface, telegramPrompt(body, target.key, receipt?.marker), target.agent, state);
    log(`texto e envio confirmados pelo wmux para ${target.label} [${target.key}]`);
    if (receipt) await tracker.submitted(receipt.id);
    if(receipt && target.agent==="codex")for(const delay of [3000,10000]) {
      setTimeout(()=>verifyDraftSubmission(target,receipt,telegramPrompt(body,target.key,receipt.marker)).catch(error=>log(`verificacao do envio: ${error.message}`)),delay).unref();
    }
  } catch (error) {
    if (receipt) await tracker.failed(receipt.id, error);
    throw error;
  }
};

const verifyDraftSubmission = async (target, receipt, prompt="") => {
  if(target.agent!=="codex")return;
  const latest=tracker.status(target.surface)[0];
  if(latest?.id!==receipt.id || latest.accepted || !["received","sent"].includes(latest.phase))return;
  const native=JSON.parse(await wmux(["agent-state","--surface",target.surface])).state;
  const provider=native?.sessionProvider || native?.agent;
  if(native?.state==="blocked" || provider && provider!==target.agent || latest.sessionId && native?.sessionId && latest.sessionId!==native.sessionId)return;
  const screen=await readScreen(target.surface);
  if(pendingCodexDraft(screen,receipt.marker,prompt)) {
    const result=JSON.parse(await wmux(["send-key","enter","--surface",target.surface]));
    if(!result.ok)throw new Error("O wmux nao confirmou Enter no rascunho pendente.");
    log(`Enter reaplicado ao rascunho pendente ${receipt.marker} em ${target.surface}`);
  }
};

const deliver = async (target, body) => {
  const previous = deliveries.get(target.surface) || Promise.resolve();
  const job = previous.catch(() => {}).then(async () => {
    await refreshLive();
    const current=activeSurfaces()[target.key];
    if (!current) throw new Error("Este terminal foi fechado. Use /panes ou /sessoes para escolher outro.");
    if(current.surface!==target.surface || current.agent!==target.agent || target.sessionId && current.sessionId && current.sessionId!==target.sessionId)throw new Error("O agente ou a conversa mudou antes do envio. Escolha o destino novamente em Agentes.");
    await submitTracked({key:target.key,...current},body);
  });
  deliveries.set(target.surface, job);
  try { await job; } finally { if (deliveries.get(target.surface) === job) deliveries.delete(target.surface); }
};

// Resposta longa vira arquivo em vez de ser cortada em 3800 caracteres.
const sendDocument = async (nome, conteudo, legenda) => {
  const form = new FormData();
  form.append("chat_id", String(cfg.chatId));
  form.append("document", new Blob([conteudo], { type: "text/markdown" }), nome);
  if (legenda) form.append("caption", legenda.slice(0, 900));
  const r = await fetch(telegramUrl(cfg, "sendDocument"), { method: "POST", body: form, signal: AbortSignal.timeout(60000) });
  const data = await r.json();
  if (!r.ok || !data.ok) throw new Error(`Telegram recusou o documento: ${data.description || r.status}`);
  log(`documento ${nome} confirmado`);
};

const git = (cwd, args) => new Promise((res) => {
  execFile("git", ["-C", cwd, ...args], { windowsHide: true, maxBuffer: 8e6 }, (err, out, errOut) => {
    res(String(out || errOut || (err ? err.message : "")));
  });
});

// Baixa foto/documento do Telegram para a pasta do terminal.
const baixarAnexo = async (fileId, nomeSugerido, destinoDir, fileSize) => {
  return downloadFile(cfg, fileId, { directory: `${destinoDir}/telegram-anexos`, fileName: nomeSugerido, fileSize });
};

// Flags de subida por harness, vindas do config. Vazio = o agente sobe
// perguntando permissao, e cada pergunta dele vira push no seu Telegram.
//   claude:   --dangerously-skip-permissions
//   codex:    --dangerously-bypass-approvals-and-sandbox
//   opencode: --auto
const flagsFor = (cli) => {
  const f = cfg.spawnFlags && cfg.spawnFlags[cli];
  return f ? ` ${String(f).trim()}` : "";
};

const surfaces = () => { try { return JSON.parse(readFileSync(SURFACES, "utf8")); } catch { return {}; } };

let liveSnapshot = null;
let liveRefresh = null;
const commandProvider=command=>command?.match(/^(?:"[^"\r\n]*[\\/]|[^\s"\r\n]*[\\/])?(claude|codex|opencode)(?:\.(?:cmd|exe|ps1))?"?(?:\s|$)/i)?.[1]?.toLowerCase();
const mainSideSnapshot = (states, agents, error) => {
  const eligible=new Set();
  for(const entry of Object.values(surfaces())) {
    if(!entry?.surface)continue;
    const state=states.find(row=>row.surfaceId===entry.surface);
    if(state?.sessionId && entry.sessionId && state.sessionId!==entry.sessionId)continue;
    const managed=agents.find(row=>row.surfaceId===entry.surface && row.status==="running" && (!entry.agentId || row.agentId===entry.agentId));
    const provider=state?.sessionProvider || state?.agent;
    if(provider && provider!==entry.agent)continue;
    if(managed && commandProvider(managed.cmd)===entry.agent || provider===entry.agent && state?.sessionId && ["working","blocked","idle","done"].includes(state.state))eligible.add(entry.surface);
  }
  if(!eligible.size)throw error;
  log(`wmux renderer indisponivel; ${eligible.size} agentes confirmados pelo processo`);
  liveSnapshot={ids:eligible,presentIds:liveSnapshot?.presentIds || new Set(eligible),states,agents,offline:true};
  return activeSurfaces();
};
const refreshLive = () => {
  if(liveRefresh)return liveRefresh;
  liveRefresh=loadLiveSnapshot().finally(()=>{liveRefresh=null;});
  return liveRefresh;
};
const loadLiveSnapshot = async () => {
  const [workspaceResult, stateResult, agentResult] = await Promise.allSettled([
    wmux(["list-workspaces"]).then(JSON.parse),
    wmux(["agent-state"]).then(JSON.parse),
    wmux(["agent", "list"]).then(JSON.parse),
  ]);
  const stateData=stateResult.status==="fulfilled"?stateResult.value:{states:[]};
  const agentData=agentResult.status==="fulfilled"?agentResult.value:{agents:[]};
  if(workspaceResult.status!=="fulfilled")return mainSideSnapshot(stateData.states || [],agentData.agents || [],workspaceResult.reason);
  const workspaceData=workspaceResult.value;
  const workspaces = workspaceData.workspaces || [];
  let rows;
  try {rows = await Promise.all(workspaces.map(async (workspace) => {
    const data = JSON.parse(await wmux(["list-surfaces", "--workspace", workspace.id]));
    return (data.surfaces || []).filter((s) => s.type === "terminal").map((s) => ({ ...s, workspace }));
  }));} catch(error) {return mainSideSnapshot(stateData.states || [],agentData.agents || [],error);}
  const states = stateData.states || [], agents = agentData.agents || [];
  const eligible = new Set();
  await Promise.all(rows.flat().map(async (surface) => {
    const st = states.find((s) => s.surfaceId === surface.id);
    const managed = agents.find((a) => a.surfaceId === surface.id && a.status === "running");
    const old = surfaces()[surface.id.replace(/^surf-/, "").slice(0, 8)];
    const executable = commandProvider(managed?.cmd);
    const provider = st?.sessionProvider || st?.agent || executable || old?.agent;
    if (!["claude", "codex", "opencode"].includes(provider)) return;
    let screen="";
    if(provider==="claude") {
      try {screen=await readScreen(surface.id);} catch {}
      const limit=screen.match(/you['’]ve hit your [^\r\n]+/i)?.[0];
      if(limit && /Stop and wait for limit to reset/i.test(screen)) {
        const blocked={...st,surfaceId:surface.id,sessionProvider:provider,sessionId:st?.sessionId || old?.sessionId,state:"blocked",reason:`Claude: ${limit}`,updatedAt:Date.now()};
        const index=states.findIndex(row=>row.surfaceId===surface.id);
        if(index>=0)states[index]=blocked;else states.push(blocked);
      }
    }
    let identified = Boolean(executable || st?.sessionId && ["working", "blocked", "idle", "done"].includes(st.state));
    if (!identified) {
      // Manual Codex panes may not report live state. Verify the current TUI,
      // rather than treating a historical registry entry as an active process.
      if(!screen)try { screen = await readScreen(surface.id); } catch {}
      identified = provider === "codex"
        ? /\u203a/.test(screen) && /codex|gpt-|openai/i.test(screen)
        : provider === "claude"
          ? /\u276f/.test(screen) && /for shortcuts|shift\+tab|bypass permissions|accept edits|esc to interrupt|claude/i.test(screen)
          : /opencode/i.test(screen) && /ctrl|tab|esc/i.test(screen);
    }
    if (!identified) return;
    eligible.add(surface.id);
    const cwd = old?.cwd || managed?.cwd || surface.workspace.cwd;
    if (!old || old.agent !== provider || managed?.cwd && old.cwd !== managed.cwd || st?.sessionId && old.sessionId !== st.sessionId) {
      registerSurface(surface.id, old?.label || managed?.label || cwd?.split(/[\\/]/).filter(Boolean).pop() || provider,
        managed?.agentId, provider, { cwd: managed?.cwd || cwd, ...(st?.sessionId ? { sessionId: st.sessionId } : {}) });
    }
  }));
  liveSnapshot = { ids: eligible, presentIds:new Set(rows.flat().map(row=>row.id)), states, agents };
  return activeSurfaces();
};

const activeSurfaces = () => {
  if (!liveSnapshot) return {};
  return Object.fromEntries(Object.entries(surfaces()).filter(([key, value]) => key !== "__last" && liveSnapshot.ids.has(value.surface)));
};

const tracker = createTaskTracker({home:HOME,api:async(method,body)=>{
  if(method!=="sendMessage")return api(method,body,{timeoutMs:2500,tries:1});
  try {
    const sent=await createNotificationTransport({cfg,totalMs:6000,requestMs:5000,maxAttempts:1}).sendMessage(body.text,body.reply_markup?.inline_keyboard);
    return {ok:true,result:{message_id:sent.messageId}};
  } catch(error) {error.uncertain=error.deliveryUnknown;throw error;}
},getChatId:()=>cfg.chatId});
const panel = createPanel({
  home:HOME,api,getChatId:()=>cfg.chatId,getActive:activeSurfaces,refreshLive,
  getOffline:()=>liveSnapshot?.offline === true,
  getStates:()=>liveSnapshot?.states || [],getTracker:()=>tracker,
  getProjects:()=>Object.values(surfaces()).filter(value=>value && typeof value.cwd === "string").sort((a,b)=>(b.at||0)-(a.at||0)).map(value=>({cwd:value.cwd,label:value.alias || value.label})),
  showSessions:()=>showSessions(),sendFile:(file,options)=>sendFile(cfg,file,options),
  stopAgent:async (key,expected)=>{
    const target=activeSurfaces()[key];
    if(!target)throw new Error("Esse agente nao esta mais ativo.");
    const native=JSON.parse(await wmux(["agent-state","--surface",target.surface])).state;
    const provider=native?.sessionProvider || native?.agent;
    if(expected && (expected.agent!==target.agent || expected.sessionId && target.sessionId && expected.sessionId!==target.sessionId) || provider && provider!==target.agent || target.sessionId && native?.sessionId && target.sessionId!==native.sessionId)throw new Error("A conversa mudou. Escolha o agente novamente antes de interromper.");
    const result=JSON.parse(await wmux(["send-key","esc","--surface",target.surface]));
    if(!result.ok)throw new Error("O wmux nao confirmou a interrupcao.");
  },
});

let monitorRunning = false;
const monitorTasks = async () => {
  if(monitorRunning)return;
  monitorRunning = true;
  try {
    await refreshLive();
    await tracker.poll(liveSnapshot.offline?{offline:true}:{entries:activeSurfaces(),states:liveSnapshot.states,presentSurfaces:[...liveSnapshot.presentIds]});
  } catch(error) {
    log(`acompanhamento indisponivel: ${error.message}`);
    try {await tracker.poll({offline:true});} catch {}
  }
  finally {monitorRunning=false;}
};

const sessionChoices = new Map();
const sessionMenus = new Map();
let menuSequence = 0;
const sendSessionPage = async (token, offset = 0, messageId) => {
  const all = sessionMenus.get(token);
  if (!all || !Number.isInteger(offset) || offset < 0 || offset >= all.length) throw new Error("Lista expirada. Abra /sessoes novamente.");
  const lines = [`Conversas salvas · ${offset + 1} a ${Math.min(offset + 8, all.length)} de ${all.length}:`], keyboard = [];
  for (const session of all.slice(offset, offset + 8)) {
    sessionChoices.set(`${session.agent}:${session.id}`, session);
    const title = String(session.title || session.cwd || session.id).replace(/\s+/g, " ").slice(0, 75);
    lines.push(`${session.agent} · ${title}\n${session.cwd.slice(-180)}\n${new Date(session.updatedAt).toLocaleString("pt-BR")} · ${session.id}`);
    keyboard.push([{ text: `${session.agent}: ${title}`.slice(0, 60), callback_data: `sr:${session.agent}:${session.id}` }]);
  }
  const navigation = [];
  if (offset > 0) navigation.push({ text: "Mais recentes", callback_data: `sp:${token}:${Math.max(0, offset - 8)}` });
  if (offset + 8 < all.length) navigation.push({ text: "Mais antigas", callback_data: `sp:${token}:${offset + 8}` });
  if (navigation.length) keyboard.push(navigation);
  lines.push("Toque para retomar. /sessoes <agente> <projeto ou titulo> filtra a lista.");
  await api(messageId ? "editMessageText" : "sendMessage", { chat_id: cfg.chatId, ...(messageId ? { message_id: messageId } : {}), text: lines.join("\n\n").slice(0, 4096), reply_markup: { inline_keyboard: keyboard } });
};
const showSessions = async (arg = "") => {
  const match = arg.trim().match(/^(claude|codex)\b\s*(.*)$/i);
  const agent = match?.[1]?.toLowerCase() || "", query = match ? match[2] : arg.trim();
  const all = discoverSessions({ home: HOME, agent, query, limit: 10000 });
  if (!all.length) { await reply("Nenhuma conversa salva encontrada para esse filtro. Use /sessoes claude ou /sessoes codex."); return; }
  const token = (++menuSequence).toString(36);
  if (sessionMenus.size >= 5) sessionMenus.delete(sessionMenus.keys().next().value);
  sessionMenus.set(token, all);
  await sendSessionPage(token);
};

const resumeSession = async (session) => {
  if (!session.cwd || !existsSync(session.cwd)) throw new Error("A pasta desta conversa nao existe mais neste computador.");
  try { await refreshLive(); } catch { /* Spawn below reports the wmux failure. */ }
  const existing = Object.entries(activeSurfaces()).find(([, v]) => v.agent === session.agent && v.sessionId === session.id);
  if (existing) { await reply(`Essa conversa ja esta aberta em ${existing[1].label} [s:${existing[0]}]. Responda esta mensagem para continuar.`); return; }
  if (session.agent === "opencode" && !/^[a-z0-9_-]{1,160}$/i.test(session.id)) throw new Error("ID de conversa OpenCode invalido.");
  const cmd = session.agent === "opencode"
    ? `opencode --session ${session.id}${flagsFor("opencode")}`
    : buildResumeCommand(session, flagsFor(session.agent).trim());
  const ids = JSON.parse(await wmux(["agent", "spawn", "--cmd", cmd, "--cwd", session.cwd, "--label", session.title?.slice(0, 60) || session.agent]));
  const key = registerSurface(ids.surfaceId, session.cwd.split(/[\\/]/).filter(Boolean).pop() || session.agent, ids.agentId, session.agent,
    { cwd: session.cwd, sessionId: session.id });
  await notify(`Abrindo conversa ${session.agent}: ${session.title || session.id}\n[s:${key}]`);
  if(session.agent==="claude") {
    if(!await waitReady(ids.surfaceId))throw new Error("O Claude nao ficou pronto. Confira /tela antes de enviar.");
  } else await waitAgentReady(ids,session.agent);
  await refreshLive();
  await notify(`Conversa retomada: ${session.title || session.id}\nConversa ${session.id}\n[s:${key}]`);
};

const resumeArgument = async (arg, background = false) => {
  if (!arg.trim()) { await showSessions(); return; }
  const pane = arg.trim().match(/^\[?s:([a-f0-9]{4,8})\]?$/i);
  if (pane) {
    const matches = Object.entries(surfaces()).filter(([k]) => k !== "__last" && k.startsWith(pane[1].toLowerCase()));
    if (matches.length !== 1) throw new Error("Terminal nao encontrado ou id ambiguo. Use /sessoes.");
    const hit = matches[0][1];
    if (!hit.sessionId) throw new Error("Esse terminal nao tem id de conversa salvo. Use /sessoes para escolher no historico.");
    const launch=()=>resumeSession({ ...hit, id: hit.sessionId });
    if(background)launchInBackground(launch);else await launch();return;
  }
  const match = arg.trim().match(/^(?:(claude|codex)\s+)?([a-f0-9-]{8,36})$/i);
  if (!match) { await showSessions(arg); return; }
  const choices = discoverSessions({ home: HOME, agent: match[1] || "", query: match[2], limit: 100 }).filter((s) => s.id.startsWith(match[2].toLowerCase()));
  if (choices.length !== 1) { await reply("Conversa nao encontrada ou id ambiguo. Use /sessoes <agente> <filtro>."); return; }
  if(background)launchInBackground(()=>resumeSession(choices[0]));else await resumeSession(choices[0]);
};


const norm = (t) => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

// Distancia de edicao: o Whisper troca "claude" por "Cláudio", "backend" por
// "Randam". Comparacao exata perderia todos esses.
const dist = (a, b) => {
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
};

// Quanto erro perdoar: nome curto exige quase exato, nome longo aceita mais.
const tolerance = (word) => (word.length <= 4 ? 0 : word.length <= 6 ? 2 : 3);

// Em audio ninguem fala "s:eb2ac583". O comeco da frase nomeia o terminal:
// "myapp, roda os testes" / "no backend ..." / "terminal front, ...".
const FILLERS = /^(manda|mande|envia|envie|fala|diz|no|na|pro|pra|para|o|a|terminal|pane|agente)\s+/i;
const matchSpoken = (text) => {
  const map = activeSurfaces();
  const known = Object.entries(map).filter(([k]) => k !== "__last")
    .map(([key, v]) => ({ key, ...v, words: norm(v.alias || v.label).replace(/^[^a-z0-9]+/, "") }))
    .filter((k) => k.words);
  if (!known.length) return null;

  const original = text.replace(/^[,.\s]+/, "");
  let head = norm(original);
  let cut = original.length - head.length;
  for (let i = 0; i < 3; i++) {
    const before = head;
    head = head.replace(FILLERS, "");
    cut += before.length - head.length;
  }

  const tokens = head.split(/\s+/).filter(Boolean);
  let best = null;
  for (const k of known) {
    const nWords = k.words.split(/\s+/).length;
    for (let take = nWords; take <= nWords + 1 && take <= tokens.length; take++) {
      const candidate = tokens.slice(0, take).join(" ").replace(/[,.:;!?]+$/, "");
      const d = dist(candidate, k.words);
      if (d <= tolerance(k.words) && (!best || d < best.d)) {
        best = { d, k, consumed: tokens.slice(0, take).join(" ").length, ambiguous: false };
      } else if (best && d === best.d && k.key !== best.k.key) {
        best.ambiguous = true;
      }
    }
  }
  if (!best || best.ambiguous) return null;

  const body = original.slice(cut + best.consumed).replace(/^[,.:;!?\s]+/, "").trim();
  if (!body) return null;
  log(`audio roteado por nome "${best.k.words}" (erro ${best.d})`);
  return { ...best.k, label: best.k.alias || best.k.label, body };
};

// Tres formas de dizer para qual terminal vai, nesta ordem:
//   1. prefixo explicito no texto:  "s:ab12cd34 roda os testes"  ou  "@hunter roda os testes"
//   2. responder (reply) a notificacao daquele terminal
//   3. nenhuma das duas -> o ultimo terminal que notificou
const resolve = (update, text) => {
  const map = activeSurfaces();
  const pick = (key) => (key && map[key] ? { key, body: null, ...map[key] } : null);  // ...map traz surface, label, cwd, agent

  const byId = text.match(/^\[?s:([0-9a-f]{4,8})\]?\s+([\s\S]+)$/i);
  if (byId) {
    const keys = Object.keys(map).filter((k) => k.startsWith(byId[1].toLowerCase()));
    const key = keys.length === 1 ? keys[0] : null;
    const hit = pick(key);
    if (hit) return { ...hit, body: byId[2].trim() };
    return { missing: byId[1] };
  }

  const byLabel = text.match(/^@(\S+)\s+([\s\S]+)$/);
  if (byLabel) {
    const want = byLabel[1].toLowerCase();
    const names = (v) => [v.alias, v.label].filter(Boolean).map((s) => String(s).toLowerCase());
    const exact = Object.entries(map).filter(([, v]) => names(v).includes(want));
    const matches = exact.length ? exact : Object.entries(map).filter(([, v]) => names(v).some((s) => s.includes(want)));
    const key = matches.length === 1 ? matches[0][0] : null;
    const hit = pick(key);
    if (hit) return { ...hit, body: byLabel[2].trim() };
    return { missing: byLabel[1] };
  }

  const quoted = update.message?.reply_to_message?.text || update.message?.reply_to_message?.caption || "";
  const m = quoted.match(/\[s:([0-9a-f]{8})\]/);
  if (m) return pick(m[1]);

  const spokenHit = matchSpoken(text);
  if (spokenHit) return spokenHit;
  const chosen = update.destinationCaptured ? update.capturedSelection : panel.selectedTarget();
  if(update.destinationCaptured && chosen) {
    const current=pick(chosen.key);
    if(!current || current.surface!==chosen.surface || current.agent!==chosen.agent || chosen.sessionId && current.sessionId!==chosen.sessionId)return {missing:chosen.label,staleSelection:true};
    return current;
  }
  if(chosen)return chosen.staleSelection ? {missing:chosen.label,staleSelection:true} : chosen;
  // Sem id e sem reply: cai no ultimo terminal que notificou, a menos que
  // telegram.json traga "requireTarget": true.
  if (cfg.requireTarget) return null;
  return pick(surfaces().__last);
};


// Clique em botao de permissao: "k:<id>:<tecla>" vira tecla no pane.
const handleCallback = async (q) => {
  if (String(q.message?.chat?.id ?? q.from?.id) !== String(cfg.chatId)) { log(`callback ignorado de ${q.from?.id}`); return; }
  if(await panel.handleCallback(q))return;
  const data = String(q.data || "");
  const page = data.match(/^sp:([a-z0-9]+):(\d+)$/);
  if (page) {
    await api("answerCallbackQuery", { callback_query_id: q.id });
    await sendSessionPage(page[1], Number(page[2]), q.message?.message_id); return;
  }
  const session = data.match(/^sr:(claude|codex):([a-f0-9-]{36})$/i);
  if (session) {
    await api("answerCallbackQuery", { callback_query_id: q.id, text: "Carregando conversa..." });
    const choice = sessionChoices.get(`${session[1]}:${session[2]}`) || discoverSessions({ home: HOME, agent: session[1], query: session[2], limit: 10 }).find((s) => s.id === session[2]);
    if (!choice) throw new Error("Conversa nao encontrada. Abra /sessoes novamente.");
    launchInBackground(()=>resumeSession(choice)); return;
  }
  await refreshLive();
  const m = data.match(/^k:([0-9a-f]{4,8}):(1|2|esc)$/);
  const ack = (t) => api("answerCallbackQuery", { callback_query_id: q.id, text: t.slice(0, 200) });
  if (!m) { await ack("Botao nao reconhecido"); return; }

  const map = activeSurfaces();
  const key = Object.keys(map).find((k) => k !== "__last" && k.startsWith(m[1]));
  const hit = key && map[key];
  if (!hit) { await ack("Terminal nao existe mais"); return; }

  await wmux(["send-key", m[2], "--surface", hit.surface]);
  log(`botao ${m[2]} -> ${hit.label} [${key}]`);
  await ack(`Enviado: ${m[2]}`);
  // Tira os botoes para nao clicar duas vezes na mesma pergunta.
  await api("editMessageReplyMarkup", { chat_id: cfg.chatId, message_id: q.message?.message_id, reply_markup: { inline_keyboard: [] } });
  await reply(`${m[2] === "esc" ? "Recusado" : "Aprovado"} em ${hit.label} [s:${key}]`);
};

const handle = async (update) => {
  reloadCfg();
  if (update.callback_query) { await handleCallback(update.callback_query); return; }
  log(`recebido: ${JSON.stringify(update.message?.text || "(sem texto)").slice(0, 120)}`);
  const msg = update.message;
  if (!msg) return;
  if (String(msg.chat?.id) !== String(cfg.chatId)) { log(`ignorado chat ${msg.chat?.id}`); return; }
  if(await panel.handleMessage(msg))return;
  if (!/^\/(?:sessoes|sessions|resume|retomar)(?:\s|$)/.test(msg.text || "")) await refreshLive();

  // Foto ou arquivo: salva na pasta do terminal e entrega o caminho ao agente.
  const anexo = (msg.photo && msg.photo[msg.photo.length - 1]) || msg.document || msg.video || msg.animation;
  if (anexo) {
    const legenda = (msg.caption || "").trim();
    const alvo2 = resolve(update, legenda || "");
    if (!alvo2 || alvo2.missing) { await reply("Mande o arquivo respondendo a notificacao do terminal, ou com legenda s:<id> ..."); return; }
    if (!alvo2.cwd) { await reply(`Nao sei a pasta de ${alvo2.label} ainda. Ele precisa notificar uma vez primeiro.`); return; }
    let caminho;
    try { caminho = await baixarAnexo(anexo.file_id, msg.document?.file_name || msg.video?.file_name, alvo2.cwd, anexo.file_size); }
    catch (e) { await reply(`Nao consegui salvar o arquivo: ${e.message}`); return; }
    const ordem = (alvo2.body || legenda)
      ? `${alvo2.body || legenda}${String.fromCharCode(10)}${String.fromCharCode(10)}Arquivo: ${caminho}`
      : `Recebi um arquivo em: ${caminho}`;
    await notify(`Salvo em ${caminho}`);
    await deliver(alvo2, ordem);
    return;
  }

  const voice = msg.voice || msg.audio || msg.video_note;
  let text = (msg.text || "").trim();
  if (!text && voice) {
    let heard = null;
    try { heard = await transcribe(voice.file_id); }
    catch (e) { log(`transcricao: ${e?.message}`);await reply(e.message);return; }
    if (!heard) { await reply("Nao consegui transcrever esse audio (rede ou transcricao falhou). Mande de novo."); return; }
    text = heard;
    await notify(`Ouvi: ${heard}`);
  }
  if (!text) return;

  if (/^\/nome/.test(text)) {
    const mm = text.replace(/^\/nome/, "").trim().match(/^\[?s:?([0-9a-f]{4,8})\]?\s+(.+)$/i);
    if (!mm) { await reply("Use: /nome s:<id> <apelido>   ex: /nome s:eb2ac583 principal"); return; }
    const map = surfaces();
    const key = Object.keys(map).find((k) => k !== "__last" && k.startsWith(mm[1].toLowerCase()));
    if (!key) { await reply(`Nao achei [s:${mm[1]}]. /panes lista os ids.`); return; }
    map[key].alias = mm[2].trim();
    try { writeFileSync(SURFACES, JSON.stringify(map, null, 2)); } catch {}
    await reply(`Agora esse terminal atende por "${mm[2].trim()}". Em audio, comece a frase com esse nome.`);
    return;
  }

  if (/^\/pastas/.test(text)) {
    const q = text.replace(/^\/pastas/, "").trim().toLowerCase();
    const hits = projectDirs().filter((d) => !q || d.name.toLowerCase().includes(q)).slice(0, 25);
    await reply(hits.length
      ? ["Pastas (use o nome no /novo):", ...hits.map((d) => `  ${d.name}`)].join(String.fromCharCode(10))
      : `Nenhuma pasta combina com "${q}".`);
    return;
  }

  if (/^\/novo/.test(text)) { launchInBackground(()=>spawnAgent(text.replace(/^\/novo/, ""))); return; }
  if (/^\/codex/.test(text)) { launchInBackground(()=>spawnAgent(text.replace(/^\/codex/, ""), "codex")); return; }
  if (/^\/opencode/.test(text)) { launchInBackground(()=>spawnAgent(text.replace(/^\/opencode/, ""), "opencode")); return; }

  if (/^\/(?:retomar|resume)(?:\s|$)/.test(text)) {
    await resumeArgument(text.replace(/^\/(?:retomar|resume)/, "").trim(),true); return;
  }
  if (/^\/(?:sessoes|sessions)(?:\s|$)/.test(text)) {
    await showSessions(text.replace(/^\/(?:sessoes|sessions)/, "").trim()); return;
  }

  if (/^\/arquivo(?:\s|$)/.test(text)) {
    const argument = text.replace(/^\/arquivo\s*/, "");
    const target = resolve(update, argument);
    if (!target || target.missing || !(target.body ?? argument).trim()) throw new Error("Use /arquivo s:<id> caminho-do-arquivo (ou responda ao terminal com /arquivo caminho).");
    const file = (target.body ?? argument).trim().replace(/^["']|["']$/g, "");
    const path = /^[a-z]:[\\/]|^\\\\|^\//i.test(file) ? file : join(target.cwd, file);
    await sendFile(cfg, path, { surface: target.surface, caption: target.label });
    try {recordSentFile(path,{home:HOME,projectDir:target.cwd,surface:target.surface});} catch(error) {log(`catalogo: ${error.message}`);}
    return;
  }

  if (/^\/enviar(?:\s|$)/.test(text)) {
    const mm = text.match(/s:([a-f0-9]{4,8})/i);
    const hits = Object.entries(activeSurfaces()).filter(([key]) => mm && key.startsWith(mm[1].toLowerCase()));
    if (hits.length !== 1) throw new Error("Use /enviar s:<id> com um terminal ativo.");
    const [key, hit] = hits[0], state = await paneState(hit.surface);
    if (state === "blocked") throw new Error("Responda ao pedido de permissao antes de enviar o rascunho.");
    const keys = hit.agent === "claude" && state === "working" ? [["x", "--ctrl"], ["s", "--ctrl"]] : [["enter"]];
    for (const spec of keys) {
      const result = JSON.parse(await wmux(["send-key", ...spec, "--surface", hit.surface]));
      if (!result.ok) throw new Error("O wmux nao confirmou a tecla.");
    }
    await notify(`Tecla de envio entregue a ${hit.label} [s:${key}].`); return;
  }

  if (/^\/diff/.test(text)) {
    const arg = text.replace(/^\/diff/, "").trim();
    const mm = arg.match(/^\[?s:?([0-9a-f]{4,8})\]?\s*(.*)$/i);
    const map = surfaces();
    const key = mm ? Object.keys(map).find((k) => k !== "__last" && k.startsWith(mm[1].toLowerCase())) : map.__last;
    const hit = key && map[key];
    if (!hit) { await reply("Use: /diff s:<id> [arquivo]. /status lista os ids."); return; }
    if (!hit.cwd) { await reply(`Nao sei a pasta de ${hit.label} ainda. Ele precisa notificar uma vez primeiro.`); return; }

    const arquivo = (mm && mm[2] || "").trim();
    if (arquivo) {
      const d = await git(hit.cwd, ["diff", "--", arquivo]);
      await reply(d.trim() ? `${hit.label} · ${arquivo}

${d}` : `Sem mudancas em ${arquivo}.`);
      return;
    }
    const [stat, status] = [await git(hit.cwd, ["diff", "--stat"]), await git(hit.cwd, ["status", "--short"])];
    const corpo = [stat.trim() && `Modificado:
${stat.trim()}`, status.trim() && `Arvore:
${status.trim()}`].filter(Boolean).join(String.fromCharCode(10) + String.fromCharCode(10));
    await reply(corpo ? `${hit.label} [s:${key}]

${corpo}` : `Nada mudou em ${hit.label}.`);
    return;
  }

  if (/^\/tela/.test(text)) {
    const key0 = text.replace(/^\/tela/, "").trim().replace(/^\[?s:/, "").replace(/\]$/, "");
    const map = surfaces();
    const key = key0 ? Object.keys(map).find((k) => k !== "__last" && k.startsWith(key0.toLowerCase())) : map.__last;
    const hit = key && map[key];
    if (!hit) { await reply("Use: /tela s:<id>. /status lista os ids."); return; }
    let tela = "";
    try { tela = JSON.parse(await wmux(["read-screen", "--surface", hit.surface, "--lines", "25"])).text || ""; } catch {}
    if (!tela.trim()) { await reply(`Tela vazia em ${hit.label}. O Codex nao devolve tela para o wmux.`); return; }
    await reply(`${hit.label} [s:${key}]

${tela.trim()}`);
    return;
  }

  if (/^\/status/.test(text)) {
    const map = activeSurfaces();
    const known = Object.entries(map).filter(([k]) => k !== "__last");
    if (!known.length) { await reply("Nenhum terminal registrado. Mande /scan."); return; }

    let states = [];
    try { states = JSON.parse(await wmux(["agent-state"])).states || []; } catch {}
    let agents = [];
    try { agents = JSON.parse(await wmux(["agent", "list"])).agents || []; } catch {}

    const ha = (ms) => {
      const s2 = Math.round((Date.now() - ms) / 1000);
      return s2 < 90 ? `${s2}s` : s2 < 5400 ? `${Math.round(s2 / 60)}min` : `${Math.round(s2 / 3600)}h`;
    };
    const ICON = { working: "🔵", blocked: "🔴", done: "🟢", idle: "⚪" };

    const linhas = known.sort((a, b) => b[1].at - a[1].at).map(([k, v]) => {
      const st = states.find((x) => x.surfaceId === v.surface);
      const ag = agents.find((x) => x.surfaceId === v.surface);
      const morto = ag && ag.status !== "running";
      const estado = morto ? "encerrado" : st?.state || "sem sinal";
      const icone = morto ? "⚫" : ICON[estado] || "⚪";
      const nome = v.alias ? `${v.alias} (${v.label})` : v.label;
      const cabeca = `${icone} ${nome} · ${v.agent || "claude"} · ${estado} · ha ${ha(v.at)} [s:${k}]`;
      const razao = st?.blockedReason ? `
   aguardando: ${String(st.blockedReason).slice(0, 90)}` : "";
      const ultima = v.lastMsg ? `
   ${String(v.lastMsg).replace(/\s+/g, " ").slice(0, 90)}` : "";
      return cabeca + razao + ultima;
    });
    await reply(["Terminais:", ...linhas].join(String.fromCharCode(10)));
    return;
  }

  if (/^\/parar/.test(text)) {
    const key0 = text.replace(/^\/parar/, "").trim().replace(/^\[?s:/, "").replace(/\]$/, "");
    const map = surfaces();
    const key = Object.keys(map).find((k) => k !== "__last" && k.startsWith(key0.toLowerCase()));
    if (!key) { await reply(`Nao achei [s:${key0}]. /status lista os ids.`); return; }
    await wmux(["send-key", "esc", "--surface", map[key].surface]);
    await reply(`Esc enviado para ${map[key].label} [s:${key}]. O terminal continua vivo.`);
    return;
  }

  if (text === "/scan") {
    const entries = Object.entries(activeSurfaces());
    await reply(entries.length ? entries.map(([key, hit]) => `[s:${key}] ${hit.alias || hit.label} ? ${hit.agent}`).join("\n") : "Nenhum agente ativo encontrado.");
    return;
  }

  if (/^\/matar/.test(text)) {
    const key = text.replace(/^\/matar/, "").trim().replace(/^\[?s:/, "").replace(/\]$/, "");
    const map = surfaces();
    const hit = map[key];
    if (!hit?.agentId) { await reply(`Nao achei agente [s:${key}]. /panes lista os ids.`); return; }
    await wmux(["agent", "kill", hit.agentId]);
    await reply(`Terminal ${hit.label} [s:${key}] encerrado.`);
    return;
  }

  if (text === "/ajuda" || text === "/help" || text === "/start") { await reply(HELP); return; }

  if (text === "/panes" || text === "/terminais") {
    const map = activeSurfaces();
    const rows = Object.entries(map).filter(([k]) => k !== "__last")
      .sort((a, b) => b[1].at - a[1].at)
      .map(([k, v]) => `[s:${k}] ${v.alias || v.label} · ${v.agent} · ${liveSnapshot?.states.find((st) => st.surfaceId === v.surface)?.state || "ativo"}`);
    await reply(rows.length ? `Agentes ativos:\n${rows.join("\n")}` : "Nenhum agente ativo. Use /sessoes para retomar uma conversa.");
    return;
  }

  if (text.startsWith("/")) { await reply(HELP); return; }

  const hasReply = Boolean(update.message?.reply_to_message);
  log(`msg="${text.slice(0, 40)}" reply=${hasReply} requireTarget=${Boolean(cfg.requireTarget)}`);
  const target = resolve(update, text);
  if (target?.missing) { await reply(`Nao achei terminal "${target.missing}". Mande /panes para ver os ids.`); return; }
  if (!target) { await reply("Nao sei para qual terminal mandar. Responda a uma notificacao, use s:<id> ou @pasta, ou mande /panes."); return; }

  await deliver(target, target.body ?? text);
};


export { handle, refreshLive, activeSurfaces, resolve, deliver, typeInto, registerSurface, showSessions, resumeArgument, panel, tracker, monitorTasks, verifyDraftSubmission };

async function main() {
// Instancia unica: duas pontes fazendo getUpdates dao 409 no Telegram.
await new Promise((ok) => {
  const guard = createServer();
  guard.once("error", () => { console.error("bridge ja esta rodando"); process.exit(0); });
  guard.listen(49787, "127.0.0.1", ok);
});

try { mkdirSync(STATE, { recursive: true }); } catch {}

// O wmux conhece o sessionId de cada pane vivo. Guardar enquanto ele existe e
// o que torna possivel retomar depois que o terminal fechou.
const varrerSessoes = async () => {
  let states = [];
  try { states = JSON.parse(await wmux(["agent-state"])).states || []; } catch { return; }
  const map = surfaces();
  let mudou = false;
  for (const st of states) {
    if (!st.sessionId) continue;
    const key = Object.keys(map).find((k) => k !== "__last" && map[k].surface === st.surfaceId);
    if (key && map[key].sessionId !== st.sessionId) { map[key].sessionId = st.sessionId; mudou = true; }
  }
  if (mudou) { try { writeFileSync(SURFACES, JSON.stringify(map, null, 2)); } catch {} }
};

const HEARTBEAT = `${HOME}/.claude/telegram-bridge.heartbeat`;
const bater = () => { try { writeFileSync(HEARTBEAT, String(Date.now())); } catch {} };
bater();
setInterval(bater, 30000);
setInterval(()=>{monitorTasks().catch(error=>log(`acompanhamento: ${error.message}`));},15000);
setInterval(() => { varrerSessoes().catch(() => {}); }, 30000);
varrerSessoes().catch(() => {});

// Busy messages are delivered immediately; historical queue files are never discarded.

let offset = existsSync(OFFSET) ? Number(readFileSync(OFFSET, "utf8")) || 0 : 0;
log(`bridge iniciou, offset=${offset}`);

while (true) {
  try {
    const r = await api("getUpdates", { offset, timeout: 30, allowed_updates: ["message", "callback_query"] });
    if (!r.ok) { log(`getUpdates falhou: ${r.description}`); await new Promise((s) => setTimeout(s, 5000)); continue; }
    for (const u of r.result) {
      const processUpdate=async update=>{
        try { await handle(update); }
        catch (e) {
          log(`handle erro: ${e?.message} | ${String(e?.stack).split(String.fromCharCode(10))[1] || ""}`);
          try { await reply(`Falhei ao processar sua mensagem: ${e?.message}`); } catch {}
        }
      };
      if(!u.message?.text && (u.message?.voice || u.message?.audio || u.message?.video_note)) {
        // Transcription can take time. Keep buttons and other messages usable,
        // while binding its eventual delivery to the selection at receipt.
        processUpdate({...u,destinationCaptured:true,capturedSelection:panel.selectedTarget()}).catch(error=>log(`audio: ${error.message}`));
      } else await processUpdate(u);
      offset = u.update_id + 1;
      writeFileSync(OFFSET, String(offset));
    }
  } catch (e) {
    log(`loop erro: ${e?.message}`);
    await new Promise((s) => setTimeout(s, 5000));
  }
}

}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { log(`fatal: ${error.message}`); process.exitCode = 1; });
}
