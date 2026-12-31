# Plano de Implementação — `minutes`

Plano incremental para construir o sistema descrito em [`spec.md`](spec.md) e
[`../architecture.md`](../architecture.md). Cada fase termina com um
**entregável executável e testável via CLI** (`minutes ...`).

## Estado atual

| Campo | Valor |
| --- | --- |
| **Fase atual** | **Fase 8 — Substituição de rótulos, finalização e operação completa** |
| **Status** | ⬜ pendente |
| **Último entregável testável** | Fase 7: `minutes identify <id> [--fake]`, `speakers list/set` + `speaker_map.json`/persons/voiceprints |
| **Próximo passo** | executar a Fase 8 (`docs/plans/PHASE_8.md`) |

> **Ao concluir cada fase**, atualizar:
> 1. este bloco “Estado atual” (fase e status);
> 2. a tabela “Fases” abaixo (status e link);
> 3. o arquivo `docs/plans/PHASE_X.md` da fase concluída, preenchendo
>    **O que foi entregue** e **O que aprendemos**, e marcando os critérios de
>    aceite.

Legenda de status: ⬜ pendente · 🟨 em andamento · ✅ concluída · ⛔ bloqueada.

## Convenções

- **CLI**: binário `minutes`, executável em desenvolvimento com
  `npm run minutes -- <comando>` (e `npm link`/`bin` no `package.json`).
- **Linguagem/runtime**: TypeScript em Node.js `>= 22.19` (ambiente atual
  Node 24). Build com `tsc`; execução de dev com `tsx` (ou TypeScript nativo do
  Node, a decidir na Fase 0). Testes com `vitest`.
- **Storage durável**: SQLite em `data/minutes.sqlite` via
  `openNodeSqliteStorage()`; um único processo escritor (lockfile).
- **Fixtures/modos fake**: para testar sem gastar créditos ou sem depender de
  rede, cada fase que chama OpenRouter deve oferecer um modo determinístico
  (`--fake`/`MINUTES_FAKE=...` ou fixtures em `test/fixtures/`), além do modo
  real.
- **Definição de pronto (DoD) de cada fase**:
  - [ ] implementação dos entregáveis;
  - [ ] `npm test` verde (unitários/integração da fase);
  - [ ] roteiro de teste manual via CLI do `PHASE_X.md` executado com sucesso;
  - [ ] seções “O que foi entregue” e “O que aprendemos” preenchidas no
        `PHASE_X.md`;
  - [ ] status atualizado neste `PLAN.md`.
- **Documentação viva**: decisões novas que mudem comportamento devem ser
  refletidas em `docs/spec.md` e `architecture.md`.

## Fases

| Fase | Objetivo | Entregável testável via CLI | Status | Doc |
| --- | --- | --- | --- | --- |
| **0** | Fundação do projeto, CLI, config e diagnóstico do ambiente | `minutes doctor` e `minutes --help` | ✅ concluída | [PHASE_0.md](plans/PHASE_0.md) |
| **1** | Ingestão idempotente de áudio e estado durável em SQLite | `minutes ingest <audio>`, `minutes status [id]`, `minutes show <id>` | ✅ concluída | [PHASE_1.md](plans/PHASE_1.md) |
| **2** | Preparação de áudio: probe, normalização e plano de chunks | `minutes prepare <id>` + inspeção de `manifest.json`/`chunks/` | ✅ concluída | [PHASE_2.md](plans/PHASE_2.md) |
| **3** | Transcrição via OpenRouter (MAI + Scribe), com cache | `minutes transcribe <id>` (e `--fake`) + artefatos em `transcriptions/` | ✅ concluída | [PHASE_3.md](plans/PHASE_3.md) |
| **4** | Alinhamento determinístico: tempos globais, turnos e candidatos | `minutes align <id>` + `derived/alignment.json` | ✅ concluída | [PHASE_4.md](plans/PHASE_4.md) |
| **5** | Vínculo global de falantes: embeddings locais, clusters e galeria `persons/` | `minutes link <id>`, `minutes persons list/show/enroll` | ✅ concluída | [PHASE_5.md](plans/PHASE_5.md) |
| **6** | Merge/consenso (pré-classificação + agente) com `[não entendido]` | `minutes merge <id>` + `transcript.merged.md`/`merge_report.json` | ✅ concluída | [PHASE_6.md](plans/PHASE_6.md) |
| **7** | Identificação verbal, cadastro automático em `persons/` e voiceprints | `minutes identify <id>`, `minutes speakers set/show` | ✅ concluída | [PHASE_7.md](plans/PHASE_7.md) |
| **8** | Substituição de rótulos, finalização e operação completa (run/retry/recuperação) | `minutes replace <id>`, `minutes run <id>`, `minutes ingest --wait` | ⬜ pendente | [PHASE_8.md](plans/PHASE_8.md) |

## Ordem e dependências

```text
Fase 0 (base/CLI)
  └─ Fase 1 (ingest + SQLite)
       └─ Fase 2 (prepare/chunks)
            └─ Fase 3 (transcribe 2 modelos)
                 └─ Fase 4 (align)
                      └─ Fase 5 (link/embeddings/galeria)
                           ├─ Fase 6 (merge/consenso)
                           │    └─ Fase 7 (identify + persons/voiceprints)
                           │         └─ Fase 8 (replace/finalize/run)
                           └─ (Fase 7 também usa a galeria da Fase 5)
```

- As fases 0–5 não precisam de agente de chat (só código local + STT na Fase
  3). Os modelos de chat (`MINUTES_CHAT_MODEL_MERGE/IDENTIFY/REPLACE`) são
  validados na Fase 6 e reutilizados nas fases 7–8.
- O modelo local de embedding (ONNX ECAPA-TDNN/WeSpeaker) e os thresholds são
  escolhidos/calibrados na Fase 5; até lá `minutes doctor` não exige o modelo.
- A Fase 8 fecha o fluxo ponta a ponta do `spec.md`; depois dela, itens opcionais
  (relink retroativo, intake HTTP, revisão web) podem virar fases 9+.

## Estratégia de testes por fase

| Fase | Testes automatizados | Teste manual via CLI |
| --- | --- | --- |
| 0 | config/doctor com env válido/inválido | `minutes doctor` em ambiente real e com chave ausente |
| 1 | hash/nome de pasta, idempotência, doc persistido/reaberto | ingerir o mesmo áudio duas vezes |
| 2 | plano de chunks (limites, silêncio, overlap), dedupe | `prepare` em áudio curto e longo (> 100 s) |
| 3 | cliente STT fake/fixtures, timeout/split, cache, degradação | `transcribe --fake` e depois real em áudio curto |
| 4 | tempos globais, dedupe overlap, turnos, candidatos | `align` e inspeção do JSON |
| 5 | cosseno, clusterização, thresholds/margem, voiceprints | `link` + `persons enroll` + `link` em segundo áudio |
| 6 | similaridade/maioria, guardrails, fallback, schema | `merge --fake` com divergência e real em áudio curto |
| 7 | create/enroll idempotente, colisão de nomes, zona cinzenta | reunião 1 com apresentação → reunião 2 sem apresentação |
| 8 | invariância do replace, crash/restart, run/retry | `ingest --wait` ponta a ponta e matar/retomar processo |

## Riscos transversais (acompanhar no PHASE_X.md)

- **Custo/crédito OpenRouter**: fases 3, 6 e 7 gastam créditos no modo real;
  sempre validar primeiro com `--fake`/fixtures e usar áudios curtos.
- **Timeout de 60 s do STT**: chunk ≤ 90 s + split automático (Fase 2–3).
- **Qualidade dos embeddings e thresholds**: calibrar com áudio real na Fase 5;
  sem calibração confiável, manter `VOICEPRINT_MODE=off` (fallback) até ajustar.
- **Biometria/LGPD**: voiceprints locais, `0600`, `persons forget` (Fases 5/8).
- **Durabilidade**: testar crash/restart em todas as fases com tarefa durável
  (a partir da Fase 1/3); nenhuma fase deve “passar” sem teste de reabertura do
  Harness quando aplicável.
- **Escopo**: cada fase entrega somente o necessário para o teste de CLI
  descrito; itens opcionais (listen_clip, intake HTTP, relink retroativo) ficam
  fora do MVP.
