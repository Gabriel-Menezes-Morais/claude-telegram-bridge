// Binary file transport shared by the Telegram daemon and agent-facing CLI.
import { openAsBlob, createReadStream } from "node:fs";
import { stat, mkdir, open, unlink } from "node:fs/promises";
import { basename, extname, join, isAbsolute, win32 } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const PUBLIC_API = "https://api.telegram.org";
const PUBLIC_UPLOAD = 50_000_000;
const PUBLIC_DOWNLOAD = 20_000_000;
const LOCAL_UPLOAD = 2_000_000_000;
const TYPES = { ".pdf": "application/pdf", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xls": "application/vnd.ms-excel", ".csv": "text/csv", ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".zip": "application/zip", ".md": "text/markdown", ".txt": "text/plain", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };

function apiBase(cfg) {
  const value = String(cfg.telegramApiBase || PUBLIC_API).replace(/\/+$/, "");
  const parsed = new URL(value);
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("telegramApiBase deve ser uma URL HTTP(S) sem credenciais, query ou fragmento.");
  return value;
}

function localApi(cfg) { return apiBase(cfg) !== PUBLIC_API; }

export function telegramUrl(cfg, method) {
  if (!cfg.botToken) throw new Error("Token do bot nao configurado.");
  if (!/^[a-z][a-z0-9]*$/i.test(method)) throw new Error("Metodo Telegram invalido.");
  return `${apiBase(cfg)}/bot${cfg.botToken}/${method}`;
}

export function safeFileError(cfg, error) {
  let message = String(error?.message || error || "Falha no transporte do arquivo.");
  for (const key of [cfg.botToken, cfg.openaiKey]) if (key) message = message.split(String(key)).join("[credencial omitida]");
  return new Error(message);
}

async function telegramResult(response) {
  let data;
  try { data = await response.json(); } catch { throw new Error(`Telegram retornou resposta invalida (HTTP ${response.status}).`); }
  if (!response.ok || !data.ok) throw new Error(`Telegram HTTP ${response.status}: ${data.description || "envio recusado"}`);
  return data.result;
}

function captionFor(caption, surface) {
  let footer = "";
  if (surface) {
    const match = String(surface).match(/^(?:surf-)?([0-9a-f]{8})(?:-|$)/i);
    if (!match) throw new Error("Id de terminal invalido para o arquivo.");
    footer = `\n\n[s:${match[1].toLowerCase()}]`;
  }
  const text = String(caption || "").slice(0, 1024 - footer.length).replace(/[\uD800-\uDBFF]$/, "");
  return text + footer;
}

export async function sendFile(cfg, filePath, { caption = "", surface = "", fetchImpl = fetch } = {}) {
  try {
    if (!cfg.chatId) throw new Error("Chat do Telegram nao configurado.");
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("O caminho precisa apontar para um arquivo.");
    const limit = localApi(cfg) ? LOCAL_UPLOAD : PUBLIC_UPLOAD;
    if (info.size > limit) throw new Error(`Arquivo excede o limite de envio de ${limit / 1_000_000} MB${localApi(cfg) ? "." : ". Para arquivos maiores, configure o servidor local da Bot API."}`);
    const extension = extname(filePath).toLowerCase();
    const method = extension === ".mp4" ? "sendVideo" : "sendDocument";
    const field = method === "sendVideo" ? "video" : "document";
    const form = new FormData();
    form.append("chat_id", String(cfg.chatId));
    form.append(field, await openAsBlob(filePath, { type: TYPES[extension] || "application/octet-stream" }), basename(filePath));
    const text = captionFor(caption, surface);
    if (text) form.append("caption", text);
    if (method === "sendVideo") form.append("supports_streaming", "true");
    // Uploads are deliberately not retried: a lost acknowledgement must not
    // create multiple messages or duplicate large transfers.
    return await telegramResult(await fetchImpl(telegramUrl(cfg, method), { method: "POST", body: form, signal: AbortSignal.timeout(600_000) }));
  } catch (error) { throw safeFileError(cfg, error); }
}

export function sanitizeFileName(value) {
  let name = win32.basename(basename(String(value || "arquivo.bin"))).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, "");
  if (!name || name === "." || name === "..") name = "arquivo.bin";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = `_${name}`;
  // Leave room for the collision suffix on Windows filesystems.
  if (name.length > 180) name = name.slice(0, 160) + extname(name).slice(-20);
  return name;
}

async function destination(directory, name) {
  await mkdir(directory, { recursive: true });
  const extension = extname(name), stem = name.slice(0, name.length - extension.length);
  for (let index = 0; index < 1000; index++) {
    const path = join(directory, index ? `${stem}-${index}${extension}` : name);
    try { return { path, handle: await open(path, "wx") }; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  throw new Error("Nao foi possivel escolher um nome livre para o arquivo.");
}

const TRANSIENT_READ = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
function transientRead(error) {
  for (let cause = error, depth = 0; cause && depth < 6; cause = cause.cause, depth++) {
    if (cause.retryRead || TRANSIENT_READ.has(cause.code)) return true;
  }
  return false;
}
function readRejection(response, data) {
  const status = response.status;
  const error = new Error(`Download do Telegram falhou (HTTP ${status}): ${data?.description || 'leitura recusada'}`);
  const code = Number(data?.error_code || status);
  error.retryRead = code === 429 || code >= 500 && code <= 599;
  const header = response.headers?.get('retry-after');
  const seconds = Number(data?.parameters?.retry_after ?? header);
  error.retryAfter = Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(header) - Date.now()) || 0;
  return error;
}

// getFile is a read operation despite its POST method. Retrying these reads is
// safe; uploads and outgoing messages deliberately keep their no-retry policy.
async function retryRead(operation, { totalMs, attemptMs = totalMs, cleanup = async () => {} }) {
  const deadline = Date.now() + totalMs;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = Object.assign(new Error('Prazo de leitura do arquivo no Telegram esgotado.'), { retryRead: true });
          reject(error); controller.abort(error);
        }, Math.max(1, Math.min(attemptMs, deadline - Date.now())));
      });
      return await Promise.race([operation(controller.signal), timeout]);
    } catch (error) {
      controller.abort();
      await cleanup();
      const delay = Math.max(250 * attempt, Number(error.retryAfter) || 0);
      if (!transientRead(error) || attempt === 3 || deadline - Date.now() <= delay) throw error;
      clearTimeout(timer);
      await new Promise(resolve => setTimeout(resolve, delay));
    } finally { clearTimeout(timer); }
  }
}

export async function downloadFile(cfg, fileId, { directory, fileName = "", fileSize, fetchImpl = fetch } = {}) {
  let output, input, response;
  const cleanup = async () => {
    if (input) input.destroy();
    else if (response?.body) { try { await response.body.cancel(); } catch {} }
    if (output) { try { await output.handle.close(); } catch {} try { await unlink(output.path); } catch {} }
    output = input = response = undefined;
  };
  try {
    if (!directory) throw new Error("Pasta de destino nao informada.");
    if (!fileId) throw new Error("Id de arquivo nao informado.");
    const limit = localApi(cfg) ? Infinity : PUBLIC_DOWNLOAD;
    const checkSize = (size) => { if (Number(size) > limit) throw new Error("Arquivo excede o limite de download de 20 MB da Bot API publica. Para arquivos maiores, configure o servidor local da Bot API."); };
    checkSize(fileSize);
    const info = await retryRead(async signal => {
      const metadata = await fetchImpl(telegramUrl(cfg, "getFile"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ file_id: fileId }), signal });
      let data;
      try { data = await metadata.json(); }
      catch (error) {
        if (!metadata.ok) throw readRejection(metadata);
        if (transientRead(error)) throw error;
        throw new Error(`Telegram retornou resposta invalida (HTTP ${metadata.status}).`);
      }
      if (!metadata.ok || !data?.ok) throw readRejection(metadata, data);
      return data.result;
    }, { totalMs: 30_000, attemptMs: 10_000 });
    if (!info?.file_path) throw new Error("Telegram nao retornou o caminho do arquivo.");
    checkSize(info.file_size);
    const localPath = localApi(cfg) && (isAbsolute(info.file_path) || win32.isAbsolute(info.file_path));
    if (localPath) {
      const local = await stat(info.file_path);
      if (!local.isFile()) throw new Error("O caminho retornado pelo servidor local nao e um arquivo acessivel.");
    } else {
      // file_path comes from Telegram, but must remain a relative API file path.
      if (info.file_path.split(/[\\/]/).includes("..") || /^[a-z]+:/i.test(info.file_path)) throw new Error("Telegram retornou um caminho de download invalido.");
    }
    return await retryRead(async signal => {
      if (localPath) input = createReadStream(info.file_path);
      else {
        const remotePath = info.file_path.split("/").map(encodeURIComponent).join("/");
        const downloaded = await fetchImpl(`${apiBase(cfg)}/file/bot${cfg.botToken}/${remotePath}`, { signal });
        if (signal.aborted) { try { await downloaded.body?.cancel(); } catch {} signal.throwIfAborted(); }
        response = downloaded;
        if (!response.ok) {
          let data; try { data = await response.json(); } catch {}
          throw readRejection(response, data);
        }
        checkSize(response.headers.get("content-length"));
        if (!response.body) throw new Error("Telegram retornou um arquivo sem corpo.");
        input = Readable.fromWeb(response.body);
      }
      signal.throwIfAborted();
      const target = await destination(directory, sanitizeFileName(fileName || info.file_path));
      if (signal.aborted) {
        try { await target.handle.close(); } catch {}
        try { await unlink(target.path); } catch {}
        signal.throwIfAborted();
      }
      output = target;
      let received = 0;
      const meter = new Transform({ transform(chunk, encoding, callback) {
        received += chunk.length;
        try { checkSize(received); callback(null, chunk); } catch (error) { callback(error); }
      }});
      await pipeline(input, meter, output.handle.createWriteStream(), { signal });
      return output.path;
    }, { totalMs: 600_000, cleanup });
  } catch (error) {
    await cleanup();
    throw safeFileError(cfg, error);
  }
}
