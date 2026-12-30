# Fase 4 — Alinhamento determinístico

- **Status**: ⬜ pendente (não iniciada)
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

- [ ] `align` roda sem rede/LLM e sem créditos OpenRouter.
- [ ] `derived/alignment.json` segue o formato acordado no spec (§5.3/§4.2) e
      é consumível pela fase seguinte.
- [ ] Palavras duplicadas na janela de overlap não aparecem duas vezes nos
      candidatos.
- [ ] Tempos são globais (batem com `manifest.json`) e ordenados.
- [ ] Com MAI+Scribe, divergência de diarização marca `speakerAgreement:false`
      e gera warning sem quebrar.
- [ ] Com apenas 2 modelos (1 deles sem diarização), ainda gera turnos e
      candidatos com warnings claros.
- [ ] Turnos com `words` ausentes usam `segments` como fallback.
- [ ] `alignment.json` é determinístico para o mesmo input.
- [ ] `npm test` passa com fixtures offline.

## O que foi entregue

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**

## O que aprendemos

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**
