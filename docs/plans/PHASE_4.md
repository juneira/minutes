# Fase 4 — Alinhamento determinístico

- **Status**: ✅ concluída
- **Depende de**: Fase 3
- **Referências**: `docs/spec.md` §4.2, §5.3; `architecture.md` §4, §8

## O que queríamos entregar

Transformar as três transcrições em uma linha do tempo canônica de turnos e
candidatos por turno/modelo, sem LLM e sem embeddings:

- Comando `minutes align <meetingId>`:
  - lê os artefatos de `transcriptions/*.json` (mínimo 2 modelos; ideal 3);
  - converte tempos para global, deduplica a região de overlap entre chunks
    (mantendo palavras do chunk anterior na janela `[end_k - overlap, end_k]` e
    descartando as duplicadas do próximo);
  - usa o diarizador primário (MAI; fallback Scribe) para definir turnos base
    (mesmo rótulo local, gap < 1,5 s; turnos longos quebrados);
  - mapeia o diarizador secundário por sobreposição temporal (IoU ≥ 0,5) para
    marcar `speakerAgreement: false` + warning quando divergir;
  - se nenhum modelo tiver diarização, cria turnos a partir de segmentos do
    modelo disponível e marca warnings (fallback);
  - atribui cada palavra/segmento de cada modelo ao turno pelo ponto médio do
    timestamp, gerando candidatos por turno/modelo;
  - escreve `derived/alignment.json` com turnos (`turnId`, `startS`, `endS`,
    rótulos locais, `speakerAgreement`, candidatos A/B/C) e atualiza
    `MeetingDoc` (`alignment`), status `aligning`/checkpoint;
  - rerun é idempotente (mesmo input/hash → mesmo output, sem reescrever à toa).
- Comando de inspeção: `minutes show <meetingId> --format alignment [--json]`
  com resumo (nº de turnos, candidatos incompletos, warnings, amostra).
- Testes: dedupe de overlap, tempos globais, montagem de turnos, mapeamento
  primário/secundário, candidatos com fallback para segmentos quando `words`
  não existe, caso sem diarização.

## Entregáveis

- `src/pipeline/align.ts` (tempos globais, dedupe, turnos, candidatos)
- `src/pipeline/alignment-types.ts`
- `src/cli.ts` (`align`, `show --format alignment`)
- `test/align.test.ts`, `test/fixtures/alignment/*.json`

## Como testar via CLI

```bash
# pré-requisito: reunião com transcrições (Fase 3; pode ser --fake)
npm run minutes -- align 2026_12_30_<hash>
# deve imprimir resumo: nº de turnos, modelos usados, warnings, caminho do JSON

npm run minutes -- show 2026_12_30_<hash> --format alignment --json
# conferir:
# - turnos com turnId, startS, endS, localLabels, speakerAgreement
# - candidates por turno com texto de cada modelo presente
# - timestamps monotônicos e dentro da duração do áudio

# rerun idempotente
npm run minutes -- align 2026_12_30_<hash>
# não deve alterar o conteúdo (comparar hash do alignment.json)

# caso sem diarização/2 modelos: usar fixture ou --fake
npm test
```

## Critérios de aceite

- [x] `align` roda sem rede/LLM e sem créditos OpenRouter.
- [x] `derived/alignment.json` segue o formato acordado no spec (§5.3/§4.2) e
      é consumível pela fase seguinte.
- [x] Palavras duplicadas na janela de overlap não aparecem duas vezes nos
      candidatos.
- [x] Tempos são globais (batem com `manifest.json`) e ordenados.
- [x] Com MAI+Scribe, divergência de diarização marca `speakerAgreement:false`
      e gera warning sem quebrar.
- [x] Com apenas 2 modelos (1 deles sem diarização), ainda gera turnos e
      candidatos com warnings claros.
- [x] Turnos com `words` ausentes usam `segments` como fallback.
- [x] `alignment.json` é determinístico para o mesmo input.
- [x] `npm test` passa com fixtures offline (69 testes).

## O que foi entregue

- `src/pipeline/alignment-types.ts`: tipos do `alignment.json`
  (`AlignmentResult`, `AlignmentTurn`, `AlignmentCandidate`,
  `AlignmentModelInfo`) e aliases de modelo (`mai`, `scribe`, `whisper`).
- `src/pipeline/align.ts`: `alignArtifacts` puro/determinístico com:
  - normalização para tempo global e clamp na duração do áudio;
  - dedupe de overlap entre chunks (threshold `prevEnd - 0.25 s` + matching de
    palavras na fronteira);
  - turnos base pelo diarizador primário (MAI > Scribe > outro), fusão por
    mesmo rótulo local/chunk com gap < 1,5 s, quebra de turnos > 30 s;
  - fallback por segmentos quando não há diarização;
  - mapeamento do diarizador secundário por IoU >= 0,5 (inclui fallback por
    palavras quando os segmentos do Scribe não têm speaker), consistência
    primário↔secundário e warnings de divergência/ausência de secundário;
  - extensão/criação de turnos fallback para tokens fora dos turnos diarizados;
  - candidatos por turno/modelo usando `words` (ou `segments` quando ausentes)
    pelo ponto médio do timestamp;
  - `inputHash`, `confidence`, `speakerCount`, warnings determinísticos.
- `src/align.ts`: `alignMeeting` lê artefatos de `transcriptions/` (via
  `MeetingDoc.models` ou scan), lê duração do manifest, grava
  `derived/alignment.json` atomicamente de forma idempotente (compara conteúdo)
  e atualiza `MeetingDoc` (`alignment`, status `linking`, warnings mesclados).
- `src/cli.ts`: comando `align <meetingId>` e
  `show <meetingId> --format alignment [--json]` (resumo humano ou JSON
  completo, incluindo `incompleteTurns` e amostra de turnos).
- Fixtures: `test/fixtures/alignment/{mai,scribe,whisper}.json` com 2 chunks
  sobrepostos, diarização permutada entre MAI/Scribe e palavras duplicadas.
- Testes: `test/align.test.ts` (69 testes no total) cobrindo dedupe, tempos,
  agreement/desacordo, 2 modelos com 1 sem diarização, fallback de
  `segments`, ausência total de diarização, turnos fallback para tokens
  descobertos, idempotência e CLI.
- Verificado com o áudio real `test/fixtures/test_meeting_1.mp4`: transcrição
  real nos 3 modelos + `align` gerou 5 turnos, 0 warnings, `confidence: high`,
  `speakerCount: 2`, com Marcelo (`chunk0:S0`) e Ana Júlia (`chunk0:S1`)
  consistentes entre MAI e Scribe em todos os turnos; rerun não alterou o JSON.

## O que aprendemos

- O Scribe real pode devolver segmento único sem `speaker`, mas com `speaker`
  nas palavras; o alinhamento trata isso agrupando palavras por speaker/chunk
  quando os segmentos não têm rótulo.
- O tempo final de segmentos/words do provedor pode ultrapassar levemente a
  duração normalizada (padding do MP3); `align` faz clamp por chunk/duração
  para garantir timestamps dentro do áudio e ordenados.
- `models` no `alignment.json` é ordenado por `modelId` (alfabético) para
  determinismo; `primaryDiarizer`/`secondaryDiarizer` deixam os papéis
  explícitos independentemente da ordem.
- A idempotência é verificada comparando o JSON serializado com o arquivo
  existente; o `inputHash` cobre versão do algoritmo, ids, áudio e artefatos,
  então reruns não tocam no arquivo nem no doc quando nada mudou.
