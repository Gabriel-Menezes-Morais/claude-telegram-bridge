---
name: telegram-files
description: Envie arquivos reais ao Telegram do usuario quando ele pedir PDFs, planilhas Excel, videos ou outros documentos pelo Telegram. Tambem orienta o uso dos anexos recebidos.
---

# Arquivos pelo Telegram

Quando o usuario pedir para gerar e enviar um arquivo pelo Telegram, produza o arquivo completo e execute o CLI abaixo. Apenas escrever o caminho na resposta nao envia o arquivo.

```powershell
node "$HOME/.claude/hooks/telegram-send.mjs" "C:/caminho/arquivo.pdf" --caption "Documento solicitado"
```

O mesmo comando serve para `.xlsx`, `.xls`, `.csv`, `.mp4` e outros formatos. MP4 aparece como video; os outros formatos seguem como documento, preservando o arquivo original. Execute uma vez por arquivo solicitado.

O CLI usa o chat ja configurado e le a credencial localmente. Nao abra, imprima ou copie o token. Nao passe credenciais na linha de comando.

O terminal e associado pelo `WMUX_SURFACE_ID` automaticamente. Ao trabalhar em nome de outro terminal, preserve explicitamente o ID recebido com `--surface surf-<id>`, para que o usuario possa responder ao arquivo e voltar ao agente correto.

Confira o codigo de saida e a confirmacao `Enviado: ... (message_id=...)`. Se falhar, explique a falha; nao diga que enviou. Um timeout pode ocorrer depois de o Telegram aceitar o arquivo, portanto nao repita o upload automaticamente.

Na API publica, novos uploads tem limite de 50 MB e arquivos recebidos pelo bot de 20 MB. Arquivos maiores exigem configurar o servidor local da Bot API no campo `telegramApiBase`; o CLI informa quando esse limite e encontrado.

Arquivos que o usuario enviar pelo Telegram chegam na pasta `telegram-anexos` do projeto, com o caminho na mensagem. Abra esse arquivo para realizar a tarefa. Preserve o original e crie a versao editada em outro arquivo, a menos que o usuario peca substituicao.
