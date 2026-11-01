import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, readdir, rm, truncate } from "node:fs/promises";
import { join, basename, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sendFile, downloadFile, telegramUrl, sanitizeFileName } from "../src/files.mjs";

const cfg = { botToken: "fake-secret", chatId: "123" };
async function temporary(fn) {
  const root = await mkdtemp(join(tmpdir(), "telegram-files-test-"));
  try { return await fn(root); }
  finally {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith("telegram-files-test-"));
    await rm(root, { recursive: true, force: true });
  }
}
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

test("binary PDF, Excel and MP4 uploads preserve bytes and route captions", async () => {
  await temporary(async (root) => {
    for (const [name, mime, method, field] of [["ação.pdf", "application/pdf", "sendDocument", "document"], ["dados.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "sendDocument", "document"], ["demo.mp4", "video/mp4", "sendVideo", "video"]]) {
      const bytes = Buffer.from([0, 255, 1, 13, 10, 128]);
      const file = join(root, name); await writeFile(file, bytes);
      const result = await sendFile(cfg, file, { caption: "Resultado", surface: "surf-abcdef12-test", fetchImpl: async (url, opts) => {
        assert.equal(url, `https://api.telegram.org/botfake-secret/${method}`);
        assert.equal(opts.method, "POST");
        assert.equal(opts.body.get("chat_id"), "123");
        assert.match(opts.body.get("caption"), /Resultado[\s\S]*\[s:abcdef12\]$/);
        const part = opts.body.get(field);
        assert.equal(part.name, name); assert.equal(part.type, mime);
        assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes);
        return json({ ok: true, result: { message_id: 42 } });
      }});
      assert.equal(result.message_id, 42);
    }
  });
});

test("API rejection and transport failures are errors without credentials or retries", async () => {
  await temporary(async (root) => {
    const file = join(root, "x.pdf"); await writeFile(file, "x");
    let calls = 0;
    await assert.rejects(sendFile(cfg, file, { fetchImpl: async () => { calls++; return json({ ok: false, description: "rejected fake-secret" }, 403); } }), (error) => /rejected/.test(error.message) && !error.message.includes(cfg.botToken));
    assert.equal(calls, 1);
    await assert.rejects(sendFile(cfg, file, { fetchImpl: async (url) => { throw Error(`connection to ${url} failed`); } }), (error) => !error.message.includes(cfg.botToken));
  });
});

test("empty/non-files fail without upload; unknown file extensions remain documents", async () => {
  await temporary(async (root) => {
    let calls = 0; const fetchImpl = async () => { calls++; return json({ ok: true, result: {} }); };
    await assert.rejects(sendFile(cfg, root, { fetchImpl }));
    await assert.rejects(sendFile(cfg, join(root, "missing.pdf"), { fetchImpl }));
    assert.equal(calls, 0);
    const file = join(root, "archive.custom");await writeFile(file, "payload");
    await sendFile(cfg, file, { fetchImpl: async (url, { body }) => { assert.match(url, /sendDocument$/);assert.equal(body.get("document").type, "application/octet-stream");return json({ ok: true, result: {} }); } });
  });
});

test("caption truncation preserves the destination marker", async () => {
  await temporary(async (root) => {
    const file = join(root, "file.pdf"); await writeFile(file, "x");
    await sendFile(cfg, file, { surface: "abcdef12", caption: "á".repeat(2000), fetchImpl: async (_, { body }) => { assert.ok(body.get("caption").length <= 1024);assert.match(body.get("caption"), /\[s:abcdef12\]$/);return json({ ok: true, result: {} }); } });
  });
});

test("public upload limit rejects before network; local API permits larger files", async () => {
  await temporary(async (root) => {
    const file = join(root, "large.pdf"); await writeFile(file, "x"); await truncate(file, 50_000_001);
    let calls = 0;
    const fetchImpl = async (_, { body }) => { calls++; assert.equal(body.get("document").size, 50_000_001); return json({ ok: true, result: {} }); };
    await assert.rejects(sendFile(cfg, file, { fetchImpl }), /50 MB/);
    assert.equal(calls, 0);
    await sendFile({ ...cfg, telegramApiBase: "http://127.0.0.1:8081" }, file, { fetchImpl });
    assert.equal(calls, 1);
  });
});

test("download preserves bytes, sanitizes Windows paths and does not overwrite", async () => {
  await temporary(async (root) => {
    const bytes = Buffer.from([0, 255, 13, 128]);
    const fetchImpl = async (url) => url.includes("getFile") ? json({ ok: true, result: { file_path: "documents/doc.bin", file_size: bytes.length } }) : new Response(bytes);
    const first = await downloadFile(cfg, "file-id", { directory: root, fileName: "..\\..\\report.xlsx", fetchImpl });
    const second = await downloadFile(cfg, "file-id", { directory: root, fileName: "report.xlsx", fetchImpl });
    assert.equal(dirname(first), root); assert.equal(basename(first), "report.xlsx"); assert.notEqual(first, second);
    assert.deepEqual(await readFile(first), bytes); assert.deepEqual(await readFile(second), bytes);
    assert.equal(sanitizeFileName("CON.xlsx"), "_CON.xlsx");
    assert.ok(!sanitizeFileName("file.xlsx:evil").includes(":"));
    assert.equal(sanitizeFileName("..."), "arquivo.bin");
  });
});

test("download failures and advertised oversize leave no partial file", async () => {
  await temporary(async (root) => {
    let calls = 0;
    await assert.rejects(downloadFile(cfg, "id", { directory: root, fileSize: 21_000_000, fetchImpl: async () => { calls++; } }), /20 MB/);
    assert.equal(calls, 0);
    await assert.rejects(downloadFile(cfg, "id", { directory: root, fetchImpl: async () => json({ ok: false, description: "fake-secret denied" }, 400) }), (error) => !error.message.includes(cfg.botToken));
    await assert.rejects(downloadFile(cfg, "id", { directory: root, fetchImpl: async (url) => url.includes("getFile") ? json({ ok: true, result: { file_path: "doc.pdf" } }) : new Response("bad", { status: 500 }) }));
    assert.deepEqual(await readdir(root), []);
  });
});

test("actual streamed download limit is enforced even without advertised size", async () => {
  await temporary(async (root) => {
    const fetchImpl = async (url) => url.includes("getFile") ? json({ ok: true, result: { file_path: "doc.pdf" } }) : new Response(Buffer.alloc(20_000_001));
    await assert.rejects(downloadFile(cfg, "id", { directory: root, fetchImpl }), /20 MB/);
    assert.deepEqual(await readdir(root), []);
  });
});

test("local API endpoint supports local file_path without a network download", async () => {
  await temporary(async (root) => {
    const original = join(root, "server-data.pdf");await writeFile(original, "local bytes");
    const local = { ...cfg, telegramApiBase: "http://127.0.0.1:8081/" };
    assert.equal(telegramUrl(local, "getFile"), "http://127.0.0.1:8081/botfake-secret/getFile");
    let calls = 0;
    const file = await downloadFile(local, "id", { directory: join(root, "output"), fileName: "result.pdf", fetchImpl: async () => { calls++; return json({ ok: true, result: { file_path: original } }); } });
    assert.equal(await readFile(file, "utf8"), "local bytes"); assert.equal(calls, 1);
  });
});

test("CLI help requires no configuration or credentials", () => {
  const script = fileURLToPath(new URL("../src/telegram-send.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, "--help"], { encoding: "utf8", windowsHide: true, env: { ...process.env, CLAUDE_TG_CONFIG: "Z:/does-not-exist.json" } });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /--caption/);assert.match(result.stdout, /--surface/);
});

const reset = () => Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });

test('read-only getFile retries reset before headers and while consuming JSON', async () => {
  await temporary(async root => {
    let metadataCalls = 0;
    const bytes = Buffer.from([80, 75, 3, 4, 255, 0]);
    const path = await downloadFile(cfg, 'xlsx-id', { directory: root, fileName: 'planilha.xlsx', fetchImpl: async url => {
      if (!url.includes('getFile')) return new Response(bytes);
      metadataCalls++;
      if (metadataCalls === 1) throw Object.assign(new TypeError('fetch failed'), { cause: reset() });
      if (metadataCalls === 2) return { ok: true, status: 200, json: async () => { throw reset(); } };
      return json({ ok: true, result: { file_path: 'documents/sheet.xlsx' } });
    } });
    assert.equal(metadataCalls, 3);
    assert.deepEqual(await readFile(path), bytes);
  });
});

test('binary GET retries header and streamed resets, removing partial bytes before retry', async () => {
  await temporary(async root => {
    let downloads = 0, metadataCalls = 0;
    const bytes = Buffer.from([0, 255, 80, 75, 128, 10]);
    const path = await downloadFile(cfg, 'xlsx-id', { directory: root, fileName: 'dados.xlsx', fetchImpl: async url => {
      if (url.includes('getFile')) { metadataCalls++; return json({ ok: true, result: { file_path: 'documents/sheet.xlsx' } }); }
      downloads++;
      if (downloads === 1) throw Object.assign(new TypeError('fetch failed'), { cause: reset() });
      if (downloads === 2) {
        let chunks = 0;
        return new Response(new ReadableStream({ pull(controller) {
          if (!chunks++) controller.enqueue(Uint8Array.from([1, 2, 3]));
          else controller.error(reset());
        } }));
      }
      return new Response(bytes);
    } });
    assert.equal(metadataCalls, 1); assert.equal(downloads, 3);
    assert.deepEqual(await readFile(path), bytes);
    assert.deepEqual(await readdir(root), ['dados.xlsx']);
  });
});

test('transient HTTP errors retry and Telegram retry_after delays are respected', async () => {
  await temporary(async root => {
    let metadataCalls = 0, downloads = 0, throttledAt = 0, resumedAt = 0;
    const path = await downloadFile(cfg, 'id', { directory: root, fetchImpl: async url => {
      if (url.includes('getFile')) {
        metadataCalls++;
        if (metadataCalls === 1) { throttledAt = Date.now(); return json({ ok: false, error_code: 429, parameters: { retry_after: 1 } }, 429); }
        resumedAt = Date.now(); return json({ ok: true, result: { file_path: 'doc.pdf' } });
      }
      if (++downloads === 1) return new Response('temporary failure', { status: 503 });
      return new Response('complete bytes');
    } });
    assert.equal(metadataCalls, 2); assert.equal(downloads, 2);
    assert.ok(resumedAt - throttledAt >= 950);
    assert.equal(await readFile(path, 'utf8'), 'complete bytes');
  });
});

test('denials, malformed metadata and invalid file paths are not blindly retried', async () => {
  await temporary(async root => {
    for (const response of [json({ ok: false, description: 'Forbidden' }, 403), new Response('invalid json'), json({ ok: true, result: { file_path: '../secret.xlsx' } }), json({ ok: true, result: {} })]) {
      let calls = 0;
      await assert.rejects(downloadFile(cfg, 'id', { directory: root, fetchImpl: async () => { calls++; return response; } }));
      assert.equal(calls, 1);
    }
    let downloads = 0;
    await assert.rejects(downloadFile(cfg, 'id', { directory: root, fetchImpl: async url => {
      if (url.includes('getFile')) return json({ ok: true, result: { file_path: 'doc.pdf' } });
      downloads++; return new Response('denied', { status: 403 });
    } }));
    assert.equal(downloads, 1); assert.deepEqual(await readdir(root), []);
  });
});

test('repeated binary reset has a bounded attempt count and leaves no partial file', async () => {
  await temporary(async root => {
    let calls = 0;
    await assert.rejects(downloadFile(cfg, 'id', { directory: root, fetchImpl: async url => {
      if (url.includes('getFile')) return json({ ok: true, result: { file_path: 'doc.pdf' } });
      calls++; throw reset();
    } }));
    assert.equal(calls, 3); assert.deepEqual(await readdir(root), []);
  });
});

test('metadata JSON consumption is inside the bounded read deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let calls = 0;
  const result = downloadFile(cfg, 'id', { directory: tmpdir(), fetchImpl: async () => {
    calls++; return { ok: true, status: 200, json: () => new Promise(() => {}) };
  } }).then(value => ({ value }), error => ({ error }));
  for (let attempt = 1; attempt <= 3; attempt++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(10_000);
    await new Promise(setImmediate);
    t.mock.timers.tick(250 * attempt);
  }
  const finished = await result;
  assert.match(finished.error.message, /Prazo de leitura/);
  assert.equal(calls, 3);
});
