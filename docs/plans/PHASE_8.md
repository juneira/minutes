# Fase 8 — Substituição, finalização e operação completa

- **Status**: ⬜ pendente (não iniciada)
- **Depende de**: Fase 7
- **Referências**: `docs/spec.md` §5.7, §5.8, §7, §8, §10, §12;
  `architecture.md` §3, §4, §5, §6, §11

## O que queríamos entregar

Fechar o fluxo ponta a ponta, com transcrição final nomeada, operação durável
(run/retry/crash) e comandos de utilidade:

- Agente `agents.replace` (modelo `MINUTES_CHAT_MODEL_REPLACE`, conversa-filha):
  - ferramentas `get_merged_transcript()`, `get_speaker_map()`,
    `write_final_transcript({ text, changes[] })`;
  - substitui apenas tokens `[Person N]` por `[displayName]` quando
    `personFolder != null`; `[não entendido]` e resto do texto ficam intactos;
  - guardrail determinístico no host: calcula o texto esperado aplicando o mapa
    ao merged, compara (diff mascarado) e rejeita divergência; após N
    tentativas grava o fallback determinístico.
- Comando `minutes replace <meetingId>` (e fase `replace` da pipeline):
  - gera `transcript.final.md`; atualiza `MeetingDoc.final/status`; rerun
    idempotente.
- `minutes finalize <meetingId>`: confere artefatos/hashes, agrega custo total,
  define `done` ou `needs_review` (se unidentified/unmatched configurável) e
  emite resumo final.
- Pipeline completa via `minutes run <meetingId> [--until <fase>]`:
  - avança do estado atual pelas fases `prepare → transcribe → align → link →
    merge → identify → replace → finalize`;
  - abre Harness + `resume()`, processa tarefas pendentes, fecha ao terminar;
  - `minutes ingest <audio> [--date ...] --wait`: ingestão + pipeline completa
    até `done`.
- `minutes retry <meetingId> --phase <prepare|transcribe|align|link|merge|identify|replace>`
  reabre a partir do checkpoint sem refazer fases anteriores.
- Operação/recuperação:
  - teste de crash/restart em pelo menos `transcribe`, `link`, `merge`,
    `identify`, `replace`: matar o processo e rodar `minutes run <id>` conclui
    sem duplicar chamadas/arquivos/samples;
  - lockfile e erro de storage reportados de forma clara;
  - `minutes persons merge <origem> <destino>` (unir pastas/voiceprints
    duplicados) e `minutes persons forget` (já da Fase 5) documentados;
  - `minutes status` mostra custo/stage finais; `show --format final|merged`.
- Testes E2E: reunião 1 (apresentação → cria pessoa/voiceprint) + reunião 2
  (sem apresentação → nomeada por voz) com fixtures/fake; invariância do
  replace; crash/restart; revisão humana `speakers set` → re-run replace;
  `ingest --wait`; `retry --phase`.

## Entregáveis

- `src/agents/replace.ts` + `src/prompts/replace.v1.md`
- `src/replace.ts`, `src/finalize.ts`, `src/run.ts`
- `src/persons/merge.ts`
- `src/cli.ts` (`replace`, `finalize`, `run`, `retry`, `ingest --wait`,
  `persons merge`)
- `test/e2e.test.ts`, `test/replace.test.ts`, `test/recovery.test.ts`,
  `test/fixtures/e2e/*`

## Como testar via CLI

```bash
# === Fluxo completo em uma reunião (fake, offline) ===
npm run minutes -- ingest /tmp/reuniao1.mp3 --date 2026-12-30 --wait
# imprime meetingId; ao final status = done (ou needs_review)
npm run minutes -- show 2026-12-30_<hash> --format final
# esperado: linhas "[HH:MM:SS] [Nome Da Pessoa]: texto" e "[Person N]" para
# não identificados; "[não entendido]" preservado

# === Conferir artefatos ===
ls meetings/2026-12-30_<hash>/
# audio.*, transcriptions/*.json, derived/manifest.json, alignment.json,
# derived/speakers/*.json, transcript.merged.md, transcript.final.md,
# speaker_map.json, merge_report.json

# === Reunião 2: mesma pessoa sem se apresentar ===
npm run minutes -- ingest /tmp/reuniao2.mp3 --date 2027-01-05 --wait
npm run minutes -- show 2027-01-05_<hash> --format final
# nome deve aparecer via voiceprint, sem nova apresentação

# === Revisão humana e re-run ===
npm run minutes -- speakers set 2027-01-05_<hash> "Person 2" Outra_Pessoa
npm run minutes -- retry 2027-01-05_<hash> --phase replace
npm run minutes -- show 2027-01-05_<hash> --format final
# [Person 2] substituído por [Outra Pessoa]

# === Crash/restart ===
# iniciar o pipeline real (ou fake com atraso) e interromper com Ctrl+C /
# kill no meio de transcribe/merge/identify
npm run minutes -- run <meetingId>
# reabre SQLite, resume() e conclui; não duplica chamadas/artefatos em cache

# === Modo real ponta a ponta (gasta créditos; usar áudio curto) ===
npm run minutes -- ingest /tmp/curto.mp3 --date 2026-12-30 --wait
npm run minutes -- status <meetingId> --json
# conferir status done, custo total, fases e artefatos finais

# === Testes completos ===
npm test
```

## Critérios de aceite

- [ ] `transcript.final.md` só difere do merged nos rótulos `[Person N]`
      identificados (verificação mascarada); `[não entendido]` e demais textos
      intactos.
- [ ] Guardrail rejeita agente que altera conteúdo/rótulo; fallback
      determinístico grava o esperado.
- [ ] `minutes run <id>` retoma do estado atual e não repete fases/chamadas já
      concluídas.
- [ ] `ingest --wait` executa prepare→finalize e termina com status `done` (ou
      `needs_review` coerente) em modo fake e real (áudio curto).
- [ ] `retry --phase` reabre apenas a fase pedida e recompõe os artefatos
      seguintes.
- [ ] Crash/restart em cada fase durável conclui sem duplicar custo/arquivos/
      samples (testes automatizados simulando kill/reopen).
- [ ] Cenário entre reuniões (reunião 1 cadastra, reunião 2 reconhece sem
      apresentação) passa ponta a ponta via CLI.
- [ ] `persons merge` une voiceprints/pastas sem perder samples e atualiza
      aliases; `persons forget` continua funcionando.
- [ ] `minutes status` mostra reuniões, fase/status e custo; `show --format
      final|merged` funciona.
- [ ] `npm test` passa completo (offline; testes reais marcados/opt-in).

## O que foi entregue

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**

## O que aprendemos

> Preencher ao concluir a fase (incluir: tempo total por reunião, custo médio,
> pontos de falha na recuperação, ajustes de prompts/thresholds, limitações
> restantes e candidatos a fases 9+).
> **Atualmente: nada — fase não iniciada.**
