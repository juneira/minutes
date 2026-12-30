# Fase 1 — Ingestão e estado durável

- **Status**: ⬜ pendente (não iniciada)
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

- [ ] Estrutura `meetings/YYYY_MM_DD_<hash>/audio.<ext>` criada corretamente.
- [ ] `audio.<ext>` é cópia byte a byte do original (hash confere).
- [ ] Reingestão do mesmo áudio é idempotente (mesmo `meetingId`, sem
      duplicidade no filesystem/SQLite).
- [ ] `MeetingDoc` persiste em SQLite e é lido após fechar/reabrir o Harness.
- [ ] `status` e `show` funcionam com e sem `meetingId`, inclusive `--json`.
- [ ] Lockfile impede segunda instância escritora (teste manual ou integrado).
- [ ] `npm test` passa.

## O que foi entregue

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**

## O que aprendemos

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**
