# Fase 6 — Merge / consenso

- **Status**: ⬜ pendente (não iniciada)
- **Depende de**: Fase 5 (clusters) e Fase 2–4; valida modelo de chat
- **Referências**: `docs/spec.md` §5.5, §6; `architecture.md` §5, §7, §12

## O que queríamos entregar

Consolidar os candidatos dos três modelos em um transcript com rótulos
`[Person N]`, resolvendo divergências e marcando `[não entendido]` com
auditoria:

- **Validação do modelo de chat**: escolher/validar `MINUTES_CHAT_MODEL_MERGE`
  no catálogo OpenRouter do `pi-ai` (suporte a tool calling e bom em pt-BR);
  configurável via env; `minutes doctor` valida presença do ID.
- Módulo determinístico `src/pipeline/consensus.ts`:
  - normalização para comparação (minúsculas, pontuação, espaços);
  - similaridade par a par (tokens/bigramas), maioria 2/3 com threshold 0,90
    (e 2/2 em modo degradado), detecção de tokens sensíveis (números, datas,
    valores, nomes próprios, negação);
  - classificação por turno: consenso determinístico vs. enviar ao agente vs.
    `[não entendido]` quando sensível divergente.
- Agente de merge em conversa-filha `agents.merge` (ownership da pipeline):
  - ferramentas `get_turn_candidates(windowId)` e
    `record_merge_decision(windowId, turns[])` com schema validado
    (`pi-schema`/`structuredOutputSchema`);
  - recebe janelas de turnos (≤ ~2.000 tokens) com candidatos A/B/C
    anonimizados, rótulo `[Person N]` e timestamps; **nunca** áudio e **nunca**
    identidade dos modelos;
  - prompt versionado (`src/prompts/merge.v1.md`) com regras: não inventar
    tokens, não alterar rótulo, marcar divergência material como
    `[não entendido]`;
  - guardrail: rejeita decisão com token novo fora da união dos candidatos,
    rótulo alterado ou marcador inconsistente; retry com limite; fallback
    determinístico (maioria ou `[não entendido]`).
- Comando `minutes merge <meetingId> [--fake]`:
  - exige `link` concluído (ou roda `consensus` com clusters existentes);
  - executa pré-classificação + agente (quando necessário) de forma durável
    (submissões com `requestId` determinísticos, `SubmissionSettled`);
  - grava `transcript.merged.md` e `merge_report.json`;
  - atualiza `MeetingDoc.merge`/status; rerun idempotente (não reenvia janelas
    já decididas);
  - `--fake` usa fixtures de decisões/agentes para testar CLI sem créditos.
- Inspeção: `minutes show <meetingId> --format merged` e resumo de decisões
  (`consensus/majority/judged/not_understood`) em `status --json`.
- Testes: similaridade/maioria, tokens sensíveis, schema/guardrail (inventou
  texto/rótulo → rejeitado), fallback determinístico, agente fake, audit de
  `merge_report.json`.

## Entregáveis

- `src/pipeline/consensus.ts`
- `src/agents/merge.ts` + `src/prompts/merge.v1.md`
- `src/merge.ts`
- `src/cli.ts` (`merge`, `show --format merged`)
- `test/consensus.test.ts`, `test/merge-agent.test.ts` (com modelo/fake),
  `test/fixtures/merge/*`

## Como testar via CLI

```bash
# 1) modo fake (sem créditos): divergência controlada
npm run minutes -- merge 2026_12_30_<hash> --fake
npm run minutes -- show 2026_12_30_<hash> --format merged
# esperado:
#   [HH:MM:SS] [Person 1]: ...
#   trecho divergente marcado como [não entendido]
# e merge_report.json com candidatos, similaridade e decisão por turno

# 2) modo real (usa modelo de chat configurado no .env)
npm run minutes -- status 2026_12_30_<hash> --json
# conferir merge.turns/consensusTurns/notUnderstoodTurns e custo

# 3) rerun idempotente
npm run minutes -- merge 2026_12_30_<hash>
# não deve criar novas submissões para janelas já decididas

# 4) guardrail (fixture/teste)
npm test
# deve incluir caso "agente tenta inventar texto" -> rejeitado/fallback

# 5) diagnóstico do modelo
npm run minutes -- doctor
# confirma MINUTES_CHAT_MODEL_MERGE presente
```

## Critérios de aceite

- [ ] `merge` roda em modo `--fake` sem rede e gera
      `transcript.merged.md` + `merge_report.json`.
- [ ] 3 modelos com maioria ≥ 0,90 resolvem sem chamar o agente; minoria fica
      auditada no report.
- [ ] Divergência material sem maioria vira `[não entendido]` (inline) com
      alternativas no report.
- [ ] Token sensível divergente (número/data/nome/negação) nunca é escolhido
      por maioria simples.
- [ ] Guardrail rejeita saída do agente com token novo/rótulo alterado e faz
      retry/fallback; auditoria registra a origem da decisão.
- [ ] Agente nunca recebe áudio nem nome de modelo; só texto dos candidatos e
      `[Person N]`.
- [ ] Rerun não duplica decisões/chamadas de agente.
- [ ] `merge_report.json` contém entrada para todos os turnos.
- [ ] `npm test` passa offline (com fixtures/fake).

## O que foi entregue

> Preencher ao concluir a fase. **Atualmente: nada — fase não iniciada.**

## O que aprendemos

> Preencher ao concluir a fase (incluir: modelo de chat escolhido, custo/tokens
> por reunião, qualidade em pt-BR, ajustes de prompt/guardrail).
> **Atualmente: nada — fase não iniciada.**
