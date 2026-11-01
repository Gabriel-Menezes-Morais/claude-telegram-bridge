# claude-telegram-bridge

## Atualização de 01/11/2026

Painel com botões, seleção persistente de agente, arquivos nos dois sentidos, acompanhamento de tarefas e retomada de conversas: veja [o guia atualizado](docs/telegram-usage.md).

Abra `/menu` para usar **Agentes**, **Conversas**, **Arquivos**, **Andamento**, **Interromper** e **Trocar agente**. Depois de escolher um agente, envie texto, áudio e anexos sem digitar IDs. Os cartões distinguem recebimento pelo bot, envio ao terminal e processamento observado pelo agente.

O andamento e os arquivos salvos continuam acessíveis quando o terminal fecha ou o wmux demora a responder. Em **Andamento → Última resposta**, você pode pedir novamente a resposta final da conversa. Se a notificação falhar, o monitor também recupera respostas de turnos concluídos no histórico local; partes já confirmadas não são enviadas novamente. Confirmações incertas de rede são sinalizadas para consulta manual.

No Codex, a ponte verifica se o mesmo rascunho permaneceu na caixa após Enter antes de reaplicar apenas a tecla. Abrir e retomar conversas aguarda a interface ficar pronta, sem bloquear o recebimento de outras mensagens pelo bot.

A transcrição pode usar Whisper local com `localTranscription: {"python": "caminho/do/python.exe", "model": "pasta/do/modelo"}`. A instalação está no [README principal](README.md#startup-and-recovery). O áudio é transcrito sem bloquear os outros comandos; a seleção de destino é preservada durante a transcrição. Telas reconhecidas de limite da conta do Claude aparecem como bloqueio com o motivo informado pelo terminal.

Controle seus terminais do **Claude Code**, **Codex** e **OpenCode** pelo Telegram — veja o que cada agente está
fazendo, responda, e abra agentes novos, sem ficar na frente do notebook.

O Remote Control nativo do Claude Code amarra o push à conta logada no app do celular.
Quem usa várias contas acaba trocando de conta o dia inteiro. Esta ponte é agnóstica de
conta: todo terminal da máquina, de qualquer conta, reporta para um único chat do Telegram,
e cada resposta volta para um terminal específico.

```
  terminal ──hook Stop/Notification──▶ Telegram  ("✅ myapp · 84s  <o que o agente disse>")
  terminal ◀──wmux send + Enter────── Telegram  ("myapp, roda os testes"  — texto ou áudio)
```

## O que faz

- **Ida:** quando um turno termina (acima de `minTurnSeconds`) ou o agente para pedindo
  permissão, a última mensagem dele chega no seu Telegram.
- **Volta:** você responde do celular e o texto é digitado naquele terminal e enviado.
- **Endereçamento:** toda mensagem carrega `[s:<id>]`. Responda a ela, ou comece com
  `s:<id>`, `@pasta`, ou simplesmente o nome do terminal quando falar.
- **Botões de permissão:** a parada por permissão chega com Sim / Sim sempre / Não como
  botões. Um toque manda a tecla para aquele pane e os botões somem, então a mesma pergunta
  não é respondida duas vezes.
- **Áudio:** mande um áudio. Ele é transcrito (Whisper), devolvido como `Ouvi: ...` para
  você conferir, e roteado como qualquer mensagem.
- **Nome falado tolerante a erro:** a transcrição troca "claude" por "Cláudio". O
  roteamento usa distância de edição e acha o terminal mesmo assim.
- **Avisa quando está morta:** o daemon segura uma trava na porta 49787 e toca um arquivo de
  batimento. Toda notificação sonda essa porta, e mensagem enviada com o daemon caído chega
  com um aviso — senão a ida continua funcionando e suas respostas somem sem sinal nenhum.
- **Mensagem durante o trabalho:** texto e áudio seguem imediatamente para o terminal, com o envio nativo do agente. Não há espera pelo fim do turno na ponte.
- **Anexos nos dois sentidos:** mande foto ou arquivo e ele cai na pasta daquele terminal,
  com a legenda virando a ordem e o caminho junto. Resposta acima de 3800 caracteres volta
  como arquivo `.md` em vez de ser cortada.
- **Abrir agentes:** `/novo myapp | roda os testes` abre um pane Claude naquela pasta,
  responde o "trust this folder", espera a TUI subir e manda a tarefa.

## Comandos do bot

| Comando | Faz |
| --- | --- |
| `/status` | painel: quem roda, quem espera você, última linha de cada um |
| `/parar s:<id>` | manda Esc — interrompe sem matar o terminal |
| `/diff s:<id> [arquivo]` | o que o agente mudou de verdade, não o que ele diz que mudou |
| `/tela s:<id>` | últimas 25 linhas do pane |
| `/retomar s:<id>` | reabre um terminal fechado na mesma conversa |
| `/panes` | lista os terminais vivos com os ids |
| `/pastas [filtro]` | lista as pastas de projeto disponíveis |
| `/novo <pasta> \| <tarefa>` | terminal Claude novo naquela pasta, já trabalhando |
| `/nome s:<id> <apelido>` | dá ao terminal um nome fácil de falar |
| `/codex <pasta> \| <tarefa>` | o mesmo, com o Codex CLI |
| `/opencode <pasta> \| <tarefa>` | o mesmo, com o OpenCode |
| `/scan` | registra panes abertos na mão |
| `/matar s:<id>` | encerra aquele terminal |
| `/ajuda` | a lista acima |

Para endereçar um terminal, do melhor ao pior no celular:

1. **Responda** (reply) uma notificação dele — o id viaja no texto citado.
2. Prefixo: `s:eb2ac583 roda os testes` ou `@myapp roda os testes`.
3. Fale o nome primeiro: *"myapp, roda os testes"* — o nome é cortado, a tarefa é enviada.

Com `requireTarget: true`, mensagem sem destino é recusada em vez de chutada. Isso importa
quando há três terminais rodando.

## Flags de subida

Agente que para pedindo permissão transforma cada pergunta em push. O `spawnFlags`
decide como `/novo`, `/codex`, `/opencode` e `/retomar` sobem cada harness:

```json
{
  "spawnFlags": {
    "claude": "--dangerously-skip-permissions",
    "codex": "--dangerously-bypass-approvals-and-sandbox",
    "opencode": "--auto"
  }
}
```

Vem vazio, e vazio significa que o agente pergunta. Preencher significa que uma mensagem
do seu celular roda o que o agente decidir rodar, sem confirmação no meio — vale quando
você está longe da máquina, não é coisa para ligar sem querer.

## Tamanho da mensagem

O Telegram limita a mensagem a 4096 caracteres. Resposta longa é quebrada em linha em
branco e enviada como `(1/3)`, `(2/3)`, `(3/3)`, em vez de cortada, com o rodapé e os
botões só na última parte. Nada se perde.

## Requisitos

- [Claude Code](https://claude.com/claude-code)
- Node.js 24, a versão usada na validação; o envio de arquivos usa `fs.openAsBlob`
- [wmux](https://github.com/wmux) — o multiplexador que é dono dos panes.
  **A ida funciona sem ele**; a volta (digitar dentro de uma TUI rodando, abrir panes, ids
  de pane) é construída sobre `wmux send`, `send-key`, `read-screen`, `agent spawn` e
  `$WMUX_SURFACE_ID`.
- Um bot do [@BotFather](https://t.me/BotFather) (grátis)
- Opcional, para áudio: uma chave da OpenAI (~US$0,006 por minuto de áudio)

## Instalação

1. Copie os scripts:

   ```bash
   mkdir -p ~/.claude/hooks
   cp src/notify.mjs  ~/.claude/hooks/telegram-notify.mjs
   cp src/bridge.mjs  ~/.claude/hooks/telegram-bridge.mjs
   cp src/setup.mjs   ~/.claude/hooks/telegram-setup.mjs
   cp src/files.mjs src/sessions.mjs src/catalog.mjs src/tracking.mjs src/notifier-transport.mjs src/panel.mjs src/telegram-send.mjs src/codex-notify.mjs ~/.claude/hooks/
   ```

2. Crie o bot no `@BotFather`, mande qualquer mensagem para ele, e rode:

   ```bash
   node ~/.claude/hooks/telegram-setup.mjs <TOKEN_DO_BOT>
   ```

   Ele descobre o `chat_id` sozinho e escreve `~/.claude/telegram.json`.

3. Registre os hooks em `~/.claude/settings.json` — três eventos, e **não** use `async` em
   `Stop`/`Notification`: o processo encerra antes de a requisição terminar.

4. Suba o daemon e ponha no boot (`Win+R` → `shell:startup`, copiando `install/bridge.vbs`):

   ```bash
   node ~/.claude/hooks/telegram-bridge.mjs
   ```

Mantenha os módulos juntos. Ao atualizar, copie os módulos de suporte antes dos scripts que os importam e reinicie a ponte. Veja `config.example.json` para as opções e o [README principal](README.md#installation) para instalação completa em PowerShell, hooks e habilidade de envio.

## Segurança

- Só mensagens do `chat_id` configurado são executadas; o resto é registrado e ignorado.
- Uma mensagem do Telegram é **digitada num terminal com um agente de IA**. Trate o token
  do bot como credencial de shell: quem o tiver dirige sua máquina.
- O token fica em `~/.claude/telegram.json`, excluído pelo `.gitignore`. Se vazar, revogue
  no `@BotFather` e rode o `setup.mjs` de novo.

## Diagnóstico

Dois logs, em `~/.claude`: `telegram-hook.log` (ida) e `telegram-bridge.log` (volta).

Três armadilhas que custaram tempo:

- **Node no Windows recusa `spawn` de `.cmd`** — chame `node wmux.js` direto, não o shim.
- **`send-key` recebe a tecla primeiro:** `send-key enter --surface <id>`.
- **Hook `Stop` com `async` é morto** antes de a requisição HTTP terminar.

### Mantendo o daemon de pé

A trava faz a segunda instância sair na hora, então um supervisor burro basta. No Windows,
uma tarefa agendada a cada cinco minutos cobre boot e queda:

```
schtasks /Create /TN "ClaudeTelegramBridge" /SC MINUTE /MO 5 /F ^
  /TR "wscript.exe \"%USERPROFILE%\.claude\hooks	elegram-bridge.vbs\""
```

Use `/resume` ou `/sessoes` para escolher uma conversa salva por título, projeto e data.
`/retomar s:<id>` continua disponível e usa o ID exato da conversa registrada.
Veja o guia atualizado para paginação, filtros e arquivos.

## Codex CLI

A mesma ponte serve panes do [Codex CLI](https://developers.openai.com/codex/cli).

**Ida** — copie `src/codex-notify.mjs` para `~/.claude/hooks/codex-notify.mjs`. Nas versões
atuais do Codex CLI, adicione um hook nativo `Stop` em `~/.codex/hooks.json`, preservando
outros hooks existentes:

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{
      "type": "command",
      "command": "node \"C:/Users/voce/.claude/hooks/codex-notify.mjs\" --stdin",
      "async": true,
      "timeout": 120
    }] }]
  }
}
```

Troque o caminho pelo seu diretório pessoal. Remova o `notify` antigo de
`~/.codex/config.toml` para evitar notificações duplicadas e reinicie/retome o Codex.
Em `/hooks`, revise e autorize esse comando específico para ativá-lo.
O hook recebe JSON por stdin, evitando o erro 206 do Windows quando o argumento do
`notify` contém texto demais da conversa. Envia a resposta final e registra o terminal,
a pasta e o id da sessão para respostas pelo Telegram. Eventos `notify` continuam
compatíveis com sessões antigas. Veja a [documentação de hooks do Codex](https://learn.chatgpt.com/docs/hooks).

Testes de regressão: `node --test test/codex-notify.test.mjs` (Telegram simulado, sem enviar mensagens).

**Volta** — idêntica. O `wmux send` digita em qualquer pane, seja lá o que estiver rodando
dentro, então id, apelido de pasta e nome falado funcionam sem mudança.

```
/codex myapp | conserta o teste que quebrou
/scan                      # registra panes abertos na mão
```

**Inicialização:** `/codex` usa uma espera fixa de `bootSeconds` (padrão 15) antes de mandar a tarefa. Aumente em máquina lenta. A leitura de tela também é usada para reconhecer agentes abertos manualmente quando não há estado nativo disponível.

## OpenCode

Também suportado. O OpenCode não tem hook de processo nem programa `notify` — tem um
plugin que recebe o fluxo de eventos da sessão. Copie `src/opencode-plugin.js` para
`~/.config/opencode/plugin/telegram.js`; ele é carregado no próximo start.

Ele escuta `session.idle` (turno terminou) e `permission.updated` (esperando você), e cruza
com `message.updated` para separar o texto do agente do seu — uma parte de texto não carrega
o papel, e sem esse cruzamento a ponte devolveria o seu próprio prompt.

```
/opencode myapp | refatora esse módulo
```


## Licença

MIT — veja [LICENSE](LICENSE).
