# Fase 1 — Ingestão e estado durável

- **Status**: ✅ concluída
- **Depende de**: Fase 0
- **Referências**: `docs/spec.md` §3, §3.1, §4.1, §5.1, §7, §8

## O que queríamos entregar

Ingestão idempotente de um arquivo de áudio, criando o layout em `meetings/` e
o estado durável em SQLite via `pi-durable`:

- Comando `minutes ingest <audio> [--date YYYY-MM-DD]`:
  - valida existência/extensão do áudio e formato suportado;
  - calcula SHA-256 do conteúdo;
  - monta `meetingId = YYYY_MM_DD_<hash8>` (data por `--date` ou data local de
    ingestão);
  - cria `meetings/<meetingId>/audio.<ext>` copiando o original (imutável);
  - reingestão do mesmo SHA-256 é idempotente: retorna a reunião existente sem
    duplicar pasta/conversa/tarefa;
  - abre `Harness` com SQLite (`openNodeSqliteStorage`) e cria a conversa da
    reunião + `MeetingDoc` inicial (`status: "ingested"`, áudio com sha/path/
    formato/tamanho) e uma tarefa durável mínima da pipeline (ou pelo menos o
    `MeetingDoc` persistido; a pipeline completa entra na Fase 2/3);
  - lockfile de processo único (`data/minutes.lock`) para evitar dois escritores
    no mesmo SQLite.
- Comandos de consulta:
  - `minutes status [meetingId] [--json]`: lista reuniões existentes e status/
    fase/custo (para uma ou todas);
  - `minutes show <meetingId> [--format json]`: imprime o `MeetingDoc`/resumo
    dos artefatos.
- Testes: hash/nome de pasta, idempotência de reingestão, persistência real no
  SQLite (fechar e reabrir o Harness mantém o `MeetingDoc`), rejeição de
  arquivo inexistente.

## Entregáveis

- `src/paths.ts` (meetingId, pastas, atomic write)
- `src/durable/storage.ts` (open/close Harness, lockfile)
- `src/durable/meeting-doc.ts` (`defineDoc` do `MeetingDoc` inicial)
- `src/ingest.ts`
- `src/cli.ts` (comandos `ingest`, `status`, `show`)
- `test/ingest.test.ts`, `test/paths.test.ts`

## Como testar via CLI

```bash
# 1) ingerir um áudio curto
npm run minutes -- ingest /caminho/reuniao.mp3 --date 2026-12-30
# imprime o meetingId, ex.: 2026_12_30_a1b2c3d4
# criação: meetings/2026_12_30_a1b2c3d4/audio.mp3

# 2) idempotência (mesmo arquivo)
npm run minutes -- ingest /caminho/reuniao.mp3 --date 2026-12-30
# deve imprimir o MESMO meetingId e não duplicar pastas/linhas

# 3) status individual e lista
npm run minutes -- status 2026_12_30_a1b2c3d4
npm run minutes -- status
npm run minutes -- status 2026_12_30_a1b2c3d4 --json

# 4) detalhe do doc
npm run minutes -- show 2026_12_30_a1b2c3d4 --format json
# deve conter meetingId, audio.sha256, audio.path, status "ingested"

# 5) arquivo inválido
npm run minutes -- ingest /caminho/nao-existe.mp3
# erro claro, exit code != 0

# 6) testes
npm test
```

## Critérios de aceite

- [x] Estrutura `meetings/YYYY_MM_DD_<hash>/audio.<ext>` criada corretamente.
- [x] `audio.<ext>` é cópia byte a byte do original (hash confere).
- [x] Reingestão do mesmo áudio é idempotente (mesmo `meetingId`, sem
      duplicidade no filesystem/SQLite).
- [x] `MeetingDoc` persiste em SQLite e é lido após fechar/reabrir o Harness.
- [x] `status` e `show` funcionam com e sem `meetingId`, inclusive `--json`.
- [x] Lockfile impede segunda instância escritora (teste manual ou integrado).
- [x] `npm test` passa (28 testes, 4 arquivos).

## O que foi entregue

- `src/paths.ts`: `sha256File`/`sha256Buffer`, `formatFromPath` (mp3, wav,
  m4a, ogg, webm, flac, aac), validação/formatação de datas
  (`isValidMeetingDate`, `formatLocalDate`), `buildMeetingId`
  (`YYYY_MM_DD_<sha8>`, com fallback para 12/16/64 em colisão), caminhos da
  reunião e escrita atômica (`atomicWriteFile`, `atomicWriteJson`).
- `src/durable/meeting-doc.ts`: `MeetingDoc` completo do spec e
  `MeetingDocToken` (`defineDoc`, escopo `conversation`, `history: rewindable`,
  `fork: initial`, `kind: "minutes.meeting"`).
- `src/durable/pipeline-task.ts`: tarefa durável mínima `minutes.pipeline`
  (fase `prepare` placeholder; será implementada na Fase 2).
- `src/durable/storage.ts`: `openMinutesHarness` com
  `openNodeSqliteStorage`, `createModels`, `createRegistry`, extensão
  `minutes`, e lockfile `data/minutes.lock` com recuperação de lock obsoleto
  por PID (um escritor por banco; leitura usa `readOnly: true` sem lock).
- `src/ingest.ts`: `ingestAudio`, `listMeetings`, `getMeeting`,
  `summarizeMeeting`, `listMeetingRecords`. Cria a conversa, o `MeetingDoc` e
  a tarefa `minutes.pipeline` na mesma transação; reingestão por SHA-256
  retorna a reunião existente (mesmo com `--date` diferente). Também reusa
  pasta órfã com áudio idêntico após falha entre cópia e commit.
- `src/cli.ts`: comandos `ingest <audio> [--date YYYY-MM-DD]`,
  `status [meetingId] [--json]` e `show <meetingId> [--format summary|json]`,
  com erros de usuário limpos e exit 1.
- `src/errors.ts`: `UserError` para falhas de entrada/ambiente.
- Testes: `test/paths.test.ts` e `test/ingest.test.ts` (28 testes no total),
  incluindo persistência real em SQLite reaberta, reingestão com datas
  diferentes, lockfile impedindo segundo escritor, pasta órfã e CLI.
- Verificado via CLI (projeto temporário com `ffmpeg`): ingestão de `reuniao.mp3`
  gera `2026_12_30_137607a5`, segunda ingestão imprime o mesmo ID, `status`,
  `status <id> --json`, `show <id> --format json` e arquivo inexistente com
  exit 1.

## O que aprendemos

- Em `pi-durable` 1.12, IDs de tarefa (`TaskId`) são números; `MeetingDoc`
  guarda `pipelineTaskId` como número (spec atualizado).
- `Harness` só expõe `scanConversations`/`scanTasks` via `tx` em
  `commit()`. Para listar reuniões fazemos um commit somente-leitura para
  coletar IDs de conversa e depois `snapshot(MeetingDocToken, id)`; funciona
  também com `readOnly: true`.
- Reingestão idempotente é resolvida pelo SHA-256 completo do conteúdo antes
  de montar o `meetingId`, então o mesmo áudio com `--date` diferente retorna a
  reunião original sem duplicar pasta/doc/tarefa.
- Comandos locais (`ingest`, `status`, `show`) carregam a config com
  `requireApiKey: false`; a validade da chave fica no `doctor` e nos comandos
  que efetivamente chamam OpenRouter.
