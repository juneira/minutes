# Fase 2 — Preparação de áudio e plano de chunks

- **Status**: ⬜ pendente (não iniciada)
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

- [ ] `prepare` roda sem rede e sem `OPENROUTER_API_KEY`.
- [ ] `manifest.json` contém probe, hash, parâmetros e chunks com tempos
      coerentes com a duração real.
- [ ] Áudio curto gera 1 chunk; áudio > 100 s gera ≥ 2 chunks com overlap de
      6 s e duração dentro dos limites configurados.
- [ ] Todos os `chunk_NNN.mp3` existem, são reproduzíveis (ffprobe lê duração
      > 0) e têm offsets corretos no manifest.
- [ ] Rerun é idempotente (e `--force` refaz).
- [ ] `MeetingDoc` atualizado com o plano (visível em `show --format json`).
- [ ] `npm test` passa (incluindo geração/uso de áudio sintético offline).

## O que foi entregue

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**

## O que aprendemos

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**
