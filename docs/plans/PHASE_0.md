# Fase 0 — Fundação e diagnóstico

- **Status**: ⬜ pendente (não iniciada)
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

- [ ] `minutes --help` funciona e mostra os comandos da fase atual.
- [ ] `minutes doctor` checa Node, ffmpeg, ffprobe, chave, diretórios e SQLite.
- [ ] `doctor --json` retorna JSON válido e exit code coerente (`0` se tudo OK,
      `!= 0` caso contrário).
- [ ] Config inválida falha cedo com mensagem acionável (sem stack trace).
- [ ] `npm test` passa sem rede e sem créditos OpenRouter.
- [ ] `.env.example` contém `OPENROUTER_API_KEY` (e não `OPENAI_API_KEY`).

## O que foi entregue

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**

## O que aprendemos

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**
