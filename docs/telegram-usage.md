# Uso da ponte Telegram

Atualização de 01/11/2026.

## Painel no celular

Abra `/menu` ou `/start`. O teclado persistente oferece **Agentes**, **Conversas**, **Arquivos**, **Andamento**, **Interromper** e **Trocar agente**.

Em **Agentes**, escolha o terminal que receberá suas mensagens. O destino fica visível no painel e no campo de entrada. A escolha é mantida ao reiniciar a ponte. Você pode mandar texto, áudio e anexos sem escrever IDs. Prefixos explícitos e respostas a notificações de outro agente continuam apontando para o destino indicado naquela mensagem, sem trocar silenciosamente sua seleção.

Se o terminal fechar ou passar a outra conversa/agente, escolha novamente em **Trocar agente**. A ponte não transfere sua mensagem a outro terminal por conta própria.

## Confirmação e acompanhamento

Cada instrução entregue pelo Telegram tem um cartão atualizado com etapas separadas:

1. **Recebido pelo bot**: a instrução entrou na ponte.
2. **Enviado ao terminal**: o wmux confirmou texto e teclas; o cartão aguarda um sinal do agente.
3. **Agente processando**: houve um sinal correspondente à instrução, pelo hook de entrada ou pelo registro da conversa seguido de atividade do agente.

Trabalho que já estava em andamento não é usado como prova de que uma mensagem nova foi recebida. Quando não existe evidência suficiente, o cartão permanece aguardando sinal.

**Andamento → Última resposta** consulta a resposta final salva daquela conversa, mesmo se o terminal fechou ou o wmux estiver indisponível. Se a rede não confirmou a entrega, o painel informa isso e permite pedir a resposta explicitamente. Quando um hook falha, o monitor recupera respostas de turnos realmente concluídos no histórico local, sem repetir as partes já confirmadas.

O acompanhamento consulta sinais locais a cada 15 segundos. Registra ferramentas concluídas como progresso, agrega avisos de etapas com intervalo de pelo menos dois minutos e avisa após dez minutos sem atividade observada durante um trabalho. Esse aviso não afirma que o agente travou: uma operação longa também pode produzir silêncio. Ausência de conexão com o wmux e terminal fechado são tratados separadamente.

Pedidos de intervenção e término de turno atualizam os cartões. Os avisos já enviados pelos hooks não são repetidos pelo acompanhamento. Use os botões **Andamento**, **Interromper** e **Arquivos** no próprio cartão para agir sobre aquele agente.

## Catálogo por projeto

**Arquivos** mostra os documentos recentes do projeto do agente selecionado, com nome, tamanho, data e botão **Receber**. Também registra os arquivos que os agentes enviaram com o CLI, inclusive quando foram salvos fora da pasta principal. **Trocar projeto** permite consultar outros projetos conhecidos; listas maiores têm paginação.

Use `/arquivos parte-do-nome` para filtrar projetos. Para listar os arquivos de outro projeto sem trocar o agente de conversa, escolha **Trocar projeto** no catálogo. Se houver um agente único vinculado ao projeto, o anexo recebe o rodapé que permite responder a ele.

A busca é local e limitada à pasta escolhida. Pastas de dependências, arquivos ocultos e anexos recebidos não são percorridos. A pasta pessoal inteira não é varrida: quando o agente está nela, o painel oferece a escolha de um projeto específico. Arquivos alterados ou removidos após abrir a lista exigem atualizar o catálogo antes do envio.

## Agentes e mensagens

- `/panes` lista os agentes nos terminais que ainda estão abertos. O cadastro antigo é preservado para retomada e não entra nessa lista.
- Responda à mensagem de um agente, inclusive à legenda de um anexo, ou use `s:<id> sua mensagem`.
- Texto e áudio transcrito são enviados ao terminal imediatamente. A ponte não espera o turno terminar em uma fila própria.
- No Codex, Enter orienta o turno em andamento. No Claude trabalhando, a ponte usa o atalho nativo de envio imediato; isso pode colocar o trabalho em segundo plano ou interromper a resposta, conforme o estado do Claude.
- Se houver um pedido de permissão, responda pelos botões antes de mandar uma nova instrução.
- `/enviar s:<id>` envia um rascunho que já está colado. Use quando a ponte informar que a colagem ocorreu, mas o envio não foi confirmado. O comando não cola o texto novamente.

A confirmação de entrega significa que o wmux confirmou a escrita do texto e das teclas no terminal. A resposta do próprio agente confirma que ele processou a instrução.

## Enviar e receber arquivos

Para mandar PDF, Excel, vídeo, foto ou outro documento ao agente, anexe o arquivo respondendo a uma notificação dele. Outra opção é usar a legenda `s:<id> analise este arquivo`. O arquivo original vai para `telegram-anexos` na pasta do projeto; a ponte evita sobrescrever arquivos com o mesmo nome.

Para receber um arquivo produzido pelo agente, peça normalmente: “gere o PDF e me envie pelo Telegram”. A instrução de envio acompanha as mensagens recebidas do Telegram e a habilidade `telegram-files` está instalada para Claude e Codex.

O agente usa:

```powershell
node "$HOME/.claude/hooks/telegram-send.mjs" "C:/projeto/relatorio.pdf" --caption "Relatório solicitado"
```

O mesmo comando aceita `.xlsx`, `.xls`, `.csv`, `.mp4` e outros formatos. MP4 é enviado como vídeo; outros arquivos são enviados como documento. O destino é o chat já configurado. A credencial não precisa ser passada ao agente nem à linha de comando.

Também é possível pedir um arquivo existente diretamente ao bot:

```text
/arquivo s:<id> C:/projeto/relatorio.xlsx
```

A API pública aceita novos uploads de até 50 MB e downloads pelo bot de até 20 MB. O limite gera uma mensagem explícita. Para arquivos maiores, os módulos aceitam `telegramApiBase` apontando para um servidor local oficial da Bot API: uploads de até 2.000 MB e downloads sem o limite de 20 MB. Esse servidor não é instalado automaticamente.

## Retomar conversas

```text
/resume
/sessoes claude
/sessoes codex
/sessoes codex nome-do-projeto
```

A lista mostra agente, título, pasta, data e ID, com botões para selecionar e navegar entre conversas mais antigas ou recentes. A busca inclui conversas salvas que nunca passaram por este bot. Sessões auxiliares de subagentes são excluídas.

Para retomar por ID ou por um terminal antigo:

```text
/resume claude <id-da-conversa>
/resume codex <id-da-conversa>
/retomar s:<id-do-terminal>
```

A retomada usa o ID exato. Se a conversa já estiver aberta, o bot aponta o terminal existente. Sessões arquivadas do Codex não são desarquivadas automaticamente. Se a pasta de uma sessão deixou de existir, o bot explica o motivo sem iniciar uma conversa vazia.

## Verificação e arquivos instalados

Os testes usam um Telegram simulado e pastas temporárias isoladas:

```powershell
node --test test/*.test.mjs
```

O daemon e os módulos ficam em `~/.claude/hooks`. A configuração continua em `~/.claude/telegram.json`. A inicialização pelo Windows e a tarefa de recuperação continuam usando `telegram-bridge.mjs`.
