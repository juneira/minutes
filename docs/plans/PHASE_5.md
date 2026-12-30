# Fase 5 — Vínculo global por voz: embeddings, clusters e galeria

- **Status**: ⬜ pendente (não iniciada)
- **Depende de**: Fase 4
- **Referências**: `docs/spec.md` §3.1, §4.5, §5.4, §9, §10;
  `architecture.md` §8, §12

## O que queríamos entregar

Identidade global de falantes com biometria local (sem enviar voz a terceiros)
e galeria persistente em `persons/`:

- **Spike/decisão do modelo local**: escolher e instalar a stack de embedding
  ONNX (`onnxruntime-node` ou `sherpa-onnx`) e um modelo ECAPA-TDNN/WeSpeaker;
  documentar no `PHASE_5.md` (em “O que aprendemos”) o modelo, tamanho, licença
  e latência medida em CPU; `minutes doctor` passa a checar modelo/arquivo.
- Módulo `src/voice/embeddings.ts`:
  - extrai áudio 16 kHz mono dos turnos/subsegmentos (1,5–10 s, sem
    sobreposição, VAD);
  - calcula embeddings normalizados (float32) com `model`+`dim`;
  - cacheia em `derived/speakers/embeddings.json`;
  - regras de qualidade (turno mínimo, sem fala sobreposta, duração/energia).
- Módulo de clusterização global (`src/voice/cluster.ts`): agglomerative/
  spectral por cosseno (threshold default 0,70); clusters `c_01..c_N`
  independentes de chunk/modelo; fallback determinístico para turnos sem
  embedding; ordenação por primeira aparição → `Person N`.
- Módulo de galeria (`src/persons/`):
  - leitura de `persons/<Pessoa>/person.json` e `voiceprints.json`
    (compatibilidade estrita `model`+`dim`);
  - matching cluster × pessoa (cosseno contra samples/centróide), `score`,
    `margin`, decisões `auto`/`gray`/`none` com thresholds configuráveis
    (`HIGH`, `GRAY`, `MARGIN`);
  - escrita atômica de `persons/<Pessoa>/voiceprints.json` (samples
    deduplicados cosseno > 0,98, limite configurável, centróide recalculado);
  - CLI de pessoas: `minutes persons list`, `minutes persons show <Pasta>`,
    `minutes persons enroll <meetingId> <clusterId> <Pasta>` (cadastro manual
    para teste/backfill), `minutes persons forget <Pasta>`;
  - normalização de nome para pasta (`João da Silva` → `Joao_Da_Silva`,
    colisão com pasta/alias existente não duplica).
- Comando `minutes link <meetingId> [--force]` (fase `link` da pipeline):
  - gere `derived/speakers/embeddings.json`, `clusters.json`,
    `gallery_match.json`; atualiza `alignment.json` com `clusterId` por turno;
  - atualiza `MeetingDoc.link`; rerun idempotente;
  - modo `MINUTES_VOICEPRINT_MODE=off`: fallback de stitching por overlap
    (spec §5.3 item 3) e `gallery_match` vazio.
- Testes: cosseno, clusterização (2 e 3 falantes), thresholds/margem, conflito
  de homônimo (dois candidatos próximos), compatibilidade model/dim, escrita
  idempotente de voiceprints, modo off.

## Entregáveis

- `src/voice/embeddings.ts`, `src/voice/cluster.ts`, `src/voice/gallery.ts`
- `src/persons/persons.ts`, `src/persons/voiceprints.ts`
- `src/link.ts`
- `src/cli.ts` (`link`, `persons list/show/enroll/forget`)
- `test/fixtures/voice/*`, `test/voice.test.ts`, `test/persons.test.ts`,
  `test/link.test.ts`

## Como testar via CLI

```bash
# 1) checar dependências/modelo de embedding
npm run minutes -- doctor
# deve reportar embedding model OK (ou aviso se MINUTES_VOICEPRINT_MODE=off)

# 2) rodar o link em uma reunião já transcrita/alinhada (Fases 3–4)
npm run minutes -- link 2026_12_30_<hash>
# esperado: derived/speakers/{embeddings,clusters,gallery_match}.json
npm run minutes -- show 2026_12_30_<hash> --format clusters --json
# deve listar clusters (c_01...), turnos, duração e match (gallery vazia -> none)

# 3) cadastrar manualmente um cluster em uma pessoa para testar a galeria
npm run minutes -- persons enroll 2026_12_30_<hash> c_01 Marcelo_Marcinio_Pereira_Junior
# cria persons/Marcelo_Marcinio_Pereira_Junior/person.json + voiceprints.json
npm run minutes -- persons show Marcelo_Marcinio_Pereira_Junior
# mostra displayName, samples (model/dim/meeting/turno), centróide resumido

# 4) reconhecer em outro áudio/reunião (mesma voz)
# ingerir + prepare + transcribe (fake/real) + align + link no segundo áudio
npm run minutes -- link <meetingId-2>
# esperado: gallery_match auto para o cluster compatível (score/margem acima dos
# thresholds); `minutes show ... --format clusters --json` mostra a decisão

# 5) privacidade
npm run minutes -- persons forget Marcelo_Marcinio_Pereira_Junior
npm run minutes -- link <meetingId-2> --force
# esperado: voz deixa de ser reconhecida (none)

# 6) fallback sem biometria
MINUTES_VOICEPRINT_MODE=off npm run minutes -- link <meetingId-2> --force
# gallery_match vazio, clusters por overlap/fallback com warnings

# 7) testes
npm test
```

## Critérios de aceite

- [ ] `MINUTES_VOICEPRINT_MODE=off` funciona sem carregar o modelo ONNX.
- [ ] `link` produz embeddings.json, clusters.json e gallery_match.json no
      formato do spec, com tempos/IDs coerentes.
- [ ] Dois falantes distintos no áudio geram 2 clusters; a mesma voz em chunks
      diferentes cai no mesmo cluster.
- [ ] `persons enroll` cria `person.json` + `voiceprints.json` com metadados de
      proveniência; `persons list/show` exibem o esperado.
- [ ] `link` em reunião com voz semelhante à cadastrada retorna `auto` quando
      score ≥ HIGH e margem ≥ MARGIN; `gray` na zona intermediária; `none`
      quando não há match (testes com fixtures/embeddings controlados).
- [ ] Dois candidatos próximos (margem pequena) **não** viram `auto`.
- [ ] Vetor de modelo/dimensão incompatível é ignorado (warning), nunca
      comparado.
- [ ] `persons forget` remove os voiceprints e o link seguinte não reconhece.
- [ ] Rerun de `link`/enroll é idempotente (não duplica samples).
- [ ] Vetores não aparecem em stdout/logs nem em chamadas ao OpenRouter.
- [ ] `npm test` passa offline (fixtures de embedding).

## O que foi entregue

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**

## O que aprendemos

> Preencher ao concluir a fase (incluir: modelo ONNX escolhido, licença,
> tamanho, latência CPU, thresholds observados em áudio real, limitações).
> **Atualmente: nada — fase não iniciada.**
