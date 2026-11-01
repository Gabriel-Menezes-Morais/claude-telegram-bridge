import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve, basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const script = fileURLToPath(new URL("../src/codex-notify.mjs", import.meta.url));
function run(payload, { legacy = false, reject = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "codex-telegram-test-"));
  try {
    const state = join(dir, ".claude");
    mkdirSync(state);
    writeFileSync(join(state, "telegram.json"), JSON.stringify({ botToken: "test", chatId: 123 }));
    // Override home and fetch before importing the real entrypoint: no production
    // files, Telegram requests, or user credentials are used by these tests.
    const preload = join(dir, "mock.mjs");
    writeFileSync(preload, `
      import os from 'node:os';
      import { syncBuiltinESMExports } from 'node:module';
      import { appendFileSync } from 'node:fs';
      os.homedir = () => process.env.TEST_HOME;
      syncBuiltinESMExports();
      globalThis.fetch = async (url, options) => {
        if (url !== 'https://api.telegram.org/bottest/sendMessage') throw Error('unexpected destination');
        appendFileSync(process.env.TEST_HOME + '/sent.jsonl', options.body + '\\n');
        return { ok: ${!reject}, status: ${reject ? 403 : 200},
          json: async () => (${reject ? "{ok:false,description:'test rejection'}" : "{ok:true,result:{message_id:42}}"}) };
      };
    `);
    const encoded = JSON.stringify(payload);
    const child = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, script, legacy ? encoded : "--stdin"], {
      input: legacy ? undefined : encoded,
      encoding: "utf8", timeout: 15000, windowsHide: true,
      env: { ...process.env, TEST_HOME: dir, CLAUDE_TG_CONFIG: join(state, "telegram.json"), WMUX_SURFACE_ID: "surf-12345678-test" },
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, "", "hook must not inject text into Codex");
    const read = (path, fallback) => existsSync(path) ? readFileSync(path, "utf8") : fallback;
    return {
      sent: read(join(dir, "sent.jsonl"), "").trim().split("\n").filter(Boolean).map(JSON.parse),
      map: JSON.parse(read(join(state, "telegram-surfaces.json"), "{}")),
      log: read(join(state, "telegram-hook.log"), ""),
    };
  } finally {
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    assert.ok(basename(dir).startsWith("codex-telegram-test-"));
    rmSync(dir, { recursive: true, force: true });
  }
}

test("native Stop accepts oversized stdin and preserves Unicode, cwd and reply routing", () => {
  const result = run({ hook_event_name: "Stop", session_id: "native-session", cwd: "C:\\Projetos\\Ação", last_assistant_message: "Olá, integração corrigida!", extra: "x".repeat(100000) });
  assert.equal(result.sent.length, 1);
  assert.match(result.sent[0].text, /Olá, integração corrigida!/);
  assert.match(result.sent[0].text, /codex · Ação/);
  assert.match(result.sent[0].text, /\[s:12345678\]/);
  assert.equal(result.map["12345678"].sessionId, "native-session");
  assert.equal(result.map["12345678"].cwd, "C:\\Projetos\\Ação");
  assert.match(result.log, /message_id=42/);
});

test("legacy sessions still notify using argv", () => {
  const result = run({ type: "agent-turn-complete", "thread-id": "legacy-session", "last-assistant-message": "Legacy OK", "input-messages": ["Pergunta"], cwd: "C:/Legacy" }, { legacy: true });
  assert.equal(result.sent.length, 1);
  assert.match(result.sent[0].text, /Legacy OK/);
  assert.match(result.sent[0].text, /Pergunta/);
  assert.equal(result.map["12345678"].sessionId, "legacy-session");
});

test("large responses are split without losing content", () => {
  const body = "texto ".repeat(2000);
  const result = run({ hook_event_name: "Stop", last_assistant_message: body });
  assert.ok(result.sent.length > 1);
  assert.ok(result.sent.every(message => message.text.length <= 4096));
  assert.ok(result.sent.map(message => message.text.replace(/^\(\d+\/\d+\)\n/, "")).join("").includes(body.trim()));
  assert.match(result.sent.at(-1).text, /\[s:12345678\]/);
});

test("unrelated lifecycle events do not notify", () => {
  assert.equal(run({ hook_event_name: "UserPromptSubmit" }).sent.length, 0);
});

test("Telegram rejection is logged as failure rather than successful delivery", () => {
  const result = run({ hook_event_name: "Stop", last_assistant_message: "test" }, { reject: true });
  assert.match(result.log, /erro: Telegram http 403: test rejection/);
  assert.doesNotMatch(result.log, /message_id=/);
});
