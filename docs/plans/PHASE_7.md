# Fase 7 — Identificação verbal, cadastro de pessoas e voiceprints

- **Status**: ⬜ pendente (não iniciada)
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

- [ ] `identify --fake` roda offline e gera `speaker_map.json` válido.
- [ ] Cluster com `gallery_match auto` é nomeado sem exigir apresentação nem
      corte de clipe; evidência `voiceprint_gallery` registrada.
- [ ] Pessoa nova com evidência forte: pasta criada em `persons/` com
      `person.json` (`createdBy: "auto"`, `sourceMeetingId`) e
      `voiceprints.json` com ≥ 1 sample e centróide.
- [ ] Reunião seguinte com a mesma voz (sem apresentação) recebe o nome via
      `voiceprint` (teste com fixtures de áudio/embeddings controlados).
- [ ] Nome normalizado que colide com pasta/alias existente **não** cria pasta
      duplicada.
- [ ] Pessoa existente sem voiceprint ganha galeria; com voiceprint compatível
      ganha sample; com voz divergente (provável homônimo) não anexa e marca
      conflito/`needs_review`.
- [ ] Evidência fraca/ambígua não cria pessoa; mantém `[Person N]` e preenche
      `unmatchedNames`.
- [ ] Rerun de `identify` não duplica samples/pastas nem reenvia clipes em
      cache.
- [ ] `speakers set` funciona e, por default, cadastra voiceprint do cluster
      (respeitando `--no-enroll`).
- [ ] Agente nunca recebe vetores de embedding; só IDs/scores/transcript.
- [ ] `npm test` passa offline.

## O que foi entregue

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**

## O que aprendemos

> Preencher ao concluir a fase (incluir: qualidade das âncoras verbais, taxa de
> acerto de criação automática, casos de homônimo, ajustes de prompt/keyterms).
> **Atualmente: nada — fase não iniciada.**
