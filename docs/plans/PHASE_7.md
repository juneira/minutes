# Fase 7 — Identificação verbal, cadastro de pessoas e voiceprints

- **Status**: ✅ concluída
- **Depende de**: Fase 6 (merged) e Fase 5 (clusters/galeria)
- **Referências**: `docs/spec.md` §3.1, §4.3, §4.5, §5.6, §6;
  `architecture.md` §5, §9, §12

## O que queríamos entregar

Completar a identidade dos falantes que a galeria não resolveu (`gray`/`none`)
usando evidência verbal e **cadastrar automaticamente pessoas novas em
`persons/` com voiceprint**, para que reuniões futuras reconheçam a voz sem
nova apresentação:

- Modelo de chat validado para `MINUTES_CHAT_MODEL_IDENTIFY` (tool calling).
- Agente `agents.identify` (conversa-filha com ownership da pipeline), com
  ferramentas (`replay: "safe"` onde idempotente):
  - `get_speaker_clusters()` — clusters/`Person N` + `gallery_match` (sem
    vetores);
  - `list_persons({ query? })` — pastas, displayName, aliases, se têm
    voiceprint;
  - `search_transcript({ query?, speaker?, fromS?, toS? })`;
  - `cut_clip({ startS, endS, padS? })` — ffmpeg, clipe ≤ 60 s, `clipId`
    determinístico, cache em `derived/speakers/clips/`;
  - `transcribe_clip({ clipId, model?, language?, keyterms? })` — STT via
    OpenRouter (default Scribe v2) com `keyterms` dos nomes/aliases e cache;
  - `create_person({ displayName, aliases?, evidence })` — cria pasta
    normalizada + `person.json` (`createdBy: "auto"`), sem duplicar nome/alias
    existente;
  - `enroll_voiceprint({ personFolder, clusterId, turnIds? })` — extrai samples
    limpos do cluster, deduplica (cosseno > 0,98), respeita limite por pessoa,
    grava `voiceprints.json` atomicamente, recalcula centróide;
  - `save_speaker_map({ speakers[], unmatchedNames[], notes[] })` — valida
    schema e grava `speaker_map.json`.
- Fluxo do comando `minutes identify <meetingId> [--fake]`:
  - clusters `auto` da galeria entram direto no `speaker_map` com evidência
    `voiceprint_gallery` (`matchedBy: "voiceprint"`) — **sem exigir nova
    apresentação/clipe**; só investiga se o texto contradizer o nome;
  - clusters `gray`/`none`: busca pistas verbais (prioriza primeiros minutos),
    corta clipe, re-transcreve com `keyterms`, casa nome com `persons/` ou cria
    pessoa nova com evidência forte e faz `enroll_voiceprint`;
  - evidência fraca/ambígua não cria pessoa: mantém `[Person N]` e registra em
    `unmatchedNames`/notas;
  - depois de cadastrar/enriquecer galeria, re-executa match determinístico dos
    clusters restantes da reunião (pode fundir outro cluster da mesma pessoa);
  - grava `speaker_map.json`, atualiza `MeetingDoc.speakerMap` (identified,
    unidentified, createdPersons, enrolled, unmatchedNames); rerun idempotente.
- Revisão humana:
  - `minutes speakers list <meetingId>` — clusters, match, evidências;
  - `minutes speakers set <meetingId> "Person N" <Pessoa_Folder> [--no-enroll]`
    — atualiza mapa, cadastra voiceprint do cluster (se aplicável), re-match e
    re-run das fases seguintes;
  - `minutes show <meetingId> --format speakers --json`.
- Testes: criação/enrollment idempotente, colisão de nome normalizado, alias,
  pessoa existente sem/com voiceprint, homônimo (voz divergente → conflito),
  zona cinzenta, evidência fraca, `--fake` offline.

## Entregáveis

- `src/agents/identify.ts` + tools em `src/agents/tools/*` + `src/prompts/identify.v1.md`
- `src/identify.ts`, `src/persons/normalize.ts` (reaproveitado da Fase 5)
- `src/cli.ts` (`identify`, `speakers list`, `speakers set`)
- `test/identify.test.ts`, `test/fixtures/identify/*`

## Como testar via CLI

```bash
# === Reunião 1: pessoa nova se apresenta ===
npm run minutes -- ingest /tmp/reuniao1.mp3 --date 2026-12-30
npm run minutes -- prepare <id1> && npm run minutes -- transcribe <id1> --fake
npm run minutes -- align <id1> && npm run minutes -- link <id1>
npm run minutes -- merge <id1> --fake
npm run minutes -- identify <id1> --fake   # ou real, com modelo configurado

npm run minutes -- show <id1> --format speakers --json
# esperado: Person N identificado com evidência verbal (quote, tempo, clipId),
# createdPersons inclui a pasta criada, matchedBy = verbal_evidence

npm run minutes -- persons list
npm run minutes -- persons show <Pessoa_Criada>
# esperado: pasta persons/<Pessoa>/ com person.json (createdBy auto) e
# voiceprints.json com samples do cluster

# === Reunião 2: mesma voz, SEM se apresentar ===
npm run minutes -- ingest /tmp/reuniao2.mp3 --date 2027-01-05
npm run minutes -- prepare <id2> && npm run minutes -- transcribe <id2> --fake
npm run minutes -- align <id2> && npm run minutes -- link <id2>
npm run minutes -- merge <id2> --fake
npm run minutes -- identify <id2> --fake
npm run minutes -- show <id2> --format speakers --json
# esperado: match auto no link (score/margem) e speaker_map com
# matchedBy = voiceprint; identify NÃO deve ter cortado clipe/apresentação
# para esse cluster

# === Revisão humana de um cluster não identificado ===
npm run minutes -- speakers list <id2>
npm run minutes -- speakers set <id2> "Person 2" Outra_Pessoa
# atualiza speaker_map, cria voiceprint do cluster e re-liga os restantes

# === Testes offline ===
npm test
```

## Critérios de aceite

- [x] `identify --fake` roda offline e gera `speaker_map.json` válido.
- [x] Cluster com `gallery_match auto` é nomeado sem exigir apresentação nem
      corte de clipe; evidência `voiceprint_gallery` registrada.
- [x] Pessoa nova com evidência forte: pasta criada em `persons/` com
      `person.json` (`createdBy: "auto"`, `sourceMeetingId`) e
      `voiceprints.json` com ≥ 1 sample e centróide.
- [x] Reunião seguinte com a mesma voz (sem apresentação) recebe o nome via
      `voiceprint` (testes com fixtures controlados; validação real em
      `test_meeting_2` com Marcelo/Ana).
- [x] Nome normalizado que colide com pasta/alias existente **não** cria pasta
      duplicada.
- [x] Pessoa existente sem voiceprint ganha galeria; com voiceprint compatível
      ganha sample; com voz divergente (provável homônimo) não anexa e marca
      conflito/`needs_review`.
- [x] Evidência fraca/ambígua não cria pessoa; mantém `[Person N]` e preenche
      `unmatchedNames`.
- [x] Rerun de `identify` não duplica samples/pastas nem reenvia clipes em
      cache.
- [x] `speakers set` funciona e, por default, cadastra voiceprint do cluster
      (respeitando `--no-enroll`).
- [x] Agente nunca recebe vetores de embedding; só IDs/scores/transcript.
- [x] `npm test` passa offline (124 testes).

## O que foi entregue

- `src/speakers/speaker-map.ts`: tipos `speaker_map.json` (spec §4.3),
  validação de schema, parse de linhas `[HH:MM:SS] [Person N]: texto` e
  timestamps.
- `src/speakers/clips.ts`: `cutClipForMeeting` (clip determinístico
  `clip_<hash>`, cache `derived/speakers/clips/`, `clips.json`, limite 60 s,
  ffmpeg MP3 48k) e `transcribeClipForMeeting` (STT OpenRouter default Scribe
  v2 com `keyterms`, cache `clip_<hash>.<modelo>.json` por `(clipSha, model,
  params)`, leitura de `usage.cost`/`generationId`).
- `src/agents/identify.ts` + `src/prompts/identify.v1.md`: extensão
  `minutes.identify` com ferramentas `get_speaker_clusters` (sem vetores),
  `list_persons`, `search_transcript`, `cut_clip`, `transcribe_clip`,
  `create_person` (guardrails de evidência forte e nome completo ≥ 2 palavras),
  `enroll_voiceprint` (source `cluster_enrollment`, idempotente) e
  `save_speaker_map` (validação de schema/duplicatas, escrita atômica).
- `src/identify.ts`: `identifyMeeting` com:
  - entradas `auto` da galeria preservadas com evidência `voiceprint_gallery`;
  - modo `--fake`: heurística lexical offline de apresentações
    (“meu nome é…”, “me chamo…”, “eu sou…”, “aqui é…”), criação de clipe de
    evidência, criação automática de pessoa completa, enrollment e conflitos;
  - modo real: agente `MINUTES_CHAT_MODEL_IDENTIFY` em conversa-filha com
    ownership da pipeline, prompt/tools, agente nunca recebe vetores;
  - detecção de colisão por pasta/alias sem duplicar; pessoa sem voiceprint
    ganha galeria; pessoa com voiceprint compatível ganha sample; voz divergente
    (provável homônimo) não anexa sample e marca `needs_review`/nota;
    evidência fraca/ambígua mantém `[Person N]` e preenche `unmatchedNames`;
  - re-match determinístico dos clusters restantes contra a galeria atualizada;
  - atualização de `MeetingDoc.speakerMap`/status `replacing`/`needs_review`,
    custo (STT + merge agent + identify agent) e idempotência por `inputHash`
    (com versão do prompt/modo/modelo).
  - `setSpeakerInMeeting` para revisão humana (`speakers set`, `--no-enroll`).
- `src/persons/enroll.ts`: opções `source`/`turnIds` reutilizadas pelo agente e
  pelo `speakers set`.
- `src/cli.ts`: `identify <meetingId> [--fake]`, `speakers list <meetingId>
  [--json]`, `speakers set <meetingId> "Person N" <Pasta> [--no-enroll]`,
  `show <meetingId> --format speakers [--json]`.
- `src/config.ts`, `.env.example`, `src/doctor.ts`: default
  `MINUTES_CHAT_MODEL_IDENTIFY=deepseek/deepseek-v4.1-flash-1214` e check
  `chat_model_identify` no catálogo OpenRouter.
- `package.json`: build copia `src/prompts` para `dist/prompts` de forma limpa.
- Testes: `test/identify.test.ts` (124 testes no total) cobrindo auto
  voiceprint, criação/enrollment novo, evidência fraca, colisão/alias,
  homônimo, pessoa compatível, clipes/STT cache, tools/guardrails, CLI
  identify/speakers/show e `--no-enroll`.
- Validado no áudio real `test_meeting_2`: `identify` real (sem precisar de
  agente pois ambos clusters eram `auto`) criou `speaker_map.json` com
  Marcelo/Ana `matchedBy=voiceprint`, sem clipes; status `replacing`.
- Validado também o agente real DeepSeek de identify em reunião sintética sem
  evidência verbal: ele chamou `get_speaker_clusters`/`search_transcript`/
  `save_speaker_map` e manteve o cluster como não identificado com notas
  auditadas.

## O que aprendemos

- O caminho `auto` da galeria deve ser **totalmente determinístico no host**;
  o agente de identify só recebe clusters `gray`/`none` e nunca vetores. No
  `test_meeting_2`, Marcelo e Ana já resolveram por `voiceprint` e o agente nem
  precisou rodar.
- Para `--fake` offline, uma heurística lexical de apresentações + criação
  determinística de clipes permite exercitar todo o fluxo (criar pessoa,
  enrollment, colisão, homônimo, evidência fraca) sem LLM nem STT.
- Homônimo é detectado comparando o centróide/vetores do cluster contra a
  galeria da pessoa existente: se score < `MINUTES_VOICEPRINT_MATCH_GRAY`, não
  anexa sample, mantém `personFolder: null`, adiciona nota/`unmatchedNames` e
  marca `needs_review`.
- `create_person` tem guardrail duplo: exige evidência com citação e nome
  completo (≥ 2 palavras) para criação automática; nome existente/alias apenas
  reutiliza a pasta.
- Decisões de identify são cacheadas por `inputHash` (alignment + clusters +
  transcript + modo/modelo + `identify.v1`), então rerun não recria pastas,
  não duplica samples e não regrava clipes.
- O build precisou limpar/copiar `dist/prompts` (`rm -rf` antes de `cp -R`);
  sem isso, prompts novos (identify) ficavam aninhados em `dist/prompts/prompts`
  e o CLI compilado não os encontrava.
