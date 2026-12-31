# Fase 2 — Preparação de áudio e plano de chunks

- **Status**: ✅ concluída
- **Depende de**: Fase 1
- **Referências**: `docs/spec.md` §4.2, §5.1; `architecture.md` §2, §4

## O que queríamos entregar

Comando determinístico que prepara o áudio para os modelos de STT, sem chamar
nenhuma API externa:

- Comando `minutes prepare <meetingId> [--force]`:
  - `ffprobe`: duração, codec, sample rate, canais, bitrate;
  - normaliza o áudio para mono, 16 kHz, MP3 64 kbps em
    `derived/audio.mp3` (ou equivalente);
  - gera o **plano de chunks único** para os três modelos:
    - duração-alvo máxima de 90 s, mínimo 60 s, corte no silêncio mais próximo
      (`ffmpeg silencedetect`);
    - overlap de 6 s entre chunks consecutivos;
    - payload base64 estimado < 5 MB por chunk;
    - fallback para áudios pequenos: 1 único chunk (respeitando a duração real);
  - gera `derived/chunks/chunk_000.mp3 ...` com os offsets corretos;
  - grava `derived/manifest.json` com sha256 do áudio, probe, parâmetros e
    plano de chunks; atualiza `MeetingDoc` (chunkPlan/preparedAt);
  - rerun sem `--force` é idempotente (não re-encoda nem sobrescreve se o
    manifest/hash já conferem); `--force` refaz.
- Testes unitários: plano de chunks para áudio curto (1 chunk), áudio longo
  (> 100 s → múltiplos chunks com overlap), cálculo de offsets, dedupe/idempotência.

## Entregáveis

- `src/audio/ffmpeg.ts` (probe, normalize, silencedetect, chunk, cortar clipe)
- `src/audio/chunk-plan.ts`
- `src/prepare.ts`
- `src/cli.ts` (`prepare`)
- `test/chunk-plan.test.ts`, `test/audio.test.ts` (fixtures de áudio curto/
  sintético gerado com ffmpeg)

## Como testar via CLI

```bash
# 1) ingerir e preparar um áudio curto (~10 s)
npm run minutes -- ingest /tmp/curto.mp3 --date 2026-12-30
npm run minutes -- prepare 2026_12_30_<hash>
# deve criar derived/manifest.json e derived/chunks/chunk_000.mp3

# 2) conferir manifest
npm run minutes -- show 2026_12_30_<hash> --format manifest
# ou abrir meetings/2026_12_30_<hash>/derived/manifest.json
# duração, formato normalizado, lista de chunks com startS/endS/overlapS

# 3) áudio longo (> 100 s; pode gerar com ffmpeg)
# ffmpeg -f lavfi -i "sine=frequency=440:duration=150" -c:a libmp3lame /tmp/longo.mp3
npm run minutes -- ingest /tmp/longo.mp3
npm run minutes -- prepare <meetingId-longo>
# esperado: >= 2 chunks, cada um <= 90 s, overlap de 6 s entre consecutivos,
# arquivos chunk_000.mp3, chunk_001.mp3... presentes e tocáveis

# 4) idempotência
npm run minutes -- prepare <meetingId>
# não deve recriar/alterar mtime dos chunks sem --force (ou reporta "já pronto")

# 5) testes
npm test
```

## Critérios de aceite

- [x] `prepare` roda sem rede e sem `OPENROUTER_API_KEY`.
- [x] `manifest.json` contém probe, hash, parâmetros e chunks com tempos
      coerentes com a duração real.
- [x] Áudio curto gera 1 chunk; áudio > 100 s gera ≥ 2 chunks com overlap de
      6 s e duração dentro dos limites configurados.
- [x] Todos os `chunk_NNN.mp3` existem, são reproduzíveis (ffprobe lê duração
      > 0) e têm offsets corretos no manifest.
- [x] Rerun é idempotente (e `--force` refaz).
- [x] `MeetingDoc` atualizado com o plano (visível em `show --format json`).
- [x] `npm test` passa (46 testes, incluindo áudio sintético offline).

## O que foi entregue

- `src/audio/chunk-plan.ts` e `src/paths.ts`: suporte a áudio `.mp4`
  (container MP4/M4A com AAC, ex. `test/fixtures/test_meeting_1.mp4`) além de
  mp3/wav/m4a/ogg/webm/flac/aac.
- `src/audio/ffmpeg.ts`: `probeAudio` (ffprobe JSON), `normalizeAudio`
  (mono, 16 kHz, MP3 64 kbps, tmp + rename), `detectSilences`
  (`silencedetect`, default `-35 dB` / `0.5 s`), `cutClip` (corte com padding
  opcional, valida `0 <= start < end <= duration`) e limpeza de temporários.
- `src/audio/chunk-plan.ts`: `planChunks` determinístico com janela
  `[minS, maxS]`, escolha do silêncio mais próximo do limite máximo, overlap
  fixo, limite de payload base64 e fallback de 1 chunk para áudio curto.
- `src/prepare.ts`: `prepareMeeting`, `readManifest`, `PrepareManifest`, escrita
  de `derived/audio.mp3`, `derived/chunks/chunk_NNN.mp3` e
  `derived/manifest.json` (tmp + rename), limpeza de chunks obsoletos,
  validação de hash/parâmetros para idempotência e atualização do `MeetingDoc`
  (`status: transcribing`, `preparedAt`, `audio` e `chunkPlan`). Probe paths no
  manifest são relativos para manter o arquivo determinístico/portável.
- `src/durable/meeting-doc.ts`: adicionado `preparedAt?: string`.
- `src/cli.ts`: comando `prepare <meetingId> [--force]` e
  `show <meetingId> --format manifest`.
- Testes: `test/chunk-plan.test.ts`, `test/audio.test.ts`,
  `test/prepare.test.ts` e helper `test/helpers.ts` (46 testes no total),
  cobrindo plano puro, geração/probe/normalização/silêncio/corte com `ffmpeg`,
  idempotência, `--force`, reparo de chunk corrompido, áudio de 102 s e CLI.
- Verificado via CLI no projeto temporário sem `OPENROUTER_API_KEY`: áudio de
  10 s → `2026_12_30_a0e9eeda`, 1 chunk; rerun imprime "já está preparado" sem
  reescrever; áudio de 150 s → `2026_12_30_8de7bbde`, 2 chunks
  `[0,90]` e `[84,150.033]` com overlap de 6 s; `show --format manifest` e
  `status --json` refletem o plano e o status `transcribing`.

## O que aprendemos

- O `ffprobe` do MP3 normalizado reporta duração ligeiramente maior que a
  fonte (ex.: 10 s → 10.033 s) por causa do encoding; o plano usa a duração do
  áudio normalizado e o `MeetingDoc.audio.durationS` passa a refletir esse valor
  para manter tempos coerentes entre chunks e STT.
- `silencedetect` devolve `silence_start`/`silence_end` no stderr do `ffmpeg`;
  o parser ignora `silence_start` negativo e reconstrói intervalos a partir dos
  pares.
- Para cortes re-encodamos cada chunk (em vez de `-c copy`) para duração e
  offsets mais previsíveis, mantendo mono/16 kHz/MP3 64 kbps.
- No `cutClip`, validar a faixa original antes de aplicar `padS` evita aceitar
  `start < 0` por causa do clamp em 0.
- A idempotência valida manifest + SHA-256 do normalizado e de cada chunk +
  parâmetros de config; se algo divergir, regenera. Sem `--force` um estado
  válido não toca em arquivos (mtime preservado).
- Teste com fixture real `test/fixtures/test_meeting_1.mp4` (21.55 s, AAC mono
  48 kHz em container MP4): ingestão + prepare geraram 1 chunk de 21.579 s
  (`estimatedBase64Bytes=231612`), manifest e doc coerentes. O fixture expôs
  que durações não redondas podiam arredondar o `endS` 0,25 ms acima da duração
  real; o plano agora usa `floor` em milissegundos e `cutClip` tolera até 2 ms
  de arredondamento/clampa ao fim real.
