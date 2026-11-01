// Send an artifact from an agent terminal without putting credentials on argv.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sendFile } from "./files.mjs";
import { recordSentFile } from "./catalog.mjs";

const HELP = `Enviar arquivo ao Telegram configurado neste computador.\n\nUso: node telegram-send.mjs <arquivo> [--caption "texto"] [--surface <id>]\n\nPDF, Excel e outros arquivos sao enviados como documento; MP4 como video.\nO destino e o chat de ~/.claude/telegram.json. WMUX_SURFACE_ID identifica o terminal.\nCLAUDE_TG_CONFIG pode indicar outro arquivo de configuracao.\n`;

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes("--help") || argv.includes("-h")) { process.stdout.write(HELP); return; }
  if (!argv.length) throw new Error("Informe o arquivo. Use --help para ver os exemplos.");
  const file = argv[0];
  if (file.startsWith("--")) throw new Error("Informe o arquivo antes das opcoes.");
  let caption = "", surface = process.env.WMUX_SURFACE_ID || "";
  for (let index = 1; index < argv.length; index += 2) {
    if (!["--caption", "--surface"].includes(argv[index]) || argv[index + 1] === undefined) throw new Error("Opcoes invalidas. Use --caption texto e --surface id.");
    if (argv[index] === "--caption") caption = argv[index + 1];
    else surface = argv[index + 1];
  }
  let cfg;
  try { cfg = JSON.parse(readFileSync(process.env.CLAUDE_TG_CONFIG || `${homedir()}/.claude/telegram.json`, "utf8")); }
  catch { throw new Error("Nao foi possivel ler a configuracao do Telegram."); }
  const result = await sendFile(cfg, resolve(file), { caption, surface });
  process.stdout.write(`Enviado: ${basename(file)} (message_id=${result.message_id}).\n`);
  try { recordSentFile(resolve(file), { home: homedir(), surface }); }
  catch { process.stderr.write("Aviso: arquivo enviado, mas o catalogo local nao foi atualizado.\n"); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { process.stderr.write(`Falha no envio: ${error.message}\n`); process.exitCode = 1; });
}
