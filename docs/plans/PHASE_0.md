# Fase 0 — Fundação e diagnóstico

- **Status**: ✅ concluída
- **Depende de**: nada
- **Referências**: `docs/spec.md` §2, §8, §9; `architecture.md` §1

## O que queríamos entregar

Criar o esqueleto executável do projeto em TypeScript/Node, com:

- `package.json` com scripts de dev/build/test e bin `minutes`; `tsconfig.json`;
  dependências de desenvolvimento (`typescript`, `tsx`, `vitest`).
- `.env.example` correto para OpenRouter (`OPENROUTER_API_KEY`, paths, DB);
  `.env` real não versionado.
- Módulo de configuração (`src/config.ts`) que carrega/valida variáveis de
  ambiente com mensagens de erro claras.
- CLI mínima (`src/cli.ts`) com `--help` e o comando `minutes doctor`.
- `minutes doctor` validando o ambiente: versão do Node (`>= 22.19`), presença
  e execução de `ffmpeg`/`ffprobe`, `OPENROUTER_API_KEY` presente, diretórios
  `meetings/` e `persons/` criáveis/graváveis, caminho do SQLite
  (`data/minutes.sqlite`) e opcional `--json` para saída legível por máquina.
- Estrutura inicial de pastas do projeto (`src/`, `test/`, `data/`, `meetings/`,
  `persons/` ignoradas ou criadas sob demanda conforme decisão).
- Primeiro teste automatizado (`npm test`) cobrindo config/doctor (ex.: env sem
  `OPENROUTER_API_KEY` falha; com env válido passa).

## Entregáveis

- `package.json` (scripts `minutes`, `test`, `typecheck`/`build`), `tsconfig.json`
- `.env.example`, `.gitignore`
- `src/config.ts`, `src/cli.ts`, `src/doctor.ts`
- `test/config.test.ts` (ou equivalente)
- `README.md` curto com comandos básicos (opcional, mas recomendado)

## Como testar via CLI

```bash
# 1) ajuda
npm run minutes -- --help
# deve listar os comandos disponíveis e sair com código 0

# 2) ambiente válido (com OPENROUTER_API_KEY no .env/ambiente)
npm run minutes -- doctor
# deve mostrar OK para node, ffmpeg, ffprobe, OPENROUTER_API_KEY, DB e dirs
# exit code 0

# 3) saída JSON
npm run minutes -- doctor --json
# JSON com { ok: true, checks: [ { name, ok, detail } ] }

# 4) ambiente inválido
OPENROUTER_API_KEY= npm run minutes -- doctor
# deve reportar OPENROUTER_API_KEY ausente e sair com código != 0

# 5) testes automatizados
npm test
```

## Critérios de aceite

- [x] `minutes --help` funciona e mostra os comandos da fase atual.
- [x] `minutes doctor` checa Node, ffmpeg, ffprobe, chave, diretórios e SQLite.
- [x] `doctor --json` retorna JSON válido e exit code coerente (`0` se tudo OK,
      `!= 0` caso contrário).
- [x] Config inválida falha cedo com mensagem acionável (sem stack trace).
- [x] `npm test` passa sem rede e sem créditos OpenRouter.
- [x] `.env.example` contém `OPENROUTER_API_KEY` (e não `OPENAI_API_KEY`).

## O que foi entregue

- `package.json`: `type: module`, bin `minutes` (`dist/cli.js`), scripts
  `minutes` (`tsx src/cli.ts`), `test` (`vitest run`), `typecheck` (`tsc --noEmit`)
  e `build` (`tsc -p tsconfig.build.json && chmod +x dist/cli.js`); devDependencies
  `typescript`, `tsx`, `vitest`, `@types/node`.
- `tsconfig.json` (estrito, `NodeNext`, `noEmit`) e `tsconfig.build.json`
  (emite `dist/`).
- `.env.example` com todas as variáveis de `docs/spec.md` §9, começando por
  `OPENROUTER_API_KEY`; `.gitignore` ignora `.env`, `node_modules/`, `dist/`,
  `data/`, `meetings/` e `persons/`.
- `src/config.ts`: `loadConfig()` com defaults/validação de tipos, enums,
  limites de chunks e thresholds, `loadEnv()`/`parseEnvFile()` (`.env` com
  precedência do ambiente do processo, inclusive valores vazios) e `ConfigError`.
- `src/doctor.ts`: `runDoctor()` com checks `node` (>= 22.19), `ffmpeg`,
  `ffprobe`, `openrouter_api_key`, `meetings_dir`, `persons_dir` e `db`;
  diretórios são criados sob demanda e verificados como graváveis.
- `src/cli.ts`: `runCli()` com `--help`/`-h`/`help`, `--version`, comando
  `doctor` com `--json`, mensagens em pt-BR e códigos de saída 0 (OK), 1
  (ambiente/config inválidos) e 2 (uso/comando desconhecido).
- Testes: `test/config.test.ts` e `test/doctor.test.ts` (14 testes, offline,
  sem rede nem créditos, com probe de comandos injetado).
- Verificado via CLI: `--help`, `doctor` com chave presente (7/7 OK, exit 0),
  `doctor --json` com `OPENROUTER_API_KEY` vazio (JSON `ok:false`, exit 1),
  `npm test` (14/14), `npm run typecheck` e `npm run build`.

## O que aprendemos

- Node 24 tem `process.loadEnvFile`, mas fizemos um parser próprio de `.env`
  para mesclar com um objeto de ambiente injetável (testes determinísticos) e
  garantir que uma variável vazia no ambiente (`OPENROUTER_API_KEY=`) vença o
  `.env` e seja reportada como ausente.
- O `doctor` não deve exigir `OPENROUTER_API_KEY` no parse da config: ele
  carrega a config com `requireApiKey: false` e transforma a ausência da chave
  em um check falho (exit 1), mantendo o diagnóstico completo; demais comandos
  usarão o default `requireApiKey: true` e falharão cedo.
- Checks de `ffmpeg`/`ffprobe` são injetáveis (`probeCommand`) para os testes
  rodarem offline e independentes do binário instalado, mas o default executa
  `<comando> -version` de verdade.
- `npm install` não rodou postinstall do esbuild por causa de `allowScripts`,
  mas `tsx`/`vitest` funcionaram porque os binários por plataforma
  (`@esbuild/linux-x64`) foram instalados normalmente.
