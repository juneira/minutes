# Fase 6 — Merge / consenso

- **Status**: ✅ concluída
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

- [x] `merge` roda em modo `--fake` sem rede e gera
      `transcript.merged.md` + `merge_report.json`.
- [x] 3 modelos com maioria ≥ 0,90 resolvem sem chamar o agente; minoria fica
      auditada no report.
- [x] Divergência material sem maioria vira `[não entendido]` (inline) com
      alternativas no report.
- [x] Token sensível divergente (número/data/nome/negação) nunca é escolhido
      por maioria simples.
- [x] Guardrail rejeita saída do agente com token novo/rótulo alterado e faz
      retry/fallback; auditoria registra a origem da decisão.
- [x] Agente nunca recebe áudio nem nome de modelo; só texto dos candidatos
      anonimizados A/B/C e `[Person N]`.
- [x] Rerun não duplica decisões/chamadas de agente.
- [x] `merge_report.json` contém entrada para todos os turnos.
- [x] `npm test` passa offline (113 testes).

## O que foi entregue

- `src/pipeline/consensus.ts`: normalização (case/pontuação/acentos),
  similaridade por Levenshtein de tokens, threshold 0,90, classificação
  `consensus`/`majority`/`sensitive_divergence`/`needs_agent`, extração de
  tokens sensíveis (números/datas/valores, nomes próprios, negações), escolha
  determinística de representante/maioria e guardrail
  `validateAgentDecision`/`assertAgentDecision` (tokens fora da união, rótulo
  alterado, marcador/spans inconsistentes).
- `src/agents/merge.ts`: prompt versionado (`MERGE_PROMPT_VERSION = "merge.v1"`),
  anonimização determinística A/B/C por `turnId` (hash), janelas de turnos
  (`≤ 6` turnos/`6000` chars), persistência durável de decisões em
  `derived/merge/decisions*.json`, extensão `minutes.merge` com ferramentas
  `get_turn_candidates` e `record_merge_decision` (schemas `pi-schema`,
  `structuredOutputSchema`, guardrail, `replay: "safe"`).
- `src/agents/models.ts`: validação offline de modelo contra catálogo OpenRouter
  do `pi-ai` (`openrouterProvider()`) e criação de `Models` com OpenRouter.
- `src/prompts/merge.v1.md`: prompt em pt-BR com regras de consenso, tokens
  sensíveis, `[não entendido]`, `[Person N]`, guardrail e uso das ferramentas.
- `src/merge.ts`: `mergeMeeting` — exige `alignment` + `clusters`/`link`,
  pré-classificação determinística, modo `--fake` (fixtures/fallback),
  agente real em conversa-filha `ownership` da pipeline com modelo
  `MINUTES_CHAT_MODEL_MERGE`, `maxTurns`, decisões persistidas por janela,
  fallback determinístico se o agente não registrar decisão válida, montagem de
  `transcript.merged.md` (`[HH:MM:SS] [Person N]: texto`), `merge_report.json`
  completo (candidatos por modelo, similaridades, tokens sensíveis, decisão,
  origem, spans divergentes, warning/auditoria), agregação de custo do agente
  via `pi.usage` da conversa, idempotência por `inputHash`
  (`alignmentInputHash` + turnos + modo/modelo + `merge.v1` + `consensus.v4`) e
  atualização de `MeetingDoc.merge`/status `identifying`.
- `src/cli.ts`: `minutes merge <meetingId> [--fake]` e
  `minutes show <meetingId> --format merged [--json]` (transcript ou report).
- `src/ingest.ts`: `status --json` agora inclui o bloco `merge` do doc.
- `src/doctor.ts`: check `chat_model_merge` (valida ID no catálogo OpenRouter
  quando configurado; warning quando vazio).
- `src/durable/storage.ts`: `openMinutesHarness` aceita `extensions` e `models`
  customizados (necessário para registrar a extensão do agente de merge e usar
  `openrouterProvider()`).
- `.env.example`: sugestão validada `MINUTES_CHAT_MODEL_MERGE=deepseek/deepseek-v4.1-flash-1214`.
- Testes/fixtures: `test/consensus.test.ts`, `test/merge-agent.test.ts`,
  `test/merge.test.ts`, `test/fixtures/merge/fake-decisions.json` — 113 testes.
- Validado em modo real com `deepseek/deepseek-v4.1-flash-1214` (1 turno divergente
  julgado pelo agente via tool calling; custo ~US$ 0,0010; transcript e report
  gerados corretamente). No fixture `test_meeting_2`, o pré-classificador
  resolveu 1 turno por maioria e marcou 3 por divergência de nomes sensíveis
  (`Baldur's Gate`/`Kevin`), sem chamar o agente.

## O que aprendemos

- **Modelo de chat escolhido**: `deepseek/deepseek-v4.1-flash-1214` (validado no
  catálogo OpenRouter do `pi-ai`; barato e com tool calling). O `.env.example`
  traz esse ID como sugestão; `doctor` valida o ID configurado contra o catálogo
  offline.
- Custo real medido: ~US$ 0,0010 para uma janela de 1 turno (inclui a chamada
  de `get_turn_candidates`/`record_merge_decision` via tool calling); o custo é
  lido de `pi.usage` da conversa do agente e somado ao custo de STT no
  `MeetingDoc.costUsd`.
- Tool calling do `pi-durable` funcionou de ponta a ponta com
  `openrouterProvider()`: o agente chamou `get_turn_candidates`, depois
  `record_merge_decision`, o guardrail validou e o transcript saiu com marcador
  inline no trecho divergente.
- A detecção de “nomes próprios” precisa ignorar palavras comuns
  capitalizadas no início de frase (ex.: `Hum`, `Foi`, `Então`); sem isso
  qualquer variação de filler virava divergência sensível. A lista de palavras
  comuns foi ampliada; nomes reais (`Marcelo`, `Ana`, `Kevin`, `Baldur's Gate`)
  continuam sensíveis e nunca são decididos por maioria simples.
- `inputHash` inclui versão do prompt (`merge.v1`), versão do consenso
  (`consensus.v4`), modo/modelo e turnos/candidatos: mudanças de algoritmo ou
  de modelo forçam reprocessamento, e reruns idênticos não chamam o agente.
- Decisões do agente são persistidas por janela antes de montar o relatório;
  crash no meio reaproveita janelas já decididas. Se o agente esgotar turnos ou
  não chamar a ferramenta, o host aplica fallback determinístico
  `[não entendido]` com warning auditado.
