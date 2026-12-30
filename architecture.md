# Arquitetura — Sistema de Atas (`minutes`)

Documento complementar à especificação em [`docs/spec.md`](docs/spec.md).
Todos os diagramas usam Mermaid.

## 1. Visão geral dos componentes

```mermaid
flowchart TB
    CLI["CLI / Worker<br/>minutes ingest | run | status | show"]
    subgraph HOST["Processo Node.js (um escritor por SQLite)"]
        HARNESS["pi-durable Harness<br/>conversas, tarefas duráveis, documentos"]
        PI_AI["pi-ai Models<br/>openrouterProvider()"]
        REG["Registry<br/>extensões de tools dos agentes"]
        STT["stt/openrouter-stt.ts<br/>cliente HTTP do endpoint de STT"]
        AUDIO["audio/ffmpeg.ts<br/>probe, normalizar, chunk, cortar clipe"]
        ALIGN["pipeline/align.ts<br/>timeline, turnos, candidatos"]
        LINK["pipeline/link.ts<br/>embeddings + clustering + galeria"]
        EMB["embeddings locais<br/>ONNX ECAPA-TDNN / WeSpeaker"]
        CONSENSUS["pipeline/consensus.ts<br/>pré-classificação determinística"]
    end

    SQLITE[("data/minutes.sqlite<br/>SQLite WAL / pi-durable")]
    FS[("meetings/ e persons/<br/>áudio, transcrições, voiceprints")]
    OR_STT["OpenRouter<br/>POST /api/v1/audio/transcriptions"]
    OR_CHAT["OpenRouter Chat<br/>agentes merge / identify / replace"]

    CLI --> HARNESS
    HARNESS --> SQLITE
    HARNESS --> PI_AI
    HARNESS --> REG
    HARNESS --> FS
    STT --> OR_STT
    STT --> FS
    AUDIO --> FS
    ALIGN --> FS
    LINK --> EMB
    LINK --> FS
    CONSENSUS --> ALIGN
    PI_AI --> OR_CHAT
    CLI --> AUDIO

    NOTE["STT e chat via OpenRouter;<br/>embeddings de voz rodam locais e<br/>nunca saem da máquina"]
    STT --- NOTE
```

- **`pi-durable` + SQLite** guardam o estado durável (conversas, tarefas,
  checkpoints, `MeetingDoc`) e garantem retomada após crash.
- **`pi-ai`** é usado apenas para os **agentes de chat** via
  `openrouterProvider()`.
- **STT** é uma chamada HTTP direta ao OpenRouter (`/api/v1/audio/transcriptions`),
  porque o `pi-ai` não possui tipo de modelo de transcrição.
- **`ffmpeg`/`ffprobe`** fazem todo o processamento local de áudio.

## 2. Estrutura de saída no filesystem

```mermaid
flowchart LR
    subgraph MEET["meetings/YYYY_MM_DD_hash/"]
        A["audio.<ext><br/>original imutável"]
        subgraph TR["transcriptions/"]
            M1["microsoft__mai-transcribe-2.json"]
            M2["openai__whisper-large-v3-turbo.json"]
            M3["elevenlabs__scribe-v2.json"]
        end
        subgraph DER["derived/"]
            MAN["manifest.json"]
            CH["chunks/chunk_NNN.mp3"]
            CLP["speakers/clips/clip_<hash>.mp3"]
            EMB["speakers/embeddings.json"]
            CLU["speakers/clusters.json"]
            GMR["speakers/gallery_match.json"]
            ALN["alignment.json"]
        end
        MERGED["transcript.merged.md<br/>[Person N] + [não entendido]"]
        FINAL["transcript.final.md<br/>[Nome Da Pessoa]"]
        MAP["speaker_map.json"]
        REP["merge_report.json"]
    end
    subgraph PERSONS["persons/"]
        P1["Marcelo_Marcinio_Pereira_Junior/<br/>person.json + voiceprints.json"]
        P2["Outra_Pessoa/<br/>person.json + voiceprints.json"]
    end

    A --> CH --> M1
    CH --> M2
    CH --> M3
    M1 --> ALN
    M2 --> ALN
    M3 --> ALN
    ALN --> EMB
    EMB --> CLU
    PERSONS --> GMR
    CLU --> GMR
    GMR --> MAP
    ALN --> MERGED
    ALN --> REP
    MERGED --> MAP
    CLP --> MAP
    PERSONS --> MAP
    MAP --> PERSONS
    MERGED --> FINAL
    MAP --> FINAL
    MAN --- ALN
```

## 3. Máquina de estados da reunião

```mermaid
stateDiagram-v2
    [*] --> ingested: ingest hash + pasta
    ingested --> preparing: pipeline task criada
    preparing --> transcribing: plano de chunks commitado
    transcribing --> aligning: 3 tarefas-filhas concluídas allSettled
    transcribing --> failed: menos de 2 modelos OK
    aligning --> linking: alignment.json escrito
    linking --> merging: clusters + gallery_match escritos
    merging --> identifying: transcript.merged.md + merge_report.json
    identifying --> replacing: speaker_map.json + persons/voiceprints atualizados
    replacing --> done: transcript.final.md validado
    replacing --> needs_review: rótulos não identificados config
    needs_review --> linking: revisão humana speakers set + enroll
    failed --> preparing: retry --phase
    done --> [*]
```

Cada estado corresponde a uma fase durável da tarefa `minutes.pipeline`; o
checkpoint é commitado junto com a transição. `harness.resume()` retoma do
último checkpoint (inclusive `waiting`/`sleeping`).

## 4. Fluxo durável de transcrição, alinhamento e vínculo global

```mermaid
sequenceDiagram
    autonumber
    participant CLI as CLI / Worker
    participant H as pi-durable Harness
    participant P as minutes.pipeline (task)
    participant T1 as transcribe-model MAI
    participant T2 as transcribe-model Whisper
    participant T3 as transcribe-model Scribe
    participant STT as OpenRouter STT
    participant FS as Filesystem
    participant AL as align.ts
    participant LK as link.ts + embeddings
    participant GAL as persons/voiceprints.json

    CLI->>H: open(SQLite) + resume()
    H->>P: executa fase prepare
    P->>FS: ffprobe + normaliza + chunks + manifest.json
    P->>P: commit(checkpoint transcribe + cria 3 child tasks)
    P->>P: waiting(allSettled: T1,T2,T3)

    par Modelo 1
        H->>T1: executa chunk 0..N
        T1->>FS: cache? (audioSha + chunk + params)
        alt cache miss
            T1->>STT: POST /audio/transcriptions (verbose_json, diarize)
            STT-->>T1: text, segments, words, usage, X-Generation-Id
            T1->>FS: grava resposta normalizada (tmp + rename)
        end
        T1->>T1: commit(checkpoint próximo chunk / done)
    and Modelo 2
        H->>T2: executa chunk 0..N
        T2->>STT: POST /audio/transcriptions (sem diarize)
        STT-->>T2: text, segments, words, usage
        T2->>FS: grava resposta normalizada
    and Modelo 3
        H->>T3: executa chunk 0..N
        T3->>STT: POST /audio/transcriptions (diarize: true)
        STT-->>T3: text, segments, words + speaker, usage
        T3->>FS: grava resposta normalizada
    end

    T1-->>P: outcome
    T2-->>P: outcome
    T3-->>P: outcome
    P->>P: wake(tasks) -> fase align
    P->>AL: lê transcrições + manifest
    AL->>AL: tempos globais, dedupe overlap, turnos + rótulos locais
    AL->>FS: alignment.json (turnos + candidatos A/B/C)
    P->>P: commit(checkpoint link)
    P->>LK: fase link (determinística, local)
    LK->>LK: embedding por turno/segmento (ONNX local)
    LK->>LK: clusterização global (cosseno) -> clusters c_01..c_N
    LK->>GAL: carrega voiceprints compatíveis (model + dim)
    GAL-->>LK: samples + centróides
    LK->>LK: score/margem por cluster -> auto | gray | none
    LK->>FS: embeddings.json, clusters.json, gallery_match.json
    P->>P: commit(checkpoint merge)
```

## 5. Agentes: merge, identificação de falantes e substituição

```mermaid
sequenceDiagram
    autonumber
    participant P as minutes.pipeline task
    participant C as Conversa do agente owned by task
    participant A as Agente chat OpenRouter
    participant TL as Tools pi-durable
    participant FS as Filesystem
    participant STT as OpenRouter STT

    rect rgb(235, 245, 255)
    Note over P,FS: Fase merge
    P->>P: consensus.ts pré-classifica turnos (maioria)
    P->>C: cria conversa agents.merge (ownership task)
    P->>C: submit(janela de turnos, requestId determinístico, notify pipeline)
    C->>A: geração (pi-ai)
    A->>TL: record_merge_decision(windowId, turns[])
    TL->>FS: valida schema/guardrail e grava decisão
    TL-->>A: ok / erro de validação (retry)
    C-->>P: SubmissionSettled (signal)
    end

    rect rgb(240, 255, 240)
    Note over P,STT: Fase identify
    P->>C: cria conversa agents.identify e submete transcript + clusters/gallery_match + persons/
    loop apenas clusters gray/none (auto da galeria já resolvido no link)
        C->>A: continua geração com tools
        A->>TL: search_transcript / cut_clip(start,end)
        TL->>FS: ffmpeg corta derived/speakers/clips/clip_hash.mp3
        A->>TL: transcribe_clip(clipId, keyterms=nomes/aliases)
        TL->>STT: POST /audio/transcriptions (verbose_json, keyterms)
        STT-->>TL: texto + palavras + custo
        TL->>FS: cache clip_hash.model.json
        alt pessoa nova com evidência forte
            A->>TL: create_person(displayName, evidence)
            TL->>FS: persons/Nome/person.json (createdBy auto)
        end
        A->>TL: enroll_voiceprint(personFolder, clusterId)
        TL->>FS: persons/Nome/voiceprints.json (samples + centróide)
    end
    A->>TL: save_speaker_map(speakers[], unmatchedNames[])
    TL->>FS: grava speaker_map.json (validado)
    P->>P: re-match determinístico dos clusters restantes contra galeria atualizada
    C-->>P: SubmissionSettled
    end

    rect rgb(255, 248, 230)
    Note over P,FS: Fase replace
    P->>C: cria conversa agents.replace e submete merged + mapa
    C->>A: geração
    A->>TL: write_final_transcript(text, changes[])
    TL->>FS: valida invariância (só [Person N] muda) e grava final
    C-->>P: SubmissionSettled
    P->>FS: commit finalize (MeetingDoc.status = done)
    end
```

## 6. Árvore de tarefas e conversas no `pi-durable`

```mermaid
flowchart TB
    ROOT["Conversa da reunião<br/>MeetingDoc (defineDoc) + tarefa minutes.pipeline"]
    PIPE["minutes.pipeline<br/>fases: prepare → transcribe → align → link → merge → identify → replace → finalize"]
    subgraph CHILD["Tarefas-filhas (ownership task)"]
        TM1["minutes.transcribe-model<br/>microsoft/mai-transcribe-2"]
        TM2["minutes.transcribe-model<br/>openai/whisper-large-v3-turbo"]
        TM3["minutes.transcribe-model<br/>elevenlabs/scribe-v2"]
    end
    subgraph AGENTS["Conversas de agente (ownership task)"]
        CM["agents.merge"]
        CI["agents.identify"]
        CR["agents.replace"]
    end
    subgraph TOOLS["Tool calls (tasks pi.tool)"]
        TCLIP["cut_clip / transcribe_clip / save_speaker_map"]
        TID["create_person / enroll_voiceprint"]
        TW["write_final_transcript / record_merge_decision"]
    end
    GAL[("persons/*/voiceprints.json<br/>galeria global de voz")]
    DOC[("SQLite<br/>MeetingDoc, tasks, entries, usage")]

    ROOT --> PIPE
    PIPE --> TM1
    PIPE --> TM2
    PIPE --> TM3
    PIPE --> CM
    PIPE --> CI
    PIPE --> CR
    CI --> TCLIP
    CI --> TID
    TID --> GAL
    PIPE --> GAL
    CM --> TW
    CR --> TW
    PIPE --> DOC
```

- A conversa da reunião guarda o `MeetingDoc` (escopo `conversation`) e a
  tarefa `minutes.pipeline` (dona das tarefas-filhas e das conversas de
  agente).
- Tarefas-filhas usam chaves determinísticas (`transcribe:<model>`,
  `merge:<windowId>`), então um rerun reencontra o mesmo trabalho em vez de
  duplicar.
- Agentes rodam em conversas próprias, com modelo e extensão de ferramentas
  configurados, e são acordados por `SubmissionSettled` (a pipeline dorme sem
  segurar processo).

## 7. Política de consenso (merge)

```mermaid
flowchart TD
    START["Turno com candidatos dos modelos disponíveis"] --> N["Normalizar texto<br/>minúsculas, pontuação, espaços"]
    N --> S["Similaridade par a par<br/>tokens / bigramas"]
    S --> Q1{"3 modelos e algum par >= 0,90?"}
    Q1 -- sim --> MAJ["Escolher candidato da maioria<br/>registrar minoria no report"]
    Q1 -- não --> Q2{"2 modelos (degradado)<br/>e similaridade >= 0,90?"}
    Q2 -- sim --> MAJ
    Q2 -- não --> SENS{"Divergência em token sensível?<br/>número, data, valor, nome, negação"}
    SENS -- sim --> NU["Marcar [não entendido]<br/>alternativas no merge_report"]
    SENS -- não --> AG["Agente de merge<br/>recebe candidatos A/B/C anonimizados"]
    AG --> OUT["Decisão estruturada por turno"]
    OUT --> VAL{"Guardrail válido?<br/>só tokens dos candidatos, rótulo intacto"}
    VAL -- sim --> DONE["Turno consolidado"]
    VAL -- não --> RETRY{"Tentativas restantes?"}
    RETRY -- sim --> AG
    RETRY -- não --> FALLBACK["Fallback determinístico:<br/>maioria ou [não entendido]"]
    MAJ --> DONE
    NU --> DONE
    FALLBACK --> DONE
```

## 8. Vínculo global de falantes (`link`) — embeddings + galeria

```mermaid
flowchart LR
    subgraph TURNS["Turnos de `align`"]
        T0["turno t0001<br/>chunk 0, rótulo local S0"]
        T1["turno t0007<br/>chunk 1, rótulo local S1"]
        T2["turno t0015<br/>chunk 2, rótulo local S0"]
    end
    subgraph CHUNKS["Chunks com overlap de 6 s"]
        C0["chunk 0<br/>0..90 s"]
        C1["chunk 1<br/>84..174 s"]
        C2["chunk 2<br/>168..258 s"]
    end
    EMB["Embeddings locais ONNX<br/>por turno/segmento (>= 1,5 s, VAD)<br/>embeddings.json"]
    CLUST["Clusterização global por cosseno<br/>atravessa chunks e modelos<br/>clusters.json"]
    GAL["Galeria persons/*/voiceprints.json<br/>filtrada por model + dim"]
    SCORE["Score/margem por cluster<br/>vs samples e centróide de cada pessoa"]
    DEC{"Decisão"}
    AUTO["auto: score >= HIGH e margem >= MARGIN<br/>Person N -> personFolder"]
    GRAY["gray: score >= GRAY<br/>candidato anotado, não aplica nome"]
    NONE["none: desconhecido<br/>segue para identify"]
    FALLBACK["Fallback mode=off:<br/>stitching por overlap de chunks<br/>(sem voiceprints)"]

    C0 --> T0
    C1 --> T1
    C2 --> T2
    T0 --> EMB
    T1 --> EMB
    T2 --> EMB
    EMB --> CLUST
    CLUST --> SCORE
    GAL --> SCORE
    SCORE --> DEC
    DEC -- auto --> AUTO
    DEC -- gray --> GRAY
    DEC -- none --> NONE
    TURNS -.-> FALLBACK
    FALLBACK --> AUTO
```

1. Tempos locais viram globais (`chunk.startS + t`); overlap é deduplicado por
   palavras. Turnos e rótulos locais vêm do `align`.
2. Embeddings de voz são calculados localmente por turno/subsegmento
   (single-speaker, sem sobreposição, ≥ 1,5 s) e guardados em
   `embeddings.json`; nunca saem da máquina.
3. A clusterização global por cosseno (threshold calibrado) produz clusters
   `c_01..c_N` que atravessam chunks e modelos — resolve a inconsistência de
   rótulos entre requisições de diarização sem depender de overlap.
4. Os clusters são comparados com `persons/*/voiceprints.json` (mesmo
   `model`+`dim`); `auto` nomeia sem apresentação, `gray` exige confirmação
   verbal no `identify`, `none` é tratado como possível pessoa nova.
5. Com `MINUTES_VOICEPRINT_MODE=off`, cai no stitching legado por overlap
   (matriz de duração de fala, matching máximo, mínimo 1 s e dominância ≥ 50%)
   e o `link` apenas registra `gallery_match` vazio.

## 9. Identificação de falantes (galeria + evidência verbal)

```mermaid
flowchart TD
    T["transcript.merged.md<br/>clusters + gallery_match + persons/"] --> M{"match do cluster"}

    M -- auto --> AUTO["Atribuir personFolder do match<br/>evidência voiceprint_gallery (score/margem/modelo)"]
    AUTO --> CONTRA{"Texto contradiz<br/>claramente o nome?"}
    CONTRA -- não --> MAP1["Person N -> pessoa<br/>matchedBy = voiceprint"]
    CONTRA -- sim --> REVIEW["needs_review / conflito<br/>não troca silenciosamente"]

    M -- gray --> SCAN
    M -- none --> SCAN

    SCAN["Agente varre pistas verbais:<br/>apresentação, apresentação por terceiro,<br/>roll-call, tratamento direto<br/>(prioriza primeiros minutos)"] --> FOUND{"Evidência candidata?"}
    FOUND -- não --> UNK["Manter [Person N]<br/>personFolder = null"]
    FOUND -- sim --> CUT["cut_clip(start±pad, end±pad)<br/>ffmpeg, clipe <= 60 s"]
    CUT --> RE["transcribe_clip(model, keyterms=nomes+aliases)"]
    RE --> MATCH["Normalizar e casar com persons/<br/>displayName + aliases"]
    MATCH --> OK{"Evidência forte?<br/>(nome plausível + citação)"}
    OK -- não --> WEAK["unmatchedNames += nome citado<br/>personFolder = null"]

    OK -- sim --> EXISTS{"Pessoa já existe<br/>em persons/?"}
    EXISTS -- sim --> COMPAT{"Tem voiceprint?<br/>cluster compatível?"}
    COMPAT -- cria/sample ok --> ENROL1["enroll_voiceprint<br/>persons/Nome/voiceprints.json"]
    COMPAT -- voz divergente --> CONFLICT["provável homônimo:<br/>não anexa, needs_review"]
    EXISTS -- não --> CREATE["create_person (createdBy auto)<br/>persons/Nome/person.json"]
    CREATE --> ENROL2["enroll_voiceprint<br/>samples do cluster"]

    MAP1 --> REMATCH
    ENROL1 --> REMATCH
    ENROL2 --> REMATCH
    CONFLICT --> REMATCH
    WEAK --> REMATCH
    UNK --> REMATCH
    REVIEW --> REMATCH
    REMATCH["Re-match determinístico dos clusters restantes<br/>contra galeria atualizada (mesma reunião)<br/>fundir clusters da mesma pessoa se similares"] --> SAVE["save_speaker_map"]
    SAVE --> REPLACE["Agente replace aplica nomes<br/>guardrail de invariância"]
```

## 10. Modelo de dados (documento e artefatos)

```mermaid
erDiagram
    MEETING_DOC ||--|| AUDIO : "referencia"
    MEETING_DOC ||--o{ MODEL_RUN : "3 modelos"
    MEETING_DOC ||--|| CHUNK_PLAN : "plano único"
    MEETING_DOC ||--o{ ALIGNMENT_TURN : "alignment.json"
    MEETING_DOC ||--|| SPEAKER_MAP : "speaker_map.json"
    MEETING_DOC ||--|| MERGE_REPORT : "merge_report.json"
    MEETING_DOC ||--|| TRANSCRIPT : "merged + final"
    MEETING_DOC ||--o{ CLUSTER : "clusters.json"
    MEETING_DOC ||--|| GALLERY_MATCH : "gallery_match.json"
    ALIGNMENT_TURN ||--o{ CANDIDATE : "por modelo"
    ALIGNMENT_TURN }o--|| CLUSTER : "clusterId"
    CLUSTER ||--o{ GALLERY_MATCH : "score/margem/decisão"
    SPEAKER_MAP ||--o{ SPEAKER_ENTRY : "Person N"
    SPEAKER_ENTRY }o--|| CLUSTER : "clusterId"
    SPEAKER_ENTRY ||--o{ EVIDENCE : "clipId, quote, tempos"
    SPEAKER_ENTRY }o--|| PERSON_FOLDER : "persons/"
    PERSON_FOLDER ||--o| VOICEPRINT : "voiceprints.json"
    VOICEPRINT ||--o{ VOICE_SAMPLE : "samples"
    CANDIDATE ||--|| MODEL_RUN : "origem"

    MEETING_DOC {
        string meetingId
        string date
        string status
        number costUsd
        string error
    }
    AUDIO {
        string path
        string sha256
        number durationS
    }
    CHUNK_PLAN {
        number overlapS
        array chunks
    }
    MODEL_RUN {
        string modelId
        string status
        string artifact
        number costUsd
    }
    ALIGNMENT_TURN {
        string turnId
        number startS
        number endS
        string speaker
        string clusterId
        boolean speakerAgreement
    }
    CLUSTER {
        string clusterId
        string label
        number durationS
        number turnCount
    }
    GALLERY_MATCH {
        string clusterId
        string personFolder
        number score
        number margin
        string decision
    }
    CANDIDATE {
        string turnId
        string model
        string text
    }
    SPEAKER_MAP {
        string meetingId
        array unmatchedNames
    }
    SPEAKER_ENTRY {
        string label
        string clusterId
        string personFolder
        string confidence
        string matchedBy
    }
    EVIDENCE {
        number startS
        number endS
        string quote
        string clipId
        string method
    }
    PERSON_FOLDER {
        string folder
        string displayName
        array aliases
    }
    VOICEPRINT {
        string model
        number dim
        array centroid
    }
    VOICE_SAMPLE {
        string id
        string meetingId
        string turnId
        number quality
        string source
    }
    TRANSCRIPT {
        string mergedPath
        string finalPath
    }
    MERGE_REPORT {
        number consensusTurns
        number notUnderstoodTurns
    }
```

## 11. Tratamento de falhas e retomada

```mermaid
flowchart TD
    RUN["Processo abre SQLite + Harness.open + resume()"] --> SCHED["Scheduler retoma tarefas não terminais"]
    SCHED --> TASK{"Tarefa estava running/pending?"}
    TASK -- sim --> RETRY["Executa de novo a partir do último checkpoint<br/>(requisição de modelo morta = tentativa falha)"]
    TASK -- waiting/sleeping --> WAKE["Permanece sem processo até filhos/sinal/horário"]
    RETRY --> OK{"Fase concluiu?"}
    OK -- sim --> COMMIT["Commit checkpoints + próxima fase"]
    OK -- não --> LIMIT{"restartLimit / retries excedidos?"}
    LIMIT -- sim --> FAIL["task_faulted / task_interrupted<br/>onReport + MeetingDoc.status = failed"]
    LIMIT -- não --> RETRY
    FAIL --> HUMAN["minutes retry --phase<br/>ou correção e novo resume()"]
    COMMIT --> SCHED
    WAKE --> SCHED
```

Invariantes de recuperação:

- Resposta de STT é gravada em disco (tmp + rename) **antes** do checkpoint;
  rerun reusa o arquivo e não repete a cobrança.
- Toda escrita de artefato é atômica e determinística (mesmo conteúdo em rerun).
- Tarefas-filhas e submissões usam chaves/`requestId` determinísticos; rerun
  reata o trabalho existente.
- `onReport` centraliza falhas de tarefa/extensão/host e storage; erro de
  storage fecha o Harness e exige reabertura.

## 12. Identidade global entre reuniões (voiceprints)

```mermaid
sequenceDiagram
    autonumber
    participant M1 as Reunião 1
    participant P as pipeline
    participant LK as link.ts
    participant ID as Agente identify
    participant G as persons/voiceprints.json
    participant M2 as Reunião 2

    rect rgb(235, 245, 255)
    Note over M1,G: Reunião 1 — pessoa nova se apresenta
    M1->>P: transcrições + align + merge
    P->>LK: embeddings + clusters
    LK->>G: match (galeria vazia) -> none
    P->>ID: clusters none + transcript
    ID->>ID: acha "meu nome é Ana Paula Souza"
    ID->>ID: corta clipe + transcribe_clip com keyterms
    ID->>G: create_person(Ana_Paula_Souza) + enroll_voiceprint(clusterId)
    G-->>ID: voiceprints.json com samples limpos do cluster
    ID-->>P: speaker_map com Ana Paula Souza
    P->>M1: transcript.final.md com [Ana Paula Souza]
    end

    rect rgb(240, 255, 240)
    Note over M2,G: Reunião 2 — mesma voz, sem nova apresentação
    M2->>P: transcrições + align + merge
    P->>LK: embeddings + clusters
    LK->>G: match por cosseno contra samples/centróide
    G-->>LK: score >= HIGH e margem >= MARGIN
    LK-->>P: gallery_match auto: Person 1 -> Ana_Paula_Souza
    P->>ID: clusters auto já resolvidos (não exige clipe/apresentação)
    ID-->>P: speaker_map matchedBy=voiceprint
    P->>M2: transcript.final.md com [Ana Paula Souza]
    end

    rect rgb(255, 248, 230)
    Note over M2,G: Se score cair na zona cinzenta
    M2->>LK: score entre GRAY e HIGH (ou margem pequena)
    LK-->>P: gallery_match gray (candidato anotado)
    P->>ID: busca confirmação verbal no transcript/clipe
    ID-->>P: confirma -> aplica nome; não confirma -> mantém [Person N]
    end
```

- A reunião 1 **cria** a pessoa e a galeria de voz a partir de evidência
  verbal explícita; a reunião 2 **reconhece** a voz pela galeria e não precisa
  de nova apresentação.
- Clusters sem match e sem evidência permanecem `[Person N]`; a galeria nunca
  é alterada com nome duvidoso.
- Se dois clusters da mesma reunião casarem com uma pessoa já conhecida, o host
  funde os clusters quando as vozes são similares; caso contrário marca
  conflito para revisão.
- `minutes persons forget` apaga `voiceprints.json`; reuniões seguintes deixam
  de reconhecer a pessoa por voz.
