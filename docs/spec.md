# Especificação — Sistema de Atas (`minutes`)

> Documento de requisitos e desenho técnico. O diagrama de arquitetura está em
> [`../architecture.md`](../architecture.md).
>
> Status: proposta inicial (v0). Decisões marcadas com **DECISÃO** podem ser
> revistas antes da implementação.

## 1. Objetivo

Receber um arquivo de áudio de uma reunião e produzir uma transcrição final
confiável, com:

1. Três transcrições independentes feitas por três modelos de Speech-to-Text
   (STT) diferentes, via OpenRouter.
2. Uma transcrição consolidada por um agente, usando apenas o texto dos três
   modelos, com rótulos de falante no formato `[Person N]`. Trechos em que os
   modelos não concordam são marcados como `[não entendido]`.
3. Uma etapa de **identificação global de falantes** em duas camadas:
   - **biometria local (voiceprints)**: embeddings de voz agrupam os turnos em
     falantes da reunião e casam cada falante contra uma galeria persistente em
     `persons/`; quem já foi ouvido antes é reconhecido sem precisar se
     apresentar de novo;
   - **evidência verbal**: para falantes novos (sem match na galeria), um agente
     corta o áudio original e descobre o nome quando a pessoa se apresenta,
     quando alguém a apresenta, ou por chamada/contexto verbal; ao identificar
     um nome novo com evidência suficiente, o sistema **cria/atualiza a pessoa
     em `persons/` e cadastra o voiceprint** para reuniões futuras.
   O resultado é um mapa `Person N -> pessoa`.
4. Uma etapa de substituição de rótulos: outro agente troca `[Person N]` pelo
   nome canônico da pessoa (pasta em `persons/`), mantendo `[Person N]` quando
   não houver identificação segura.

Toda a orquestração é durável: se o processo cair no meio de uma reunião, ao
reabrir o storage o trabalho continua do último checkpoint, sem duplicar
chamadas já concluídas.

## 2. Premissas e restrições

| Item | Decisão |
| --- | --- |
| Provedor de IA | **Somente OpenRouter**. Nenhuma API direta de OpenAI, Azure, ElevenLabs, Groq etc. (`OPENROUTER_API_KEY`). |
| Runtime | Node.js `>= 22.19` (exigência do `@earendil-works/pi-durable` 1.12). Ambiente atual: Node 24. |
| Orquestração | `@earendil-works/pi-durable` + `@earendil-works/pi-ai` + `@earendil-works/chord` (já no `package.json`). |
| Persistência | SQLite via `openNodeSqliteStorage()` (`@earendil-works/pi-durable/storage/sqlite/node`). |
| Áudio | `ffmpeg` e `ffprobe` locais (instalados no ambiente). Nenhum serviço externo de áudio. |
| Agentes | Conversas do `pi-durable` com modelo de chat do OpenRouter via `pi-ai` (`openrouterProvider()`). |
| STT | **Fora do `pi-ai`**: `pi-ai` só tipa modelos `chat`, `image` e `classifier`. A transcrição usa `POST https://openrouter.ai/api/v1/audio/transcriptions` diretamente (JSON base64 ou multipart). |
| Voiceprints | Embeddings de voz calculados **localmente** (`onnxruntime-node` ou `sherpa-onnx`, modelo tipo ECAPA-TDNN/WeSpeaker), sem API externa. A galeria fica em `persons/<Pessoa>/voiceprints.json`; vetores nunca são enviados ao OpenRouter. |
| Identidade global | A identidade de uma pessoa persiste entre reuniões através dos voiceprints em `persons/`; uma segunda reunião reconhece quem já foi cadastrado por similaridade de voz, sem exigir nova apresentação. |
| Escrita no SQLite | Um único processo escritor por arquivo de storage (o `pi-durable` não faz lock entre processos). A CLI deve garantir instância única (lockfile). |
| Idioma | Documentos e prompts podem ser em pt-BR; o código e identificadores em inglês. Reuniões podem ser em qualquer idioma; `language` é configurável (default `pt`, ou detecção automática se vazio). |

### 2.1 Modelos de STT (OpenRouter)

Todos suportam `response_format: "verbose_json"` e
`timestamp_granularities: ["segment", "word"]` no endpoint
`/api/v1/audio/transcriptions`.

| Modelo (`model`) | Diarização | Timestamps | Preço de referência* | Observações |
| --- | --- | --- | --- | --- |
| `microsoft/mai-transcribe-2` | Sim (`provider.options.azure.diarization.enabled = true`) | segmento + palavra | US$ 0,10 / hora (~US$ 0,0000278/s) | 60 idiomas, code-switching, `keyterms` (até 1000), estilo `clean`/`verbatim`; provedor Azure; ~2× tempo real. |
| `openai/whisper-large-v3-turbo` | **Não** | segmento + palavra | US$ 0,000003–0,000011 / s (~US$ 0,0108–0,0396 / hora) | Roteado entre DeepInfra/Groq/Prime Intellect; 99+ idiomas; sem `diarize`/`keyterms`; melhor custo. |
| `elevenlabs/scribe-v2` | Sim (`diarize: true`) | segmento + palavra | ~US$ 0,000061 / s (~US$ 0,2196 / hora) | 90+ idiomas, timestamps por palavra, event tagging; provedor ElevenLabs; ~9,4× tempo real. |

\* Preços de tabela consultados na documentação pública; o custo real deve ser
lido de `usage.cost` na resposta e contabilizado por reunião (`pi.usage` +
`MeetingDoc.costUsd`). A rota de provedores do Whisper altera o preço
(`provider.order` / `provider.only` se necessário).

Configuração de requisição por modelo (adaptador em `stt/models.ts`):

```ts
// MAI-Transcribe 2
{
  model: "microsoft/mai-transcribe-2",
  response_format: "verbose_json",
  timestamp_granularities: ["segment", "word"],
  provider: {
    only: ["azure"],                       // só Azure suporta diarização aqui
    options: { azure: { diarization: { enabled: true } } }
  },
  keyterms: [...],                          // nomes de persons/ + glossário
  language: "pt"
}

// Scribe v2
{
  model: "elevenlabs/scribe-v2",
  response_format: "verbose_json",
  timestamp_granularities: ["segment", "word"],
  diarize: true,
  keyterms: [...],
  language: "pt"
}

// Whisper large v3 turbo (sem diarização)
{
  model: "openai/whisper-large-v3-turbo",
  response_format: "verbose_json",
  timestamp_granularities: ["segment", "word"],
  language: "pt"
}
```

Regras da API relevantes (ver `docs/guides/overview/multimodal/stt`):
- Áudio vai em `input_audio: { data: <base64>, format: "mp3" }` ou multipart
  (limite de 25 MB no multipart; JSON base64 só passa do limite em modelos
  OpenAI e Groq). O `format` precisa casar com os bytes.
- Uploads multipart têm teto de 25 MB; **todos** os provedores dão timeout
  perto de 60 s por requisição. Por isso áudio longo **precisa** ser fatiado.
- `usage.cost` traz o custo em USD; header `X-Generation-Id` identifica a
  geração.
- `keyterms` só existe em MAI e Scribe (limite 1000 itens).

## 3. Estrutura de arquivos

```text
minutes/
├── .env
├── data/
│   └── minutes.sqlite                       # storage do pi-durable (WAL)
├── meetings/
│   └── YYYY_MM_DD_<hash>/
│       ├── audio.<ext>                      # original, imutável
│       ├── transcriptions/                  # criada ao iniciar o processamento
│       │   ├── microsoft__mai-transcribe-2.json
│       │   ├── openai__whisper-large-v3-turbo.json
│       │   └── elevenlabs__scribe-v2.json
│       ├── derived/
│       │   ├── manifest.json                # hash, probe, plano de chunks
│       │   ├── chunks/chunk_000.mp3 ...
│       │   ├── transcribe-cache/<modelo>/   # cache por chunk (tmp + rename)
│       │   ├── speakers/clips/clip_<hash>.mp3
│       │   ├── speakers/clips/clip_<hash>.<model>.json
│       │   ├── speakers/embeddings.json     # embedding por turno/segmento
│       │   ├── speakers/clusters.json       # clusters globais da reunião
│       │   ├── speakers/gallery_match.json  # match clusters x galeria persons/
│       │   └── alignment.json               # turnos + candidatos por modelo
│       ├── transcript.merged.md             # consenso com [Person N]
│       ├── transcript.final.md              # nomes aplicados
│       ├── speaker_map.json
│       └── merge_report.json                # auditoria candidato x decisão
└── persons/
    └── Marcelo_Marcinio_Pereira_Junior/
        ├── person.json                      # displayName, aliases, cargo, origem
        └── voiceprints.json                 # galeria de embeddings de voz (local)
```

### 3.1 Regras de nomenclatura e invariantes

- **Pasta da reunião**: `YYYY_MM_DD_<hash>` onde:
  - `YYYY_MM_DD` = data da reunião (flag `--date`; default data de ingestão,
    fuso local configurável).
  - `<hash>` = primeiros 8 caracteres hex do SHA-256 do **conteúdo** do áudio
    original (configurável para 12 se houver colisão; o SHA-256 completo fica
    em `manifest.json`/`MeetingDoc`).
  - Reingestão do mesmo áudio (mesmo SHA-256) é idempotente: encontra a reunião
    existente e não duplica pasta/tarefa.
  - Um arquivo de áudio por reunião, guardado como `audio.<ext>` (extensão
    original preservada; o conteúdo nunca é alterado).
- **Arquivo por modelo**: `transcriptions/<vendor>__<slug>.json`, com `/` e
  caracteres fora de `[A-Za-z0-9._-]` trocados por `__`/`_` (ex.:
  `microsoft/mai-transcribe-2` → `microsoft__mai-transcribe-2.json`). Um arquivo
  por modelo, contendo todos os chunks daquele modelo; nada de derivados nessa
  pasta.
- **Pasta `transcriptions/`**: só existe depois que o processamento da reunião
  começou (fase de transcrição); arquivos são escritos de forma atômica
  (`tmp` + `rename`) após cada resposta bem-sucedida.
- **Pessoa**: diretório `persons/<Nome_Completo_Com_Underlines>/`. O nome de
  exibição é o nome da pasta com `_` → espaço, salvo se `person.json` definir
  `displayName`. `person.json` é opcional:
  ```json
  {
    "displayName": "Marcelo Marcinio Pereira Junior",
    "aliases": ["Marcelo", "Marcinio"],
    "role": "Diretor",
    "notes": "",
    "createdBy": "auto",
    "createdAt": "2026-12-30T12:00:00Z",
    "sourceMeetingId": "2026_12_30_a1b2c3d4"
  }
  ```
  Só são considerados diretórios não ocultos. A pasta pode ser criada
  manualmente pelo usuário **ou automaticamente** pela fase `identify` quando
  houver evidência verbal explícita de um nome novo (ver §5.6); nesse caso
  `createdBy: "auto"` registra a origem. Ao criar automaticamente, o nome é
  normalizado para pasta: remover acentos, manter letras/dígitos, separar
  palavras por `_` (ex.: `"João da Silva"` → `Joao_Da_Silva`); se já existir
  pessoa com o mesmo nome normalizado ou um alias equivalente, **não cria pasta
  duplicada** — anexa o novo voiceprint/sample à pessoa existente após a
  validação de evidência.
- **Voiceprints** (`persons/<Pessoa>/voiceprints.json`): galeria local de
  embeddings de voz da pessoa, usada para reconhecê-la entre reuniões (ver
  §4.5). É dado biométrico: fica apenas no disco local e nunca é enviado ao
  OpenRouter.
- **Arquivos finais** ficam na raiz da reunião (`transcript.merged.md`,
  `transcript.final.md`, `speaker_map.json`, `merge_report.json`).

## 4. Modelo de dados

### 4.1 Estado durável

**Fonte de verdade**: o `MeetingDoc` (documento do `pi-durable`, escopo
`conversation`, `history: "rewindable"`) na conversa da reunião; os arquivos de
áudio/transcrição são artefatos grandes referenciados por caminho + SHA-256.
Opcionalmente uma tabela-índice no mesmo SQLite (prefixo `pi_` nas tabelas do
harness) para listagens rápidas; começar sem tabela extra e listar via pastas +
docs.

```ts
type MeetingDoc = {
  meetingId: string;                 // YYYY_MM_DD_<hash>
  folder: string;                    // caminho relativo em meetings/
  date: string;                      // YYYY-MM-DD
  createdAt: string;                 // ISO
  audio: {
    path: string;                    // meetings/<id>/audio.<ext>
    sha256: string;
    format: string;                  // mp3 | wav | m4a | mp4 | ogg | webm | flac | aac
    durationS: number;
    sizeBytes: number;
    channels?: number;
    sampleRate?: number;
  };
  status:
    | "ingested" | "preparing" | "transcribing" | "aligning" | "linking"
    | "merging" | "identifying" | "replacing"
    | "done" | "failed" | "needs_review";
  preparedAt?: string;               // ISO do último prepare concluído
  warnings?: string[];               // avisos da reunião (ex.: modelo STT degradado)
  error?: { phase: string; message: string; at: string };
  chunkPlan: {
    overlapS: number;
    chunks: { index: number; startS: number; endS: number; path: string; sha256: string }[];
  };
  models: Record<string, {
    modelId: string;                 // microsoft/mai-transcribe-2
    status: "pending" | "running" | "done" | "failed";
    artifact?: string;               // transcriptions/<...>.json
    provider?: string;
    attempts: number;
    usage?: { seconds: number; costUsd: number };
    error?: string;
  }>;
  alignment?: {
    artifact: string;                // derived/alignment.json
    speakerCount: number;
    confidence: "high" | "medium" | "low";
    warnings: string[];
  };
  link?: {
    embeddingModel: string;          // ex.: "ecapa-tdnn:1"
    embeddingDim: number;
    embeddingsPath: string;          // derived/speakers/embeddings.json
    clustersPath: string;            // derived/speakers/clusters.json
    galleryMatchPath: string;        // derived/speakers/gallery_match.json
    clusters: {
      clusterId: string;             // c_01, c_02... -> vira Person N
      label: string;                 // [Person N]
      durationS: number;
      turnCount: number;
      match?: {
        personFolder: string | null;
        score: number;               // similaridade máxima/centróide
        margin: number;              // diferença para o 2º melhor
        decision: "auto" | "gray" | "none";
      };
    }[];
    warnings: string[];
  };
  merge?: {
    reportPath: string;
    turns: number;
    consensusTurns: number;
    notUnderstoodTurns: number;
    agentConversationId?: string;
  };
  speakerMap?: {
    path: string;
    agentConversationId?: string;
    identified: number;
    unmatchedNames: string[];
    enrolled: { personFolder: string; clusterId: string; samplesAdded: number }[];
    createdPersons: string[];        // pastas criadas automaticamente
    unidentified: number;
  };
  final: {
    mergedPath?: string;
    finalPath?: string;
  };
  costUsd: number;
  pipelineTaskId?: number;            // TaskId do pi-durable
};
```

### 4.2 Artefato de transcrição por modelo

```jsonc
{
  "model": "microsoft/mai-transcribe-2",
  "audioSha256": "…",
  "params": { "language": "pt", "diarize": true, "keyterms": ["…"] },
  "language": "pt",
  "durationS": 1830.4,
  "chunks": [
    {
      "index": 0,
      "startS": 0,
      "endS": 90,
      "overlapS": 6,
      "text": "…",
      "segments": [
        { "startS": 0.12, "endS": 3.4, "text": "…", "speaker": 0 }
      ],
      "words": [
        { "word": "Bom", "startS": 0.12, "endS": 0.4, "speaker": 0 }
      ],
      "speakerLabels": [0, 1, 2],       // rótulos locais do chunk (só modelos com diarização)
      "usage": { "seconds": 90, "costUsd": 0.0025 },
      "generationId": "gen-…",
      "raw": { }                       // resposta crua da API (opcional, configurável)
    }
  ],
  "usage": { "seconds": 1830.4, "costUsd": 0.0508 }
}
```

- Todos os tempos em segundos, **globais** (offset do chunk já somado).
- `words` pode faltar em algum provedor; o alinhamento usa `words` quando
  existe e `segments` como fallback.
- `speaker` é o índice local retornado pelo modelo (reinicia por chunk e é
  arbitrário entre modelos). Só o alinhamento dá sentido global a ele.

### 4.3 `speaker_map.json`

```jsonc
{
  "meetingId": "2026_12_30_a1b2c3d4",
  "speakers": [
    {
      "label": "Person 1",
      "clusterId": "c_01",
      "personFolder": "Marcelo_Marcinio_Pereira_Junior",
      "displayName": "Marcelo Marcinio Pereira Junior",
      "confidence": "high",
      "matchedBy": "both",              // voiceprint | verbal_evidence | both | none
      "evidence": [
        {
          "type": "voiceprint_gallery",
          "score": 0.82, "margin": 0.17,
          "model": "ecapa-tdnn:1",
          "threshold": 0.75,
          "method": "gallery_match"
        },
        {
          "type": "self_introduction",
          "startS": 12.4, "endS": 16.1,
          "quote": "Oi, meu nome é Marcelo Marcinio Pereira Junior",
          "clipId": "clip_ab12cd34",
          "method": "clip_stt_scribe_v2_with_keyterms"
        }
      ],
      "voiceprintEnrolled": { "samplesAdded": 0, "reason": "already_in_gallery" }
    },
    {
      "label": "Person 2",
      "clusterId": "c_02",
      "personFolder": "Ana_Paula_Souza",
      "displayName": "Ana Paula Souza",
      "confidence": "high",
      "matchedBy": "verbal_evidence",
      "evidence": [
        {
          "type": "self_introduction",
          "startS": 48.0, "endS": 50.9,
          "quote": "Eu sou Ana Paula Souza",
          "clipId": "clip_cd56ef78",
          "method": "clip_stt_scribe_v2_with_keyterms"
        }
      ],
      "voiceprintEnrolled": { "samplesAdded": 3, "reason": "new_person" }
    },
    { "label": "Person 3", "clusterId": "c_03", "personFolder": null, "displayName": null, "confidence": "low", "matchedBy": "none", "evidence": [] }
  ],
  "unmatchedNames": ["Fulano de Tal"],   // nomes citados sem evidência/pessoa confirmada
  "createdPersons": ["Ana_Paula_Souza"],
  "notes": []
}
```

### 4.4 `transcript.merged.md` e `transcript.final.md`

Formato de linha (um turno por linha, timestamps opcionais na versão final):

```text
[00:00:04] [Person 1]: Bom dia a todos.
[00:00:11] [Person 2]: Obrigado. Vamos começar pelo orçamento de [não entendido].
```

Na versão final, `[Person 1]` vira `[Marcelo Marcinio Pereira Junior]` (nome de
exibição, sempre entre colchetes). Rótulos sem identificação permanecem
`[Person N]`. `[não entendido]` é o marcador canônico de desacordo/inaudível
(configurável, ex.: `[inaudível]`).

### 4.5 `persons/<Pessoa>/voiceprints.json`

Galeria local de embeddings de voz por pessoa. Permite reconhecer a pessoa em
reuniões futuras sem nova apresentação e melhora a separação de falantes quando
um único cluster da reunião casa com uma pessoa já conhecida.

```jsonc
{
  "model": "ecapa-tdnn:1",          // id+versão do modelo de embedding
  "dim": 192,
  "updatedAt": "2026-12-30T12:00:00Z",
  "samples": [
    {
      "id": "vp_9a1b2c",
      "vector": [0.0123, -0.0456, ...],   // float32; pode ser Base64 de Float32Array
      "meetingId": "2026_12_30_a1b2c3d4",
      "turnId": "t0007",
      "startS": 48.0,
      "endS": 50.9,
      "durationS": 2.9,
      "quality": 0.86,               // fala limpa, sem sobreposição, >= MIN_TURN_S
      "source": "intro"              // intro | cluster_enrollment | manual
    }
  ],
  "centroid": [ ... ]                 // opcional; recalculado na carga se ausente
}
```

Regras:
- Modelo/dimensão precisam ser idênticos aos configurados; se o modelo mudar,
  os vetores antigos são incompatíveis → re-embeddar os áudios de origem ou
  ignorar (nunca comparar vetores de modelos diferentes).
- Ao cadastrar uma pessoa nova (ou anexar evidência a uma existente), guardar
  alguns samples de qualidade (ex.: até 20 por pessoa, deduplicados por
  similaridade > 0,98, priorizando `intro` e turnos longos/limpos de
  microfones/condições diferentes). Manter `centroid` (média normalizada
  ponderada por duração × qualidade) como resumo para matching rápido.
- Nunca guardar o áudio do sample junto do voiceprint; guardar apenas
  metadados de proveniência (reunião/turno/tempos). Os clipes existentes em
  `derived/` seguem a política de retenção.
- Arquivamento atômico (tmp + rename); escrita protegida por lock do processo
  (um escritor por storage) e permissões `0600`.
- `minutes persons forget <Pessoa>` apaga `voiceprints.json` (e
  opcionalmente `person.json`/pasta com confirmação); sem o arquivo, a pessoa
  só é reconhecida por nome/apresentação.

## 5. Pipeline

Cada reunião é uma conversa própria no `pi-durable` com um documento
`MeetingDoc` e uma tarefa durável `minutes.pipeline` (fases abaixo). Chamadas
externas de STT rodam em tarefas-filhas por modelo; etapas de agente rodam em
conversas-filhas (ownership da tarefa) com resultados estruturados gravados por
ferramentas.

### 5.1 Ingestão e preparação (`prepare`)

1. Host: valida extensão/formato, calcula SHA-256 do áudio, define a data
   (flag ou default), cria `meetings/<id>/`, copia o áudio como `audio.<ext>`,
   cria a conversa da reunião (com `MeetingDoc` inicial) e a tarefa
   `minutes.pipeline`. Reingestão do mesmo SHA-256 retorna a reunião existente.
2. `prepare` (fase determinística):
   - `ffprobe`: duração, codec, sample rate, canais, bitrate.
   - Normaliza para uso nos modelos: mono, 16 kHz, MP3 64 kbps (compatível com
     todos os provedores; ~0,5 MB/min) em `derived/audio.mp3` (temporário ou
     mantido).
   - **Plano de chunks único para os três modelos** (garante timestamps
     comparáveis):
     - duração-alvo por chunk: até 90 s (configurável), corte no silêncio mais
       próximo dentro de `[60, 90] s` (`ffmpeg silencedetect`);
     - sobreposição fixa de 6 s entre chunks consecutivos (`chunk k` cobre
       `[start_k, end_k]`; `chunk k+1` começa em `end_k - 6`);
     - tamanho do payload base64 < 5 MB por requisição (folga para o limite de
       25 MB);
     - fallback: se um chunk estourar timeout/limite do provedor, ele é
       dividido ao meio na fase de transcrição e o subplano fica registrado no
       `MeetingDoc`/manifest (mesmo split para todos os modelos que ainda não
       transcreveram aquele chunk).
   - Gera `derived/chunks/chunk_NNN.mp3` e `derived/manifest.json` (hash do
     áudio, plano, parâmetros). Commit do checkpoint → fase `transcribe`,
     criando na mesma transação as três tarefas-filhas
     `minutes.transcribe-model` (`ownership: { kind: "task", taskId }`) e
     gravando seus IDs no checkpoint.

### 5.2 Transcrição nos três modelos (`transcribe`)

- A tarefa `minutes.pipeline` entra em `waiting` com
  `{ on: [3 tasks], policy: "allSettled" }` (não falha tudo se um modelo
  falhar; o consenso aceita 2 modelos em modo degradado, registrando warning).
- `minutes.transcribe-model` (uma por modelo):
  - Para cada chunk do plano: verifica cache em
    `transcriptions/<modelo>.json` (ou arquivo de chunk temporário) pela chave
    `(audioSha256, chunk.startS, chunk.endS, paramsDoModelo)`; se existe, reusa.
  - Caso contrário, chama o endpoint de STT via `stt/openrouter-stt.ts`
    (timeout cliente ~90 s, retry com backoff em 429/5xx/timeout, até 3
    tentativas). Em timeout de provedor (60 s), divide o chunk e tenta de novo.
  - **Grava a resposta normalizada em disco imediatamente** (tmp + rename) e
    só depois commita o checkpoint com índice do próximo chunk + uso. Um crash
    entre resposta e commit reaproveita o arquivo no rerun (evita cobrança
    duplicada).
  - Consolida o artefato final do modelo em `transcriptions/<modelo>.json`.
  - Registra custo/segundos (também via `recordUsage` no bucket `tools` com
    chave `openrouter:<model>` e/ou em `MeetingDoc.costUsd`).
- Falha definitiva de um modelo: tarefa-filha termina com erro; os outros
  continuam. Se sobrarem < 2 modelos, a reunião vai para `failed`
  (`phase: "transcribe"`). Se ≥ 2, segue com `degraded: true` e os warnings no
  relatório de merge.
- Idempotência: `requestId`/chaves determinísticos; nunca reenvia chunk cujo
  arquivo já existe com o mesmo hash de entrada e parâmetros.

Limites e custos: ver §11. Observação importante: não há chave de
idempotência no endpoint de STT do OpenRouter; a mitigação é o cache em disco
gravado antes do checkpoint (janela de duplicação restrita a crash entre o
recebimento da resposta e o `write` atômico).

### 5.3 Alinhamento de transcrição (`align`)

Objetivo: normalizar tempos/turnos e produzir, por turno, o texto candidato de
cada modelo. **Sem LLM** e sem decidir ainda a identidade global dos falantes
(isso é feito em `link`, §5.4).

1. **Timeline por modelo**: normalizar segmentos/palavras para tempo global;
   remover a região de sobreposição duplicada na junção dos chunks (manter as
   palavras do chunk anterior na janela `[end_k - overlap, end_k]` e descartar
   as do chunk seguinte com início anterior a `end_k - 0.25 s`; ajuste fino por
   matching de palavras).
2. **Turnos base**: usar o diarizador primário (MAI; se falhou, Scribe) para
   definir turnos: segmentos com mesmo rótulo local, dentro do chunk, e gap
   < 1,5 s são fundidos; turnos muito longos são quebrados em quebras de
   frase/gap. Cada turno guarda `startS`, `endS`, `speakerAgreement` e os
   rótulos locais de cada modelo (`localLabels: { mai?: "chunk0:S0", scribe?: ...
   }`) — rótulos locais **não** são comparáveis entre chunks/modelos. Mapear o
   diarizador secundário por sobreposição temporal (IoU ≥ 0,5) para marcar
   `speakerAgreement`; divergência vira warning. Whisper não tem rótulos:
   contribui só com texto/timestamps.
3. **Fallback sem voiceprints** (`MINUTES_VOICEPRINT_MODE=off` ou modelo local
   indisponível): fazer o stitching legado por sobreposição entre chunks
   (matriz de duração de fala na janela de overlap, matching máximo com mínimo
   de 1,0 s e dominância ≥ 50%) e mapear o diarizador secundário ao primário
   por IoU; os IDs assim obtidos viram `Person N` e a fase `link` apenas marca
   `gallery_match` vazio. A qualidade é inferior à do caminho com embeddings
   (§13).
4. **Candidatos por turno/modelo**: atribuir cada palavra (ou segmento, no
   fallback) ao turno cujo intervalo contém o ponto médio do timestamp;
   concatenar por modelo na ordem temporal. Palavras fora de qualquer turno
   (ex.: chunk sem diarização) criam/estendem turnos usando o melhor diarizador
   disponível; se nenhum modelo tiver diarização, os turnos ficam sem rótulo
   local (o `link` tentará agrupar por embedding; se não houver embeddings,
   tratar como `[Person 1]` único com warning).
5. Escrever `derived/alignment.json` (`version`, `meetingId`, `audioSha256`,
   `durationS`, `inputHash`, `models`, `primaryDiarizer`/`secondaryDiarizer`,
   `fallback`, `turnCount`, `speakerCount`, `confidence`, `warnings`, `turns`
   com `turnId`/`startS`/`endS`/`localLabels`/`speakerAgreement`/`candidates` e
   `fallback?`) e commitar checkpoint → fase `link`.

### 5.4 Vínculo global de falantes (`link`)

Objetivo: dar identidade **global e persistente** aos falantes da reunião,
independente de chunks e de nova apresentação. Fase determinística, local
(embeddings) **sem LLM** e sem chamadas externas.

1. **Embeddings por segmento/turno**: para cada turno (e subsegmentos de fala
   contínua de 1,5–10 s dentro dele), extrair áudio 16 kHz mono (normalizado),
   pular trechos com sobreposição de fala e turnos < `MIN_TURN_S` (default
   1,5 s), aplicar VAD e calcular o embedding com o modelo local configurado
   (`ecapa-tdnn`/`wespeaker` via ONNX). Guardar
   `derived/speakers/embeddings.json` com `{ turnId, startS, endS, vector,
   quality, model, dim }`. Vetores nunca saem da máquina.
2. **Clusterização global da reunião**: aglomerar os embeddings por distância
   de cosseno (agglomerative/spectral; threshold calibrado, default 0,70) e
   produzir clusters `c_01, c_02, ...` que atravessam chunks e modelos. Turnos
   sem embedding (muito curtos/sobrepostos) são atribuídos ao cluster do turno
   vizinho com maior sobreposição temporal (fallback determinístico) ou viram
   um cluster próprio com `confidence: low`. Ordenar clusters por primeira
   aparição → `Person 1..N`. Escrever `derived/speakers/clusters.json` e
   anexar `clusterId` a cada turno do `alignment.json`.
3. **Match contra a galeria global (`persons/*/voiceprints.json`)**: carregar
   somente voiceprints com mesmo `model` + `dim`. Para cada cluster, calcular
   similaridade de cosseno contra os samples e o centróide de cada pessoa;
   `score` = máximo entre (centróide do cluster × centróide da pessoa) e
   (melhor sample × melhor sample). Decisão por thresholds (calibrar em
   conjunto dourado):
   - `auto`: `score ≥ HIGH` (default 0,75) **e** margem ≥ `MARGIN` (default
     0,08) sobre o segundo melhor `personFolder` → identidade já resolvida,
     sem depender de apresentação;
   - `gray`: `score ≥ GRAY` (default 0,60) mas abaixo de HIGH ou margem
     pequena → candidato anotado, **não** aplica nome automaticamente; o
     agente `identify` (§5.6) busca confirmação verbal/humana;
   - `none`: ninguém conhecido acima de GRAY → cluster segue para `identify`
     como desconhecido (pode ser pessoa nova que se apresentará na reunião).
   Se dois clusters da mesma reunião casarem `auto` com a mesma pessoa e forem
   acusticamente similares, fundi-los (mesmo falante em condições diferentes);
   se não forem, manter ambos com warning de conflito.
4. **Persistência**: escrever `derived/speakers/gallery_match.json` (scores,
   margens, decisões, id do modelo), atualizar `MeetingDoc.link` e commitar
   checkpoint → fase `merge`.

Mudanças de modelo de embedding invalidam a comparabilidade: usar `model` +
`dim` como chave de compatibilidade; se o configurado divergir do arquivo da
pessoa, ignorar aquela galeria (ou re-embeddar a partir dos áudios de origem
em migração explícita).

### 5.5 Merge / consenso (`merge`)

Entrada do agente: **apenas texto** (nunca áudio) — para cada turno, o rótulo
`[Person N]`, timestamps e os três textos candidatos, com os modelos
**anonimizados** (A/B/C, ordem embaralhada de forma determinística por
`turnId`) para reduzir viés de marca. O agente não vê qual modelo disse o quê.

Estratégia híbrida (barata e auditável):

1. **Pré-classificação determinística** (`pipeline/consensus.ts`):
   - Normalizar para comparação: minúsculas, remover pontuação, colapsar
     espaços; preservar números, nomes próprios e negações como tokens
     sensíveis.
   - Similaridade por token (ex.: `1 - levenshtein/tokenCount` ou Jaccard de
     bigramas) entre os candidatos disponíveis.
   - Com 3 modelos: se ≥ 1 par tem similaridade ≥ 0,90 → há maioria; escolhe o
     candidato da maioria e registra a minoria no relatório.
   - Com 2 modelos (degradado): só há acordo se a similaridade ≥ 0,90.
   - Sem acordo (nenhum par ≥ 0,90) → turno vai para o **agente de merge**.
   - Tokens sensíveis (números, datas, valores, nomes próprios, negação) com
     divergência entre candidatos → nunca resolvidos por maioria simples:
     marcar `[não entendido]` ou, se habilitado, fazer uma verificação
     direcionada por clipe (STT do trecho) antes de decidir.
2. **Agente de merge** (conversa-filha `merge`, uma por reunião, modelo de chat
   configurável, ferramentas):
   - `get_turn_candidates(windowId)` → turnos + candidatos A/B/C (lê
     `alignment.json`);
   - `record_merge_decision(windowId, turns[])` → saída validada por schema
     (`pi-schema`), grava em `derived/merge/` e commita; idempotente por
     `windowId`/`turnId`.
   - Recebe uma janela de turnos consecutivos (ex.: ≤ 1.500–2.000 tokens) com
     contexto para resolver pronomes/termos; devolve para cada turno:
     `{ turnId, text, decision: "consensus" | "majority" | "judged" |
     "not_understood", disputedSpans?: [{startS?, endS?, alternatives?,
     reason?}] }`.
   - Prompt (resumo): comparar os candidatos; só reescrever o que tiver
     suporte no texto dos candidatos; em divergência material de conteúdo
     (não pontuação/case/fillers), substituir o trecho por `[não entendido]`;
     nunca inventar informação, números ou nomes; não alterar o rótulo do
     falante.
   - **Guardrail**: validador rejeita a decisão e pede retry (ou cai no
     fallback determinístico) se o texto contiver token de conteúdo ausente da
     união dos candidatos, se o rótulo mudar, ou se o marcador de desacordo
     não corresponder aos spans divergentes. Após N tentativas, fallback:
     maioria quando existir; senão `[não entendido]`.
3. Montar `transcript.merged.md` na ordem dos turnos com
   `[HH:MM:SS] [Person N]: texto`, e `merge_report.json` com candidatos,
   similaridades, decisão e origem (determinística/agente) por turno.

### 5.6 Identificação de falantes (`identify`)

Objetivo: completar o `speaker_map` para os clusters que o `link` não resolveu
(`gray`/`none`), usando evidência verbal, e **cadastrar pessoas/voiceprints
novos em `persons/`**. O reconhecimento de quem já existe é feito pelo match
biométrico local do `link`; a segunda reunião **não exige nova apresentação**.

Ferramentas do agente (extensão `minutes.identify`, todas `replay: "safe"`
quando idempotentes):

| Ferramenta | Comportamento |
| --- | --- |
| `list_persons({ query? })` | Lista `persons/` (pasta, displayName, aliases, tem voiceprint?), com busca normalizada (sem acento/case, `_`→espaço). |
| `get_speaker_clusters()` | Lista clusters da reunião (`clusterId`/`Person N`, turnos, tempos, `gallery_match`: score/margem/decisão) — o agente **não** recebe vetores, só IDs e resultados. |
| `cut_clip({ startS, endS, padS? })` | Valida `0 ≤ start < end ≤ duração`, clipe ≤ 60 s; `ffmpeg -ss ... -t ... -i <audio> -ac 1 -ar 16000 -b:a 48k <derived/speakers/clips/clip_<hash>.mp3>`. `clipId` = hash determinístico de `(meetingId, startS, endS, padS)`; arquivo existente é reusado. Retorna `{ clipId, path, startS, endS }`. |
| `transcribe_clip({ clipId, model?, language?, keyterms? })` | STT do clipe via OpenRouter (default Scribe v2, por ser rápido; aceita `keyterms` com nomes/aliases e `verbose_json` com palavras). Cache em `derived/speakers/clips/clip_<hash>.<model>.json` com chave `(clipSha, model, params)`. Retorna texto, palavras, custo. |
| `create_person({ displayName, aliases?, evidence })` | Cria `persons/<Nome_Normalizado>/` + `person.json` (`createdBy: "auto"`, `sourceMeetingId`) com evidência verbal validada; não sobrescreve pasta existente (se nome normalizado colidir, usar a existente e retornar aviso). |
| `enroll_voiceprint({ personFolder, clusterId, turnIds? })` | Cadastra samples de voz do cluster na pessoa (re-extrai embeddings dos turnos limpos do cluster, aplica filtros de qualidade/dedupe, até `MAX_VOICEPRINTS_PER_PERSON`, grava `voiceprints.json` atomicamente; recalcula centróide). |
| `listen_clip({ clipId })` *(opcional, desligado por default)* | Envia o clipe como áudio a um modelo de chat com modalidade de áudio do OpenRouter (ex.: `google/gemini-4-neon`, `openai/gpt-6.3-astra` via `/api/v1/responses` com `input_audio`). O `pi-ai` não expõe blocos de áudio; seria uma chamada HTTP direta. Só habilitar se privacidade/custo permitirem; não é necessário para o fluxo base. |
| `search_transcript({ query?, speaker?, fromS?, toS? })` | Busca no transcript merged (apoio para achar menções a nomes). |
| `save_speaker_map({ speakers[], unmatchedNames[], notes[] })` | Valida schema, escreve `speaker_map.json` (tmp + rename) e commita no `MeetingDoc`; pode ser chamada mais de uma vez (última válida vence) com histórico de evidências. |

Fluxo do agente:
1. Recebe o transcript merged (`[Person N]` + timestamps), os clusters com
   `gallery_match`, e a lista de `persons/` (nomes, aliases, se têm voiceprint).
2. **Matches `auto` da galeria** já entram no mapa com
   `evidence: [{ type: "voiceprint_gallery", score, margin, model, threshold }]`
   e `matchedBy: "voiceprint"`. Não exigir apresentação nem cortar clipe por
   padrão; só investigar se o texto contradizer claramente o nome (ex.: a
   pessoa diz outro nome) — nesse caso marcar conflito/`needs_review` em vez
   de trocar silenciosamente.
3. Para clusters `gray` ou `none`: procurar pistas verbais no transcript
   inteiro, com prioridade para os primeiros minutos (onde costumam ocorrer as
   apresentações): "meu nome é", "me chamo", "aqui é o/a", "sou o/a",
   "falando", "quem fala é", "o(a) `<nome>` vai apresentar/falar", roll-call,
   "bom dia `<nome>`" seguido de resposta, etc. Usar `search_transcript`.
4. Para cada candidato a evidência: cortar clipe ao redor do turno (padding de
   ~1–2 s, incluindo turno anterior/seguinte quando for apresentação por
   terceiro) e re-transcrever com `transcribe_clip`, passando todos os nomes e
   aliases como `keyterms`; se útil, um segundo modelo (ex.: MAI ou Whisper)
   para conferir a grafia do nome. O clipe pertence ao cluster do turno
   (`clusterId`), então a identidade fica ligada à voz daquele cluster.
5. Casamento com `persons/`: normalizar (NFD, remover acentos, minúsculas,
   `_`→espaço), comparar com displayName e aliases; aceitar apenas
   correspondência exata ou muito próxima (ex.: distância de edição ≤ 1–2 em
   nomes longos) **confirmada por evidência verbal explícita**. Então:
   - **Pessoa já existente**: se a pessoa ainda não tem voiceprint, chamar
     `enroll_voiceprint` com o cluster (cria a galeria). Se já tem, comparar
     o cluster com a galeria: se compatível (≥ GRAY), anexar sample; se muito
     divergente (provável homônimo), **não** anexar automaticamente — registrar
     conflito/`unmatchedNames` e deixar `needs_review`.
   - **Nome novo com evidência forte** (nome plausível, citação explícita,
     re-transcrição confirma): chamar `create_person` e depois
     `enroll_voiceprint` com o cluster; registrar em `createdPersons`. Exceção:
     se o nome normalizado já existir em `persons/` (ou for alias), tratar como
     pessoa existente, sem duplicar pasta.
   - **Evidência fraca/ambígua** (só primeiro nome, STT divergente, nome
     genérico, apresentação por terceiro sem confirmação): não criar pessoa;
     manter `personFolder: null` e listar em `unmatchedNames`/notas.
6. Depois de cadastrar pessoas novas, o host re-executa o match dos clusters
   ainda não identificados desta reunião contra a galeria atualizada
   (determinístico; pode achar outro cluster da mesma pessoa, inclusive por
   mudança de microfone). Se dois clusters casarem com a mesma pessoa e forem
   acusticamente similares, fundir; se não, manter warning.
7. Regras de segurança do prompt:
   - Identidade por voz só é aceita via `gallery_match` `auto` (thresholds
     calibrados); nunca por “achismo” do LLM sobre como a voz soa.
   - Para criar pessoa nova, é obrigatória evidência verbal explícita; na
     dúvida, manter `[Person N]` (falso nome é pior que rótulo).
   - Apresentação por terceiro: o nome apresentado pertence ao turno
     apresentado (ex.: "o Marcelo vai apresentar" → próximo turno com fala é
     `Marcelo`), não a quem apresentou.
   - Um rótulo/cluster recebe no máximo uma pessoa; duas evidências
     conflitantes → `confidence: "low"`/ambíguo, manter `null` e registrar notas.
   - Em cada evidência guardar: tipo, timestamps, citação, `clipId`, método,
     e para galeria `score`/`margin`/`model`/`threshold`.
8. Salvar `speaker_map.json` e commitar checkpoint → fase `replace`.

Caso o agente não identifique ninguém, o mapa fica com os `auto` da galeria e o
resto `null`, com `unmatchedNames`/notas; a reunião segue para `replace`
normalmente (rótulos preservados).

### 5.7 Substituição de rótulos (`replace`)

- Agente `replace` (conversa-filha) recebe `transcript.merged.md`, o
  `speaker_map.json` e o formato exigido.
- Ferramentas:
  - `get_merged_transcript()` / `get_speaker_map()`;
  - `write_final_transcript({ text, changes[] })`: valida e grava
    `transcript.final.md` atomicamente.
- Regra de substituição: apenas tokens de rótulo entre colchetes que casem
  `^\[Person (\d+)\]$` (aceitar variantes espaçadas no texto) são trocados pelo
  `displayName` entre colchetes quando `personFolder != null`; caso contrário
  permanecem como estão. Nenhum outro caractere do transcript pode mudar
  (incluindo `[não entendido]`).
- **Guardrail determinístico**: o host calcula o texto esperado aplicando o
  mapa ao merged e compara com a saída do agente (diff ignorando apenas a lista
  de mudanças). Se divergir, a ferramenta rejeita com erro e o agente tenta de
  novo; após N falhas, o host grava o texto esperado deterministicamente. O
  agente serve para lidar com variantes/formatos e revisar o mapa, não para
  reescrever conteúdo.
- `transcript.final.md` mantém o formato de linhas, com
  `[Nome Da Pessoa]: texto` (e `[Person N]` para não identificados).

### 5.8 Finalização (`finalize`)

- Confere artefatos obrigatórios e hashes; atualiza `MeetingDoc.status =
  "done"`, `final`, custo total; emite relatório final (opcionalmente
  `onReport`/watch).
- Se `identify` deixou `unidentified > 0` ou `unmatchedNames` não vazios, o
  status pode ser `done` com aviso, ou `needs_review` (configurável).
- Revisão humana opcional: comando `minutes speakers set <meeting> "Person 2"
  "Pessoa_Folder"` atualiza o `speaker_map.json`, cadastra voiceprint do
  cluster na pessoa (se ainda não houver e `--no-enroll` não for passado),
  re-executa o match dos demais clusters e re-executa apenas `replace` (e
  `identify` se preciso), sem refazer STT/merge.
- Clusters que ficaram `none`/ambíguos podem ser guardados em
  `derived/speakers/clusters.json` como “vozes pendentes”. Opcionalmente, uma
  reunião futura que identifique a mesma voz pode sugerir relink retroativo de
  reuniões antigas (fora do MVP; ver §13).

## 6. Agentes: contratos e configuração

| Agente | Conversa | Entrada | Saída (ferramenta validada) | Modelo |
| --- | --- | --- | --- | --- |
| Merge | `agents.merge` (owned by pipeline task) | Janelas de turnos com candidatos A/B/C (texto) | `record_merge_decision` → JSON por turno | Chat OpenRouter configurável (`MINUTES_CHAT_MODEL_MERGE`) |
| Identify | `agents.identify` | Transcript merged + clusters/`gallery_match` + `persons/` + ferramentas de clipe/STT/cadastro | `save_speaker_map`, `create_person`, `enroll_voiceprint` | Chat OpenRouter com função/tool calling (`MINUTES_CHAT_MODEL_IDENTIFY`), ex. um modelo forte; opcionalmente com modalidade de áudio se `listen_clip` habilitado |
| Replace | `agents.replace` | Transcript merged + speaker map | `write_final_transcript` → `transcript.final.md` | Chat OpenRouter (`MINUTES_CHAT_MODEL_REPLACE`) |

- Modelos de chat são resolvidos pelo `pi-ai` com
  `openrouterProvider()` (lê `OPENROUTER_API_KEY`); usar
  `models.getModel("openrouter", id)` e, se necessário,
  `await models.refresh({ providers: ["openrouter"] })` para catálogo dinâmico.
  O modelo default deve ser definido e verificado no catálogo antes do rollout
  (não fixar um ID não validado no código).
- Cada conversa de agente é criada com
  `ownership: { kind: "task", taskId: pipelineTaskId }` e configurada com
  modelo, extensão de ferramentas e instruções próprias. Submissões usam
  `requestId` determinísticos (`merge:<windowId>`, `identify`, `replace`) e
  `notify: { taskId: pipeline, key: "<stage>:<n>" }`; a pipeline dorme em
  `SubmissionSettled` (padrão "subagent waits") sem segurar processo.
- Saídas estruturadas são validadas por schema (`pi-schema` /
  `structuredOutputSchema`); erros de validação viram erro de ferramenta para o
  agente corrigir, com limite de tentativas.
- Prompts versionados em `src/prompts/*.md`, com `version` registrada no
  `MeetingDoc`/relatórios para auditoria. Seção de sistema explica formato de
  entrada, marcadores (`[Person N]`, `[não entendido]`), regras de evidência e
  proibições (não inventar, não trocar rótulo, etc.).
- **Embeddings, clusterização e match com a galeria são código determinístico
  do host** (§5.4), não gerados por LLM; o agente de identify recebe apenas
  `clusterId`, `Person N`, scores/decisões e o transcript—nunca vetores.

## 7. Durabilidade (pi-durable)

- **Storage**: `openNodeSqliteStorage(process.env.MINUTES_DB ?? "data/minutes.sqlite")`
  — WAL, `synchronous = NORMAL`; commits sobrevivem a crash do processo (o
  último commit pode ser perdido em queda de energia). Um processo escritor por
  vez; CLI adquire lockfile (`data/minutes.lock`) e recusa segunda instância.
- **Abertura**: `Harness.open(storage, { models, registry, onReport, identity }, ctx)`;
  ao iniciar, `harness.resume()` para retomar tarefas pendentes; `close()` no
  shutdown. Em `failed` do storage, registrar e reabrir.
- **Reunião**: `root`/conversa nova com `init` contendo `MeetingDoc`;
  `MeetingDoc` com `defineDoc({ kind: "minutes.meeting", scope: "conversation",
  history: "rewindable", fork: "initial", initial, checkpointWhen: ... })`.
- **Tarefas**:
  - `minutes.pipeline` — fases `prepare`, `transcribe`, `align`, `link`,
    `merge`, `identify`, `replace`, `finalize`; cada fase termina em
    `runtime.commit` com checkpoint + transição; esperas por filhos via
    `{ status: "waiting", on, policy: "allSettled" }`; esperas por agentes via
    `sleeping` + signal `SubmissionSettled`; `abort` handler grava estado.
    `link` é uma fase determinística local; cadastro de pessoa/voiceprint em
    `persons/` é idempotente (chaves de amostra determinísticas `vp_<hash>`
    por `(meetingId, turnId, inicio, fim)`), então rerun não duplica samples.
  - `minutes.transcribe-model` — fase de transcrição com loop de chunks
    checkpointado (índice do próximo chunk no checkpoint; resultado por chunk
    em disco); `replay: "safe"` no nível de tarefa via cache de arquivo.
  - Tarefas-filhas criadas com `ownership: { kind: "task", taskId }` e chaves
    determinísticas (`transcribe:<model>`, `merge:<windowId>`, etc.) para que
    um rerun reencontre as mesmas tarefas em vez de duplicar.
- **Falhas e relatórios**: `onReport` registra `task_faulted`,
  `task_interrupted`, `storage_failed`, `extension_error`, `host_error` em log
  estruturado e atualiza `MeetingDoc.error`/status. `settings.restartLimit`
  (default 5) evita crash-loop. Erros de modelo/agente são tentados conforme
  `settings.retry` (backoff), com limite por fase.
- **Retries e idempotência**: toda chamada externa (STT de chunk, STT de
  clipe, escrita de artefato) tem chave de cache determinística baseada em
  hashes de entrada + parâmetros; arquivos são escritos antes do checkpoint.
  Chamadas de chat herdam o retry/checkpoint do `pi-durable` (a requisição
  morta no meio conta como tentativa falha e é repetida).
- **Custo**: custos de STT lidos de `usage.cost`; custos de chat vão para
  `pi.usage` da conversa do agente; agregar em `MeetingDoc.costUsd` via
  `harness.usage()` ou `recordUsage` em commits próprios.

## 8. Interface

CLI (`minutes`, bin em `src/cli.ts`):

```bash
minutes ingest <audio> [--date YYYY-MM-DD] [--language pt]   # cria reunião + tarefa; imprime meetingId
minutes run                                                  # abre harness, resume() e processa até ocioso; (worker)
minutes status [meetingId]                                   # lista reuniões e status/fase/custo
minutes show <meetingId> [--format final|merged|json]        # imprime transcript/artefato
minutes speakers list <meetingId>                            # clusters + match da galeria + evidências
minutes speakers set <meetingId> "Person 2" <Person_Folder> [--no-enroll]  # revisão humana -> cadastra voiceprint e re-roda replace
minutes retry <meetingId> [--phase transcribe|align|link|merge|identify|replace]  # reabre fase a partir do checkpoint
minutes persons list                                         # pessoas, aliases, nº de voiceprints
minutes persons show <Person_Folder>
minutes persons merge <origem> <destino>                     # une pastas/voiceprints duplicados
minutes persons forget <Person_Folder> [--delete-folder]     # apaga voiceprints (LGPD/privacidade)
```

- `ingest` pode rodar `prepare` e enfileirar; `run` pode ser um processo
  separado (worker) ou o próprio CLI pode aguardar (`--wait`) até `done`.
- Opcional (fora do MVP): intake HTTP com pastas/upload, ou `watch` de um
  diretório `inbox/`; se existir, autenticar o remetente e usar signals para
  aprovação humana.

## 9. Configuração

`.env` (ver também `.env.example`):

```dotenv
OPENROUTER_API_KEY=sk-or-...
MINUTES_DB=data/minutes.sqlite
MINUTES_MEETINGS_DIR=meetings
MINUTES_PERSONS_DIR=persons
MINUTES_LANGUAGE=pt                      # vazio => detecção automática
MINUTES_STT_MODELS=microsoft/mai-transcribe-2,openai/whisper-large-v3-turbo,elevenlabs/scribe-v2
MINUTES_CHAT_MODEL_MERGE=<modelo-openrouter-validado>
MINUTES_CHAT_MODEL_IDENTIFY=<modelo-openrouter-validado>
MINUTES_CHAT_MODEL_REPLACE=<modelo-openrouter-validado>
MINUTES_CHUNK_MAX_S=90
MINUTES_CHUNK_MIN_S=60
MINUTES_CHUNK_OVERLAP_S=6
MINUTES_CONSENSUS=majority               # majority | unanimous
MINUTES_ENABLE_LISTEN_CLIP=false
MINUTES_MAX_RETRIES=3

# Identificação global de falantes (embeddings locais)
MINUTES_VOICEPRINT_MODE=on               # on | off (fallback sem biometria)
MINUTES_EMBEDDING_MODEL=ecapa-tdnn       # + versão no voiceprints.json (ex.: ecapa-tdnn:1)
MINUTES_EMBEDDING_MODEL_PATH=models/ecapa-tdnn.onnx  # modelo ONNX local (gitignored)
MINUTES_EMBEDDING_DIM=192
MINUTES_EMBEDDING_MIN_TURN_S=1.5
MINUTES_VOICEPRINT_MATCH_HIGH=0.75       # match auto da galeria
MINUTES_VOICEPRINT_MATCH_GRAY=0.60       # zona cinzenta: exige evidência verbal
MINUTES_VOICEPRINT_MATCH_MARGIN=0.08     # margem mínima sobre o 2º melhor
MINUTES_CLUSTER_COSINE_THRESHOLD=0.70    # clusterização intra-reunião
MINUTES_MAX_VOICEPRINTS_PER_PERSON=20
MINUTES_AUTO_CREATE_PERSONS=true         # criar pasta em persons/ com evidência forte
```

- `config.ts` carrega/valida (schema); comandos que chamam OpenRouter falham
  cedo se `OPENROUTER_API_KEY` estiver ausente. Comandos locais (`doctor`,
  `ingest`, `status`, `show`, etc.) carregam com `requireApiKey: false` e o
  `doctor` reporta a chave como um check.
- `HarnessOptions.identity` pode nomear a aplicação nos headers de atribuição
  do OpenRouter (opcional; `pi-durable` já manda atribuição padrão).
- Glossário de termos/`keyterms` configurável por reunião (ex.:
  `--glossary termos.txt`) somado aos nomes/aliases de `persons/`.
- Thresholds de embedding são calibrados com um conjunto dourado de reuniões
  (ver §12); os defaults acima são ponto de partida, não constantes mágicas.
- `config.ts` também valida o modelo ONNX de embedding (arquivo local presente)
  quando `MINUTES_VOICEPRINT_MODE=on`; se ausente, cair para `off` com warning
  explícito e sem apagar a galeria existente.

## 10. Segurança e privacidade

- Áudio e transcrições são dados pessoais/sensíveis: permissões restritas nos
  diretórios (`0700` para reuniões/persons, `0600` para `.env`/SQLite),
  retenção conforme política (não apagar automaticamente sem requisito).
- Apenas OpenRouter recebe conteúdo; o áudio **não** vai para os agentes de
  merge/replace (só texto). O agente de identify envia clipes curtos ao STT; se
  `listen_clip` for habilitado, envia clipes a um modelo de chat com áudio —
  documentar e manter desligado por default.
- **Voiceprints são dados biométricos** (LGPD): ficam somente em
  `persons/<Pessoa>/voiceprints.json` no disco local, com `0600`; nunca são
  enviados ao OpenRouter nem incluídos em prompts. Vectors não devem aparecer
  em logs. Fornecer `minutes persons forget` e documentar consentimento/base
  legal e retenção; opcionalmente cifrar o arquivo em repouso. Se a política
  proibir biometria, `MINUTES_VOICEPRINT_MODE=off` volta ao fallback por
  diarização + evidência verbal.
- Chaves só via variável de ambiente; nunca gravar em logs/artefatos. Logs de
  telemetria do `pi-durable` não incluem conteúdo de mensagens; ainda assim,
  evitar logar transcrições.
- Se privacidade do provedor exigir, usar `provider.zdr: true` /
  `data_collection: "deny"` nas requisições de STT (pode restringir provedores
  disponíveis, ex.: roteamento do Whisper) e modelo de chat compatível.
- Caminhos: validar `meetingId`, `clipId`, nomes de pasta de pessoa e saídas de
  ferramentas contra traversal; toda escrita fica sob `meetings/`/`persons/`/
  `data/`.

## 11. Limites, erros e custos

| Limite | Valor / tratamento |
| --- | --- |
| Timeout por requisição STT | ~60 s no provedor; cliente ~90 s; chunk padrão ≤ 90 s e split automático em timeout/413/400 de tamanho. |
| Payload | Multipart ≤ 25 MB; JSON base64 com folga alvo < 5 MB; áudio normalizado 16 kHz mono 64 kbps. |
| `keyterms` | ≤ 1000 itens (limite do OpenRouter); truncar/priorizar nomes de `persons/` + glossário. |
| Retries STT | 3 tentativas com backoff exponencial + jitter em 429/5xx/timeout; erro 400 de parâmetro não retenta (corrige/configura). |
| Retries agentes | `pi-durable` (`settings.retry`) + limite de correções de schema por ferramenta. |
| Modelos mínimos | 2 de 3 transcrições para seguir em degradado; < 2 → `failed`. |
| Custo STT (1 h de áudio) | MAI ≈ US$ 0,10; Whisper ≈ US$ 0,01–0,04; Scribe ≈ US$ 0,22 → total ≈ US$ 0,33–0,36/h de áudio (tabela; validar com `usage.cost`). |
| Custo chat | Merge por turnos (só divergências vão ao agente se a pré-classificação filtrar); identify com poucos clipes; replace sobre o transcript. Depende do modelo; orçar por reunião e impor `MINUTES_MAX_COST_USD` opcional. |
| Duração máxima | Configurável; sem limite rígido (chunks), mas guardar orçamento/tempo e abortar se exceder. |
| Embeddings locais | Sem custo de API; CPU/GPU local. ~1 embedding por turno/segmento (1,5–10 s); cachear em `embeddings.json` por `(meeting, turn, tempo, modelo)`. |
| Galeria de voiceprints | ≤ 20 samples/pessoa (configurável), deduplicados (cosseno > 0,98); vetores float32 (192–512 dims) ~1–2 KB/sample. |

Falhas parciais: artefatos de modelos que terminaram ficam em disco e são
reusados em retry; nunca apagar transcrição existente automaticamente (nova
execução sobrescreve atomicamente só após sucesso; manter `.bak` se desejado).

## 12. Testes e critérios de aceite

### Testes
- **Unitários**: nome de pasta/hash; normalização de nomes de pessoas e
  aliases; criação de pasta automática (acentos/colisão com alias);
  planejamento de chunks (limites, silêncio, overlap); dedupe de overlap;
  política de consenso (maioria, unanimidade, degradado, tokens sensíveis,
  marcador `[não entendido]`); validador de substituição de rótulos
  (invariância); clusterização de embeddings (threshold/mesclagem); match com
  galeria (HIGH/GRAY/MARGIN, empate, homônimo); dedupe e limite de samples por
  pessoa; incompatibilidade `model`/`dim`.
- **Integração com fixtures**: respostas gravadas dos 3 modelos (JSON),
  áudios curtos sintéticos (ex.: 2–3 falantes com apresentações) e embeddings
  pré-calculados/fixtures de voz; pipeline completo com STT mockado;
  `MemoryStorage` e SQLite.
- **Cenário entre reuniões (crítico)**: reunião 1 tem apresentação de
  `Marcelo` → pasta `persons/Marcelo_...` criada automaticamente com
  `person.json` + `voiceprints.json`; reunião 2 tem a mesma voz **sem se
  apresentar** → `link` marca `auto` para `Marcelo_...`, `identify` não exige
  clipe, `transcript.final.md` sai com `[Marcelo ...]`; reunião 2 tem voz
  parecida com duas pessoas → `gray`/conflito, mantém `[Person N]`.
- **Durabilidade**: crash simulado (matar processo/reabrir harness) em cada
  fase (`prepare`, chunk no meio, align, link, merge, identify, replace) e
  verificar que `harness.resume()` retoma do checkpoint sem duplicar
  chamadas/arquivos/samples de voiceprint.
- **Degradação**: um modelo retorna 500/timeout; dois falham; modelo sem
  timestamps; áudio sem diarização; `persons/` vazio; nome não cadastrado;
  reingestão do mesmo áudio; `MINUTES_VOICEPRINT_MODE=off`; modelo de
  embedding ausente.
- **Custo/limites**: validação de que chunk respeita 25 MB/5 MB; `keyterms`
  truncados; `usage.cost` agregado; limite de samples por pessoa.
- **Guardrails**: agente de merge tenta inventar texto/rótulo → rejeitado;
  agente de replace altera conteúdo → rejeitado; agente tenta criar pessoa sem
  evidência forte → rejeitado; fallback determinístico funciona.
- **Privacidade**: `minutes persons forget` remove `voiceprints.json` e a
  pessoa deixa de ser reconhecida por voz; vetores nunca aparecem em prompts,
  logs ou chamadas HTTP ao OpenRouter.

### Critérios de aceite (MVP)
1. `minutes ingest audio.mp3` cria `meetings/YYYY_MM_DD_<hash>/audio.mp3` e
   processa até o fim; reingestão não duplica.
2. Existem exatamente 3 arquivos em `transcriptions/`, um por modelo, com
   texto, segmentos, palavras, timestamps globais, falantes locais quando
   disponíveis, `usage.cost` e `generationId`.
3. `transcript.merged.md` contém apenas rótulos `[Person N]`, nenhum texto
   inventado, e todo desacordo não resolvido aparece como `[não entendido]`
   com registro em `merge_report.json`.
4. `derived/speakers/embeddings.json`, `clusters.json` e `gallery_match.json`
   existem; cada turno tem um `clusterId`/`Person N` consistente na reunião
   inteira, independente de chunk.
5. `speaker_map.json` lista todos os `[Person N]` com `matchedBy` e evidência
   (voiceprint com score/margem/modelo, e/ou verbal com timestamps, citação,
   clipe) ou `null`; nomes não confirmados aparecem em `unmatchedNames`.
6. Quando alguém se apresenta com evidência forte na reunião 1, a pasta é
   criada em `persons/` com `person.json` + `voiceprints.json`; na reunião 2,
   a mesma pessoa é reconhecida por voz (`match auto` ≥ HIGH com margem) e
   aparece com nome no `transcript.final.md` **sem nova apresentação**.
7. `transcript.final.md` tem os rótulos identificados substituídos pelo nome
   da pasta (ou `person.json.displayName`), sem qualquer outra alteração em
   relação ao merged (verificado por diff mascarado).
8. Matar o processo em qualquer fase e rodar `minutes run` novamente conclui a
   reunião sem duplicar chamadas de STT já cacheadas nem samples de
   voiceprint.
9. Um modelo de STT fora do ar ainda gera transcrição final em modo degradado
   (2 modelos) com warning explícito; dois fora do ar resultam em `failed`
   recuperável.
10. `MINUTES_VOICEPRINT_MODE=off` conclui o pipeline pelo fallback de
    diarização + evidência verbal, sem usar/criar voiceprints.
11. `minutes persons forget <Pessoa>` apaga a galeria de voz da pessoa e uma
    reunião seguinte não a reconhece mais por voz (nem envia vetores a lugar
    nenhum).

## 13. Riscos, limitações e questões abertas

- **Qualidade dos embeddings entre condições**: a mesma pessoa pode ter voz
  diferente por microfone, sala, ruído e distância; thresholds altos evitam
  falso positivo (nome errado), mas podem deixar de reconhecer quem já existe
  (cai para evidência verbal/revisão). Mitigar com múltiplos samples por
  pessoa (até 20, de reuniões/condições diferentes), calibração em conjunto
  dourado e zona cinzenta (`gray`) que exige confirmação verbal.
- **Homônimos e fusões erradas**: duas pessoas com vozes parecidas ou um nome
  já existente com voz divergente não devem ser unidas automaticamente. A spec
  exige margem sobre o 2º melhor, marca conflitos e mantém `needs_review`;
  revisão humana pode usar `minutes persons merge`/`forget`.
- **Biometria e privacidade (LGPD)**: voiceprints são dados biométricos
  sensíveis; ficam só locais, com `0600`, e nunca vão ao OpenRouter. Definir
  base legal/consentimento, política de retenção e botão de esquecimento
  (`minutes persons forget`). Se biometria for proibida, usar
  `MINUTES_VOICEPRINT_MODE=off` (fallback de diarização + evidência verbal).
- **Modelo de embedding muda**: vetores de modelos/dimensões diferentes não
  são comparáveis. Guardar `model`+`dim` em cada `voiceprints.json`; em troca de
  modelo, migrar re-embedando áudios de origem (se retidos) ou recomeçar a
  galeria — nunca comparar vetores incompatíveis.
- **Duplicação de pessoas por grafia**: STT erra nomes próprios; a criação
  automática normaliza acentos/case/underscore e compara com displayName +
  aliases antes de criar pasta. Ainda assim pode haver `Joao_Silva` vs
  `João_Silva`: revisão humana com `persons merge` e aliases manuais.
- **Vozes pendentes não retroativas**: um falante não identificado numa
  reunião fica com `[Person N]` (seus clusters ficam salvos em
  `clusters.json`). Reconhecê-lo em reuniões futuras funciona; atualizar
  automaticamente transcrições antigas quando o nome aparecer depois é uma
  extensão opcional (job de relink retroativo com novo matching da galeria).
- **Fallback sem biometria**: com `MINUTES_VOICEPRINT_MODE=off` volta o risco
  de stitching por overlap entre chunks (reuniões longas/muitos falantes) e a
  dependência de apresentação verbal explícita; a qualidade é inferior à do
  caminho com embeddings.
- **Chunking e diarização**: Azure/ElevenLabs podem renumerar falantes entre
  requisições; com embeddings o agrupamento global resolve isso, mas os turnos
  base ainda dependem do diarizador primário. Validar com áudios reais
  (golden set).
- **Whisper não diariza**: contribui só com texto; sem nenhum diarizador, o
  `link` agrupa por embedding os turnos brutos (sem fronteiras de falante
  confiáveis) e marca confiança baixa — tratar como caso explícito/revisão.
- **Timeout de 60 s do provedor**: chunks de 90 s no MAI (~2× tempo real) podem
  chegar perto do limite; o split automático cobre, mas ajustar `CHUNK_MAX_S`
  após medir latência real (ex.: 75 s para MAI).
- **Custo do Scribe**: ~US$ 0,22/h; se o custo importar, permitir configurar
  quais modelos entram no consenso (mínimo 2) ou usar Scribe só em
  divergências/clipes de identificação.
- **Qualidade dos nomes**: STT erra grafia de nomes próprios; `keyterms` com
  nomes/aliases e re-transcrição de clipes reduzem o risco, mas a confirmação
  final deve ser conservadora (match exato/aproximado com evidência).
- **`listen_clip`**: `pi-ai` não suporta áudio em chat; habilitar exige HTTP
  direto no OpenRouter Responses API e modelo com modalidade de áudio. Avaliar
  custo/privacidade antes de ligar.
- **Dependência local de embedding**: `onnxruntime-node`/`sherpa-onnx` e o
  arquivo do modelo ONNX (~50–100 MB) precisam estar instalados; em troca, não
  há custo de API nem envio de voz a terceiros.
- **Questões para decidir**:
  1. Modelos de chat default para merge/identify/replace (validar disponibilidade
     no catálogo OpenRouter do `pi-ai` e qualidade em pt-BR).
  2. Consenso default: maioria (2/3) ou unanimidade (3/3)? A spec assume
     maioria, com tokens sensíveis sempre marcados quando divergem.
  3. Formato do marcador: `[não entendido]` inline é suficiente ou anexar
     alternativas no `merge_report.json` (já previsto) e/ou em nota de rodapé?
  4. Critério para criar pessoa automaticamente: sempre com evidência explícita
     de nome completo? A spec assume que sim (nome plausível + citação + 
     re-transcrição), com revisão opcional depois; alternativa é criar só como
     `pending` e exigir aprovação humana.
  5. Thresholds default (HIGH/GRAY/MARGIN/cluster 0,70): calibrar com reuniões
     reais rotuladas antes de produção; poderia ser por pessoa (quem tem mais
     samples) ou global.
  6. Reuniões com mais de um áudio/arquivo por pasta? A spec assume 1 áudio
     por reunião.
  7. Relink retroativo de reuniões antigas quando uma voz pendente é
     identificada depois: implementar já ou deixar como extensão?
  8. Retenção/limpeza de `derived/` e clipes (dados sensíveis) e se o áudio
     normalizado pode ser apagado após o processamento — impacta re-embedding
     futuro em troca de modelo.
