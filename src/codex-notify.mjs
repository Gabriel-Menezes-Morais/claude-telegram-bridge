// Codex CLI -> Telegram. Use o hook Stop com --stdin em ~/.codex/hooks.json.
// JSON por stdin evita o limite de argumentos do Windows (erro 206).
// Mantem compatibilidade com notify/agent-turn-complete de sessoes antigas.
//
// Esta hook NAO chama process.exit: encerrar a forca enquanto o undici desmonta
// o socket derruba o processo com assercao do libuv (UV_HANDLE_CLOSING).
import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { connect } from "node:net";
import { recordActivity, withActivityNotice, finalAnswerHash, finalAnswerParts } from "./tracking.mjs";
import { createNotificationTransport } from "./notifier-transport.mjs";

const HOME = homedir().split(String.fromCharCode(92)).join("/");
const CONFIG = process.env.CLAUDE_TG_CONFIG || `${HOME}/.claude/telegram.json`;
const SURFACES = `${HOME}/.claude/telegram-surfaces.json`;
const LOG = `${HOME}/.claude/telegram-hook.log`;
const NL = String.fromCharCode(10);
const log = (m) => { try { appendFileSync(LOG, `${new Date().toISOString()} [codex] ${m}${NL}`); } catch {} };

// Nome da pasta, com barra normal ou invertida.
const nomeDaPasta = (p) => String(p).split(String.fromCharCode(92)).join("/").split("/").filter(Boolean).pop();

const surfaceMark = (label, cwd, lastMsg, sessionId) => {
  const full = process.env.WMUX_SURFACE_ID || "";
  if (!full) return "";
  const short = full.replace(/^surf-/, "").slice(0, 8);
  try {
    const map = existsSync(SURFACES) ? JSON.parse(readFileSync(SURFACES, "utf8")) : {};
    map[short] = {
      ...(map[short] || {}),
      surface: full,
      label,
      agent: "codex",
      ...(sessionId ? { sessionId } : {}),
      cwd: cwd || undefined,
      at: Date.now(),
      lastMsg: String(lastMsg || "").slice(0, 160),
    };
    map.__last = short;
    writeFileSync(SURFACES, JSON.stringify(map, null, 2));
  } catch {}
  return `${NL}${NL}Responda esta mensagem para falar com este terminal [s:${short}]`;
};

// A ponte viva mantem a trava na 49787. Sem ela a notificacao chega, mas a
// resposta do celular nao volta.
const pontePerto = () => new Promise((res) => {
  let pronto = false;
  const s = connect({ port: 49787, host: "127.0.0.1" });
  s.unref();
  const fim = (v) => { if (pronto) return; pronto = true; try { s.destroy(); } catch {} res(v); };
  s.setTimeout(800);
  s.once("connect", () => fim(true));
  s.once("timeout", () => fim(false));
  s.once("error", () => fim(false));
});

const avisoPonte = async () => {
  if (await pontePerto()) return "";
  let desde = "";
  try {
    const hb = `${HOME}/.claude/telegram-bridge.heartbeat`;
    if (existsSync(hb)) {
      const min = Math.round((Date.now() - Number(readFileSync(hb, "utf8"))) / 60000);
      desde = min > 0 ? ` (ha ${min}min)` : "";
    }
  } catch {}
  return `${NL}${NL}[!] Ponte offline${desde}: sua resposta NAO vai chegar. Rode: node "${HOME}/.claude/hooks/telegram-bridge.mjs"`;
};

const main = async () => {
  let input = process.argv[2] || "{}";
  if (input === "--stdin") {
    process.stdin.setEncoding("utf8");
    input = "";
    for await (const chunk of process.stdin) input += chunk;
  }
  const payload = JSON.parse(input || "{}");
  const type = payload.hook_event_name || payload.type || "?";
  const sessionId = payload.session_id || payload["thread-id"];
  log(`evento=${type} session=${sessionId || "?"} surface=${process.env.WMUX_SURFACE_ID || "?"}`);
  if (type !== "Stop" && type !== "agent-turn-complete") return;

  if (!existsSync(CONFIG)) { log("sem config"); return; }
  const cfg = JSON.parse(readFileSync(CONFIG, "utf8"));
  if (!cfg.botToken || !cfg.chatId) { log("config incompleto"); return; }
  const transport = createNotificationTransport({ cfg, log });

  const cwd = payload.cwd || process.cwd();
  const label = nomeDaPasta(cwd) || "codex";
  const body = (payload.last_assistant_message || payload["last-assistant-message"] || "(turno terminou sem texto)").trim();
  const asked = (payload["input-messages"] || []).join(" ").slice(0, 80);

  const cabeca = `🤖 codex · ${label.slice(0, 160)}${asked ? `${NL}↳ ${asked}` : ""}`;
  surfaceMark(label, cwd, body, sessionId);
  const short = (process.env.WMUX_SURFACE_ID || "").replace(/^surf-/, "").slice(0, 8);
  const partes = finalAnswerParts(body, short);
  const offline = await avisoPonte();
  const activity = { surface: process.env.WMUX_SURFACE_ID, sessionId, kind: "completed", answerHash: finalAnswerHash(body), answerNext: 0, answerParts: partes.length };
  await withActivityNotice(activity, async () => {
    for (let i = 0; i < partes.length; i++) {
      try {
        const text = `${i === 0 ? `${cabeca}${NL}${NL}` : ""}${partes[i]}${i === partes.length - 1 ? offline : ""}`;
        const result = await transport.sendMessage(text);
        activity.answerNext = i + 1;
        recordActivity({ ...activity, kind: "completed_pending" });
        log(`telegram http ${result.status} message_id=${result.messageId} (parte ${i + 1}/${partes.length})`);
      } catch (error) { activity.answerUncertain = error.deliveryUnknown === true; throw error; }
    }
  });
};

try {
  await main();
} catch (e) {
  log(`erro: ${e?.message}`);
}
