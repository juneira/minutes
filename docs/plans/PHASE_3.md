# Fase 3 — Transcrição nos 3 modelos via OpenRouter

- **Status**: ⬜ pendente (não iniciada)
- **Depende de**: Fase 2
- **Referências**: `docs/spec.md` §2.1, §4.2, §5.2, §7, §11;
  `architecture.md` §4

## O que queríamos entregar

Transcrever o áudio nos três modelos de STT via OpenRouter, com cache em disco,
tarefas duráveis e degradação controlada:

- Cliente HTTP `stt/openrouter-stt.ts` para
  `POST https://openrouter.ai/api/v1/audio/transcriptions`:
  - envia `input_audio: { data: base64, format: "mp3" }` (JSON) com
    `response_format: "verbose_json"`, `timestamp_granularities:
    ["segment", "word"]`, `language`, `keyterms` quando suportado;
  - configurações por modelo (`stt/models.ts`):
    - `microsoft/mai-transcribe-2`: `provider.only: ["azure"]` +
      `provider.options.azure.diarization.enabled: true`;
    - `elevenlabs/scribe-v2`: `diarize: true`;
    - `openai/whisper-large-v3-turbo`: sem diarização/keyterms;
  - timeout cliente, retry com backoff em 429/5xx/timeout, split automático do
    chunk em timeout/limite do provedor;
  - lê `usage.cost` e header `X-Generation-Id`.
- Comando `minutes transcribe <meetingId> [--models a,b,c] [--fake]`:
  - usa o plano de chunks da Fase 2;
  - executa uma tarefa-filha durável por modelo (ou equivalente durável via
    `pi-durable`), com checkpoint por chunk;
  - grava cada resposta normalizada em disco imediatamente (tmp + rename) antes
    do checkpoint;
  - cache por `(audioSha, chunk.startS, chunk.endS, params do modelo)` — rerun
    não reenvia chunk já feito;
  - consolida `transcriptions/<vendor>__<slug>.json` para cada modelo, com
    `chunks[].text/segments/words`, tempos globais (offset do chunk),
    `speaker` local quando existir, `usage`, `generationId`;
  - atualiza `MeetingDoc` (status por modelo, artefatos, custo total).
- Modo `--fake`/fixtures: respostas gravadas dos 3 modelos em
  `test/fixtures/stt/` para testar CLI e CI sem créditos/rede.
- Degradação: 1 modelo falhando → segue com 2 (warning registrado); < 2 modelos
  → reunião `failed` (`phase: "transcribe"`), recuperável com retry.
- `minutes run <meetingId> [--until transcribe]` (opcional nesta fase): executa
  prepare + transcribe a partir do estado atual.
- Testes: parsing/normalização de resposta, cache/idempotência, split em
  timeout, degradação, relicação de artefato consolidado.

## Entregáveis

- `src/stt/openrouter-stt.ts`, `src/stt/models.ts`, `src/stt/normalize.ts`
- `src/transcribe.ts`
- `src/durable/tasks.ts` (`minutes.transcribe-model` / pipeline até transcribe)
- `src/cli.ts` (`transcribe`, `run` até transcribe)
- `test/fixtures/stt/*.json`, `test/stt.test.ts`, `test/transcribe.test.ts`

## Como testar via CLI

```bash
# 1) modo fake (sem créditos) — valida pipeline CLI/cache/artefatos
npm run minutes -- ingest /tmp/curto.mp3 --date 2026-12-30
npm run minutes -- transcribe 2026_12_30_<hash> --fake
# esperado: 3 arquivos em meetings/<id>/transcriptions/:
#   microsoft__mai-transcribe-2.json
#   openai__whisper-large-v3-turbo.json
#   elevenlabs__scribe-v2.json
npm run minutes -- transcribe 2026_12_30_<hash> --fake
# esperado: "cache hit"/nenhum reenvio (mesmos generationIds/tempos)

# 2) modo real (gasta créditos; usar áudio curto de 10–20 s)
npm run minutes -- transcribe 2026_12_30_<hash>
npm run minutes -- status 2026_12_30_<hash> --json
# conferir models.*.status = done, artifact, usage/costUsd

# 3) inspecionar um artefato
cat meetings/2026_12_30_<hash>/transcriptions/microsoft__mai-transcribe-2.json
# deve conter chunks, words/segments com startS/endS globais, usage.cost,
# generationId e speaker local onde o modelo suporta diarização

# 4) testes com fixtures (offline)
npm test
```

## Critérios de aceite

- [ ] `minutes transcribe --fake` cria os 3 arquivos no formato do spec §4.2.
- [ ] Rerun em cache não faz novas chamadas nem duplica artefatos.
- [ ] Modo real gera 3 artefatos com `text`, `segments`, `words`, `usage.cost`
      e `generationId` (para áudio curto, todos os modelos suportados).
- [ ] Tempos de cada chunk são convertidos para tempo global corretamente.
- [ ] Falha de 1 modelo permite concluir com 2 e registra warning; falha de 2
      modelos marca `failed` sem corromper artefatos já gravados.
- [ ] Retry após falha reusa chunks/modelos já concluídos.
- [ ] `minutes prepare` roda automaticamente se o manifest não existir (ou o
      comando orienta claramente o pré-requisito).
- [ ] `npm test` passa sem rede.

## O que foi entregue

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**

## O que aprendemos

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**
