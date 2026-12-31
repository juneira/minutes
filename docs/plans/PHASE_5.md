# Fase 5 — Vínculo global por voz: embeddings, clusters e galeria

- **Status**: ✅ concluída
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

- [x] `MINUTES_VOICEPRINT_MODE=off` funciona sem carregar o modelo ONNX.
- [x] `link` produz `embeddings.json`, `clusters.json` e `gallery_match.json`
      no formato do spec, com tempos/IDs coerentes.
- [x] Dois falantes distintos no áudio geram 2 clusters; a mesma voz em cada
      cluster cai no mesmo cluster.
- [x] `persons enroll` cria `person.json` + `voiceprints.json` com metadados de
      proveniência (`0600`); `persons list/show` exibem o esperado sem vetores.
- [x] `link` em reunião com voz semelhante à cadastrada retorna `auto` quando
      score ≥ HIGH e margem ≥ MARGIN; `gray` na zona intermediária; `none`
      quando não há match (testes com fixtures/embeddings controlados).
- [x] Dois candidatos próximos (margem pequena) **não** viram `auto`.
- [x] Vetor de modelo/dimensão incompatível é ignorado (warning), nunca
      comparado.
- [x] `persons forget` remove os voiceprints e o link seguinte não reconhece.
- [x] Rerun de `link`/enroll é idempotente (não duplica samples; cache de
      embeddings reutilizado sem chamar o modelo).
- [x] Vetores não aparecem em stdout/logs (`clusters.json`/gallery sem
      centróides; `persons show` sem vectors) nem em chamadas ao OpenRouter.
- [x] `npm test` passa offline (89 testes com fixtures de embedding).

## O que foi entregue

- `src/voice/math.ts`: normalização L2, cosseno e centróide ponderado.
- `src/voice/embeddings.ts`: `EmbeddingProvider`, provider ONNX local
  (`onnxruntime-node` + modelo ECAPA-TDNN 192d), extração PCM 16 kHz mono via
  `ffmpeg` (`extractPcmFloat32`), subsegmentos de 1,5–10 s, filtro de
  energia/duração, `quality` e arquivo `derived/speakers/embeddings.json`.
- `src/voice/cluster.ts`: clusterização aglomerativa determinística por
  cosseno (threshold configurável), atribuição de turnos, fallback para turnos
  sem embedding e `clusterTurnsFallback` (stitching por overlap de chunks com
  matching máximo, mínimo 1 s e dominância >= 50%) para `MINUTES_VOICEPRINT_MODE=off`.
- `src/voice/gallery.ts`: leitura da galeria `persons/*/voiceprints.json` com
  compatibilidade estrita `model`+`dim` (incompatíveis ignorados com warning),
  score máximo entre centróide×centróide e melhor sample×melhor sample, margem
  sobre o 2º melhor e decisões `auto`/`gray`/`none`.
- `src/persons/voiceprints.ts`: modelo/samples/centróide, `vp_<hash>`
  determinístico, dedupe cosseno > 0,98, limite por pessoa, prioridade por
  duração×qualidade, escrita atômica `0600`, leitura tolerante/recalcula
  centróide ausente.
- `src/persons/persons.ts`: normalização de nome para pasta
  (`João da Silva` → `Joao_Da_Silva`), busca por displayName/aliases sem
  duplicar, `listPersons`, `getPersonDetails`, `ensurePerson`,
  `forgetPerson` (remove voiceprints e opcionalmente pasta).
- `src/persons/enroll.ts`: cadastro manual de cluster em pessoa via
  `embeddings.json` + `clusters.json`, idempotente.
- `src/link.ts`: `linkMeeting` grava `derived/speakers/{embeddings,clusters,gallery_match}.json`,
  atualiza `alignment.json` com `clusterId` por turno, funde clusters `auto`
  da mesma pessoa quando similares, atualiza `MeetingDoc.link`/status
  `merging`, com cache/idempotência e fallback `off`/`fallback`.
- `src/config.ts`, `src/doctor.ts`, `.env.example`: `MINUTES_EMBEDDING_MODEL_PATH`
  (default `models/ecapa-tdnn.onnx`) e check `embedding_model` no doctor.
- `src/cli.ts`: `link <id> [--force]`, `persons list/show/enroll/forget`,
  `show <id> --format clusters [--json]`.
- `package.json`: dependência `onnxruntime-node`.
- Testes/fixtures: `test/voice.test.ts`, `test/persons.test.ts`,
  `test/link.test.ts`, `test/fixtures/voice/synthetic-embeddings.json` (89
  testes no total).
- Verificado com o fixture real (`meetings/2026_12_22_1d116e11`, 5 turnos):
  com `MINUTES_CLUSTER_COSINE_THRESHOLD=0.45`, `link --force` gerou 2 clusters
  (`c_01` Marcelo = t0001/t0003/t0005; `c_02` Ana Júlia = t0002/t0004),
  `confidence: high`, 0 warnings; `doctor` passou 8/8 com o modelo presente.

## O que aprendemos

- **Modelo escolhido**: ECAPA-TDNN ONNX de `pranjal-pravesh/ecapa_tdnn_onnx`
  (HuggingFace, licença MIT, 81 MB, input raw waveform mono 16 kHz float32
  `[1, N]`, output `[1, 1, 192]`), salvo localmente em
  `models/ecapa-tdnn.onnx` (gitignored; caminho configurável por
  `MINUTES_EMBEDDING_MODEL_PATH`). Latência medida em CPU neste ambiente:
  carga da sessão ONNX ~238 ms; inferência ~81 ms em média por turno de
  2,5–4,4 s (44–118 ms).
- **Calibração nos thresholds**: neste modelo/áudio, o mesmo falante ficou em
  cosseno ~0,54–0,66 e falantes diferentes em ~0,07–0,18. Os defaults do spec
  (`CLUSTER=0.70`, `HIGH=0.75`, `GRAY=0.60`) são conservadores demais para
  esse modelo; para o fixture real usei
  `MINUTES_CLUSTER_COSINE_THRESHOLD=0.45` (sugestão local: HIGH≈0.50,
  GRAY≈0.35, MARGIN≈0.15) mantendo os defaults do spec para compatibilidade
  até calibrar com mais reuniões douradas.
- O modelo aceita waveform 16 kHz já normalizado e é invariante a escala
  (testamos ×1/×10/×100), então a normalização fica só no volume/energia e L2
  do embedding; os embeddings extraídos de turnos de 1,5–10 s são gravados em
  `embeddings.json` (nunca em stdout/logs).
- Para não carregar ONNX quando `MINUTES_VOICEPRINT_MODE=off`, o provider é
  criado sob demanda (dynamic `import("onnxruntime-node")`) e o link usa o
  fallback de stitching por overlap de chunks/diarização.
- `clusters.json` e `gallery_match.json` deliberadamente omitem centróides e
  vetores; `persons show` também nunca imprime vetores, atendendo à regra de
  privacidade/LGPD. A voz continua só em `embeddings.json` local e
  `persons/*/voiceprints.json` com permissão `0600`.
- O `.gitignore` precisou ancorar `/persons/`, `/models/`, `/data/` etc. na
  raiz para não ignorar `src/persons/` (o padrão antigo `persons/` ignorava
  qualquer diretório com esse nome).
