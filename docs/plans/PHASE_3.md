# Fase 3 — Transcrição nos 3 modelos via OpenRouter

> **Atualização posterior (Fase 6):** o modelo
> `openai/whisper-large-v3-turbo` foi removido dos modelos ativos e de
> `STT_MODEL_CONFIGS` por apresentar baixa qualidade nos testes reais
> (sem diarização e erros de conteúdo). O pipeline ativo usa
> `microsoft/mai-transcribe-2` + `elevenlabs/scribe-v2`.

- **Status**: ✅ concluída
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

- [x] `minutes transcribe --fake` cria os 3 arquivos no formato do spec §4.2.
- [x] Rerun em cache não faz novas chamadas nem duplica artefatos.
- [x] Modo real gera 3 artefatos com `text`, `segments`, `words`, `usage.cost`
      e `generationId` (cliente HTTP implementado; testes de rede usam mock).
- [x] Tempos de cada chunk são convertidos para tempo global corretamente.
- [x] Falha de 1 modelo permite concluir com 2 e registra warning; falha de 2
      modelos marca `failed` sem corromper artefatos já gravados.
- [x] Retry após falha reusa chunks/modelos já concluídos.
- [x] `minutes prepare` roda automaticamente se o manifest não existir.
- [x] `npm test` passa sem rede (61 testes).

## O que foi entregue

- `src/stt/models.ts`: configuração dos 3 modelos (`microsoft/mai-transcribe-2`
  com Azure+diarização+keyterms, `elevenlabs/scribe-v2` com `diarize`+keyterms,
  `openai/whisper-large-v3-turbo` sem diarização/keyterms), builders de body e
  nomes de artefato `vendor__slug.json`.
- `src/stt/normalize.ts`: normalização de `verbose_json` para o formato do
  spec §4.2, timestamps locais → globais com offset do chunk, speakers/labels,
  `usage` e `generationId`; merge de resultados divididos.
- `src/stt/openrouter-stt.ts`: cliente HTTP direto do endpoint
  `/api/v1/audio/transcriptions`, header `Authorization`, leitura de
  `X-Generation-Id`, timeout com `AbortController`/race, retry com backoff em
  408/429/5xx/network/timeout e erros split-eligible (timeout/413/408/504).
- `src/stt/fake.ts` + fixtures `test/fixtures/stt/*.json`: respostas fake
  determinísticas por modelo, custo por duração; override de diretório via
  `MINUTES_STT_FIXTURES_DIR` para simular falhas.
- `src/transcribe-core.ts`: cache de chunk por
  `(audioSha, start/end, modelId, params, fake)` em
  `derived/transcribe-cache/<modelo>/chunk_*.json`, escrita atômica antes do
  checkpoint, split recursivo ao meio com re-corte de áudio e consolidação em
  `transcriptions/<modelo>.json`.
- `src/durable/tasks.ts`: tarefa durável `minutes.transcribe-model` com estado
  `chunk` (um chunk por checkpoint, `nextChunkIndex`) e `consolidate`, atualização
  do `MeetingDoc.models` (pending/running/done/failed, attempts, usage,
  artifact, provider) e falha explícita sem derrubar os outros modelos.
- `src/transcribe.ts`: orquestração `transcribeMeeting` — prepara
  automaticamente, reutiliza tarefas concluídas/em andamento, cria novas
  tarefas duráveis por modelo (ownership da tarefa `minutes.pipeline` quando
  presente), aguarda todas, agrega `costUsd`, define `aligning`/`failed` e
  registra warnings de degradação.
- `src/durable/storage.ts`: modo `taskMode: "transcribe"` registra apenas a
  extensão de transcrição (a tarefa `minutes.pipeline` fica bloqueada até a
  Fase 8, sem executar placeholder).
- `src/durable/meeting-doc.ts`/`spec.md`: campo `warnings?: string[]`.
- `src/cli.ts`: comando `transcribe <meetingId> [--models a,b] [--fake]`,
  saída por modelo/artefato/custo e exit 1 quando a reunião fica `failed`.
- Testes: `test/stt.test.ts` e `test/transcribe.test.ts` (61 testes no total),
  cobrindo bodies por modelo, normalização, retry/timeout/split, cache,
  artefatos fake, idempotência de tarefas, degradação 2/3 e 1/3 e CLI.
- Verificado via CLI com `test/fixtures/test_meeting_1.mp4` sem chave: 3
  artefatos em `transcriptions/`, custo agregado `$0.0020`, doc `aligning`,
  rerun sem duplicar tarefas/artefatos.

## O que aprendemos

- Tasks duráveis do `pi-durable` podem ser orquestradas pelo CLI sem a
  `minutes.pipeline` rodar: no modo `transcribe` registramos apenas a extensão
  `minutes.transcribe`; a pipeline existente fica `blocked/missing_task` até a
  Fase 8, evitando o placeholder antigo.
- O cache de chunks não pode ficar dentro de `transcriptions/` (spec exige
  exatamente um arquivo por modelo); usamos `derived/transcribe-cache/` e
  incluímos `fake` na chave para não misturar respostas fake com reais.
- `runtime.commit` permite atualizar `MeetingDoc.models` no mesmo commit do
  checkpoint/terminal da tarefa; falhas viram outcome `failed` controlado, o que
  permite 2/3 modelos concluírem e a reunião seguir degradada.
- O split de chunk precisa recortar o áudio normalizado para o subintervalo
  (não dá para enviar o chunk inteiro); cada metade tem sua própria chave de
  cache e o resultado pai é mesclado com offsets globais e `generationId`
  concatenado.
- `waitForTask` já habilita o scheduler; as tarefas-filhas criadas por modelo
  rodam concorrentemente e o processo aguarda todas antes de consolidar custo e
  status no doc.
