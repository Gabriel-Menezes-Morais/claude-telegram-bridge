// One deadline covers every part of a hook announcement. Claude supervises its
// Stop hook for 20 seconds, so leave time for reading input and recording state.
import { telegramUrl, safeFileError } from './files.mjs';

const BEFORE_REQUEST = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
const failure = (message, deliveryUnknown) => Object.assign(new Error(message), { deliveryUnknown });

export function createNotificationTransport({ cfg, fetchImpl = fetch, now = Date.now,
  totalMs = 16_000, requestMs = 4_000, maxAttempts = 3,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), log = () => {} }) {
  const deadline = now() + totalMs;
  const url = telegramUrl(cfg, 'sendMessage');

  async function sendMessage(text, keyboard) {
    const body = JSON.stringify({ chat_id: cfg.chatId, text, disable_web_page_preview: true,
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}) });
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const remaining = deadline - now();
      if (remaining <= 0) throw failure('Telegram: prazo total de envio esgotado.', false);
      const controller = new AbortController();
      let timer, receivedHeaders = false, rejectedHttp = false;
      try {
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(failure('Telegram: envio nao confirmado dentro do prazo.', !rejectedHttp));
            controller.abort();
          }, Math.min(requestMs, remaining));
        });
        // Reading JSON is part of the request budget. Receiving headers alone
        // does not prove that Telegram accepted the message.
        return await Promise.race([timeout, (async () => {
          const response = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: controller.signal });
          receivedHeaders = true;
          rejectedHttp = !response.ok;
          const data = await response.json();
          if (!response.ok || !data?.ok) {
            throw failure(safeFileError(cfg, new Error(`Telegram http ${response.status}: ${data?.description || 'envio recusado'}`)).message, false);
          }
          if (!Number.isInteger(data.result?.message_id)) throw failure('Telegram: envio nao confirmado; identificador da mensagem ausente.', true);
          return { status: response.status, messageId: data.result?.message_id };
        })()]);
      } catch (error) {
        if (typeof error.deliveryUnknown === 'boolean') throw error;
        const code = error?.cause?.code || error?.code;
        const beforeRequest = !receivedHeaders && BEFORE_REQUEST.has(code);
        // A reset, timeout or lost response body can follow an accepted POST.
        // Do not repeat that POST; the daemon observes failed hook delivery.
        if (!beforeRequest) throw failure('Telegram: envio nao confirmado; resposta de rede incompleta.', !rejectedHttp);
        log(`rede falhou (${attempt}/${maxAttempts}): ${code}`);
        if (attempt === maxAttempts) throw failure('Telegram: conexao indisponivel antes do envio.', false);
        const delay = 250 * attempt;
        if (deadline - now() <= delay) throw failure('Telegram: prazo total de envio esgotado.', false);
        clearTimeout(timer);
        await sleep(delay);
      } finally {
        clearTimeout(timer);
      }
    }
  }
  return { sendMessage };
}
