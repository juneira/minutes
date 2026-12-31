# AGENTS.md — Guia para agentes de código

Este repositório implementa o sistema **`minutes`**: pipeline durável para
transformar áudios de reunião em transcrições consolidadas e nomeadas, usando
OpenRouter (STT + chat), `pi-durable` + SQLite e embeddings de voz locais.

## Documentos de referência (fonte de verdade)

Leia antes de implementar qualquer fase, nesta ordem:

1. **`docs/spec.md`** — especificação funcional e técnica (requisitos,
   estrutura de pastas, modelo de dados, pipeline, contratos dos agentes,
   ferramentas, limites/custos, segurança/LGPD, testes e critérios de aceite).
2. **`architecture.md`** — arquitetura em diagramas Mermaid (componentes,
   filesystem, estados, sequências de transcrição/link/agentes, árvore de
   tarefas/conversas do `pi-durable`, consenso, clusterização de falantes,
   identificação, ER, retomada de falhas e ciclo entre reuniões).
3. **`docs/PLAN.md`** — plano incremental e **estado atual** (em qual fase
   parou, status e próximo passo).
4. **`docs/plans/PHASE_X.md`** — detalhe da fase atual: o que se quer entregar,
   entregáveis, como testar via CLI, critérios de aceite, o que foi entregue e
   o que foi aprendido.

Se código e documento divergirem, **atualize o documento** (ou registre a
decisão no `PHASE_X.md` e reflita em `spec.md`/`architecture.md`) — não deixe a
documentação apodrecer.

## Objetivo do sistema (resumo)

Dado um áudio de reunião:

1. **Preparar** o áudio (ffprobe, normalização 16 kHz mono MP3, plano de chunks
   com overlap de 6 s, corte em silêncio, alvo ≤ 90 s).
2. **Transcrever** nos 2 modelos ativos via OpenRouter
   (`microsoft/mai-transcribe-2`, `elevenlabs/scribe-v2`), com `verbose_json` +
   timestamps de segmento/palavra, cache em disco e artefatos em
   `meetings/<YYYY_MM_DD_HASH>/transcriptions/`. (O Whisper
   `openai/whisper-large-v3-turbo` foi removido por baixa qualidade.)
3. **Alinhar** deterministicamente os tempos/turnos e gerar candidatos por
   turno/modelo (`alignment.json`).
4. **Vincular falantes globalmente** (`link`): embeddings de voz **locais**
   (ONNX ECAPA-TDNN/WeSpeaker), clusterização intra-reunião e match contra a
   galeria `persons/*/voiceprints.json`. Reconhece quem já foi ouvido antes,
   sem nova apresentação.
5. **Consolidar** com um agente de merge (apenas texto, sem áudio): acordo entre
   modelos vira texto final; divergência material vira `[não entendido]`.
6. **Identificar** falantes novos (`identify`): agente procura evidência verbal
   (apresentação, apresentação por terceiro, roll-call, tratamento direto),
   corta clipes com `ffmpeg`, re-transcreve com `keyterms` dos nomes/aliases de
   `persons/` e, com evidência forte, **cria pessoa em `persons/` e cadastra o
   voiceprint** para reuniões futuras.
7. **Substituir** `[Person N]` pelos nomes canônicos (`replace`), com guardrail
   determinístico de invariância (só rótulos identificados mudam).
8. **Finalizar** (`finalize`) com `transcript.merged.md`, `transcript.final.md`,
   `speaker_map.json`, `merge_report.json`, custo e status durável.

Toda a orquestração é durável via `@earendil-works/pi-durable` + SQLite: crash
no meio de uma fase retoma do último checkpoint sem duplicar chamadas/artefatos.

## Restrições importantes

- **Provedor de IA**: somente **OpenRouter** (`OPENROUTER_API_KEY`). Não adicionar
  chamadas diretas a OpenAI/Azure/ElevenLabs/Groq etc.
- **STT fora do `pi-ai`**: `pi-ai` só tipa modelos `chat`, `image` e
  `classifier`. Transcrição usa HTTP direto em
  `POST https://openrouter.ai/api/v1/audio/transcriptions`.
- **Agentes**: conversas do `pi-durable` com modelos de chat do OpenRouter via
  `pi-ai` (`openrouterProvider()`). IDs de modelos de chat vêm do `.env` e devem
  ser validados no catálogo antes do uso.
- **Embeddings de voz**: rodam **localmente** (ONNX, sem API externa). Vetores
  nunca saem da máquina, nunca vão para prompts/logs/OpenRouter.
- **Voiceprints são dados biométricos** (LGPD): ficam em
  `persons/<Pessoa>/voiceprints.json` com permissão `0600`; `persons forget`
  remove. Não commitar `persons/`, `meetings/`, `data/` nem `.env`.
- **Um único processo escritor** por `data/minutes.sqlite` (lockfile). Não abrir
  o mesmo storage em dois processos.
- **CLI**: binário `minutes` (em dev: `npm run minutes -- <cmd>`). Toda fase deve
  terminar com algo demonstrável via CLI.
- **Fixtures/fake**: fases que chamam OpenRouter (3, 6, 7, 8) precisam de modo
  `--fake`/fixtures para testes offline; testes reais de API devem ser opt-in.
- **Node.js**: `>= 22.19` (exigência do `pi-durable`). `ffmpeg`/`ffprobe`
  locais são dependência de runtime.

## Como funciona o PLAN

- `docs/PLAN.md` é o painel de controle: tabela das fases 0–8, status
  (`⬜ pendente · 🟨 em andamento · ✅ concluída · ⛔ bloqueada`), dependências,
  bloco **“Estado atual”** e convenções.
- `docs/plans/PHASE_X.md` descreve uma fase e deve conter sempre:
  - **O que queríamos entregar** (preenchido no planejamento);
  - **Entregáveis** e **Como testar via CLI** (comandos + resultado esperado);
  - **Critérios de aceite** (checkboxes);
  - **O que foi entregue** (preencher ao concluir);
  - **O que aprendemos** (preencher ao concluir).
- **Estado atual**: Fase 0 (Fundação e diagnóstico) — não iniciada. Antes de
  começar qualquer trabalho, confira o bloco “Estado atual” do `PLAN.md`.

### Ciclo de execução de uma fase

1. Ler `PLAN.md` e o `PHASE_X.md` da fase atual (e as seções do `spec.md`/
   `architecture.md` referenciadas nele).
2. Implementar apenas o escopo da fase, mantendo as fases anteriores verdes.
3. Escrever/rodar testes (`npm test`) — offline por padrão, fixtures/fake para
   OpenRouter.
4. Executar o roteiro **“Como testar via CLI”** do `PHASE_X.md` e confirmar os
   resultados.
5. Preencher no `PHASE_X.md`:
   - **O que foi entregue** (com caminhos de arquivos/comandos);
   - **O que aprendemos** (decisões, medições, limitações, surpresas);
   - marcar os critérios de aceite concluídos.
6. Atualizar `docs/PLAN.md`: status da fase (`✅`), bloco **“Estado atual”**
   (próxima fase como atual e status `⬜`), e a tabela.
7. Se a implementação mudou comportamento/contrato, atualizar `docs/spec.md` e
   `architecture.md` na mesma entrega.
8. Só então avançar para a fase seguinte.

### Ordem das fases

```text
0 Fundação/CLI (doctor)
→ 1 Ingestão + SQLite (ingest/status/show)
→ 2 Preparação de áudio/chunks (prepare)
→ 3 Transcrição 2 modelos (transcribe, --fake)
→ 4 Alinhamento (align)
→ 5 Link: embeddings/clusters/galeria (link, persons ...)
→ 6 Merge/consenso (merge, --fake)
→ 7 Identificação + cadastro persons/voiceprints (identify, speakers ...)
→ 8 Replace/finalize/run/retry/crash recovery (ponta a ponta)
```

As fases 0–5 não usam agente de chat; a Fase 3 é a primeira que pode gastar
créditos OpenRouter (STT) — sempre validar com `--fake`/fixtures antes. A Fase 5
introduz a dependência local de embedding (modelo ONNX + thresholds a calibrar).

## Convenções de código

- TypeScript em `src/`, testes em `test/` (Vitest), fixtures em `test/fixtures/`.
- Módulos sugeridos seguem o `PHASE_X.md` e o `spec.md`:
  `src/config.ts`, `src/cli.ts`, `src/paths.ts`, `src/durable/*`,
  `src/audio/*`, `src/stt/*`, `src/pipeline/*`, `src/voice/*`, `src/persons/*`,
  `src/agents/*`, `src/prompts/*`.
- Escritas de artefatos são atômicas (`tmp` + `rename`) e determinísticas;
  respostas de STT são gravadas em disco **antes** do checkpoint.
- Chaves de cache/idempotência determinísticas por hashes de entrada +
  parâmetros; tarefas-filhas/submissões com chaves/`requestId` determinísticos.
- Evitar logar transcrições, áudio ou vetores de embedding.
- `tsconfig` estrito; sem dependências novas sem justificar (preferir `fetch`
  nativo para STT e `ffmpeg` local).
- **Código apenas em inglês**: identificadores, comentários, mensagens de
  exceção/`throw`/`raises` e logs internos devem ser escritos em inglês.
- **Documentação em inglês e português**: documentos (`spec.md`, `architecture.md`,
  `PLAN.md`, `PHASE_X.md`, `README.md`) podem ser escritos em inglês ou
  português (o estado atual já está correto). Mensagens de CLI voltadas ao
  usuário continuam em pt-BR.
