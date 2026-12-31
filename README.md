# minutes

Sistema durável para transformar áudios de reunião em transcrições
consolidadas e nomeadas, usando **OpenRouter** (STT + agentes de chat),
**`@earendil-works/pi-durable` + SQLite** para orquestração durável e
**embeddings de voz locais** para reconhecer pessoas entre reuniões.

> **Status atual**: Fase 7 concluída (`minutes identify`, `speaker_map.json`,
> clipes/STT com keyterms, cadastro automático em `persons/` e `speakers
> list/set`). Próxima etapa: Fase 8 (replace/finalize/run). Veja
> [`docs/PLAN.md`](docs/PLAN.md).

## O que o sistema faz

Dado um arquivo de áudio de reunião:

1. **Prepara** o áudio localmente (`ffprobe`, normalização 16 kHz mono MP3,
   chunks com overlap e corte em silêncio).
2. **Transcreve** o áudio em dois modelos de STT via OpenRouter:
   - `microsoft/mai-transcribe-2` (diarização, word timestamps)
   - `elevenlabs/scribe-v2` (diarização, word timestamps)

   > O `openai/whisper-large-v3-turbo` foi removido por baixa qualidade nos
   > testes reais (sem diarização e mais erros de conteúdo).
3. **Alinha** tempos e turnos deterministicamente, gerando candidatos por
   turno/modelo.
4. **Vincula falantes globalmente** (`link`): embeddings de voz locais + clustering
   + match contra a galeria `persons/*/voiceprints.json`, reconhecendo quem já
   foi ouvido antes sem exigir nova apresentação.
5. **Consolida** com um agente de merge (apenas texto): acordo entre modelos
   vira texto final; divergências materiais viram `[não entendido]`.
6. **Identifica** falantes novos (`identify`): busca evidência verbal
   (apresentações, roll-call, contexto), corta clipes, re-transcreve com
   `keyterms` e, com evidência forte, **cria a pessoa em `persons/` e cadastra o
   voiceprint** para as próximas reuniões.
7. **Substitui** os rótulos `[Person N]` pelos nomes das pessoas (`replace`),
   com guardrail de invariância.
8. **Finaliza** com `transcript.merged.md`, `transcript.final.md`,
   `speaker_map.json`, `merge_report.json` e custo/status duráveis.

## Estrutura de arquivos gerada

```text
meetings/
└── YYYY_MM_DD_<hash>/
    ├── audio.<ext>                       # original imutável
    ├── transcriptions/                   # um arquivo por modelo de STT
    │   ├── microsoft__mai-transcribe-2.json
    │   └── elevenlabs__scribe-v2.json
    ├── derived/                          # manifest, chunks, clipes, embeddings...
    ├── transcript.merged.md              # [Person N] + [não entendido]
    ├── transcript.final.md               # [Nome Da Pessoa]
    ├── speaker_map.json
    └── merge_report.json

persons/
└── Marcelo_Marcinio_Pereira_Junior/
    ├── person.json                       # displayName, aliases, origem...
    └── voiceprints.json                  # embeddings de voz locais (biometria)
```

`persons/<Nome>/voiceprints.json` é a galeria global de voz: fica somente no
disco local (`0600`), nunca é enviada ao OpenRouter, e pode ser apagada com
`minutes persons forget`.

## Requisitos

- Node.js `>= 22.19` (exigência do `pi-durable`)
- `ffmpeg` e `ffprobe`
- `OPENROUTER_API_KEY`
- (Fase 5+) runtime/modelo ONNX local para embeddings de voz

## CLI

O binário será `minutes` (em desenvolvimento: `npm run minutes -- <comando>`):

```bash
minutes doctor                               # diagnóstico do ambiente
minutes ingest <audio> [--date YYYY-MM-DD]   # cria reunião (idempotente)
minutes status [meetingId]                   # lista status/fase/custo
minutes show <meetingId> --format final      # exibe merged/final/artifacts
minutes prepare <meetingId>                  # áudio + chunks
minutes transcribe <meetingId>               # 2 modelos STT (com cache)
minutes align <meetingId>                    # turnos + candidatos
minutes link <meetingId>                     # embeddings + clusters + galeria
minutes merge <meetingId>                    # transcript.merged.md
minutes identify <meetingId>                 # speaker_map + persons/voiceprints
minutes replace <meetingId>                  # transcript.final.md
minutes run <meetingId> [--until <fase>]     # avança a pipeline durável
minutes ingest <audio> --wait                # ingestão + pipeline completa
minutes retry <meetingId> --phase <fase>     # reabre uma fase do checkpoint
minutes persons list|show|enroll|merge|forget
minutes speakers list|set
```

## Documentação

- [`docs/spec.md`](docs/spec.md) — especificação completa (requisitos,
  estrutura de pastas, modelo de dados, pipeline, agentes, limites/custos,
  segurança/LGPD, testes e critérios de aceite).
- [`architecture.md`](architecture.md) — arquitetura em diagramas Mermaid
  (componentes, fluxo durável, tarefas/conversas do `pi-durable`, consenso,
  clusterização de falantes, identificação, recuperação de falhas e identidade
  entre reuniões).
- [`docs/PLAN.md`](docs/PLAN.md) — plano incremental, estado atual e ordem das
  fases.
- [`docs/plans/PHASE_0.md`](docs/plans/PHASE_0.md) … `PHASE_8.md` — escopo,
  entregável testável via CLI, critérios de aceite e aprendizado de cada fase.
- [`AGENTS.md`](AGENTS.md) — guia para agentes de código: regras, restrições e
  ciclo de execução das fases.

## Roadmap resumido

| Fase | Entrega |
| --- | --- |
| 0 | Fundação, CLI e `minutes doctor` |
| 1 | Ingestão idempotente + estado durável em SQLite |
| 2 | Preparação de áudio e chunks |
| 3 | Transcrição via OpenRouter (MAI + Scribe) |
| 4 | Alinhamento determinístico |
| 5 | Link global: embeddings locais, clusters e galeria `persons/` |
| 6 | Merge/consenso com `[não entendido]` |
| 7 | Identificação verbal + cadastro automático de pessoas/voiceprints |
| 8 | Substituição de nomes, finalização, run/retry e recuperação de crash |

Consulte [`docs/PLAN.md`](docs/PLAN.md) para o estado atualizado e o roteiro de
teste CLI de cada fase.
