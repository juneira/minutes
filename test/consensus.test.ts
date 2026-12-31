import { describe, expect, it } from "vitest";
import {
  assertAgentDecision,
  classifyTurn,
  compareSensitiveTokens,
  extractSensitiveTokens,
  normalizeTextForComparison,
  NOT_UNDERSTOOD_MARKER,
  textSimilarity,
  validateAgentDecision,
} from "../src/pipeline/consensus.js";

describe("consensus normalization and similarity", () => {
  it("normalizes case, punctuation, accents and whitespace", () => {
    expect(normalizeTextForComparison("  Bom DIA, pessoal! ")).toBe("bom dia pessoal");
    expect(normalizeTextForComparison("Reunião — teste.")).toBe("reuniao teste");
    expect(textSimilarity("Bom dia, pessoal!", "bom dia pessoal")).toBe(1);
    expect(textSimilarity("reuniao teste", "Reunião teste.")).toBe(1);
    expect(textSimilarity("", "")).toBe(1);
    expect(textSimilarity("vamos comecar", "o orcamento esta aprovado")).toBeLessThan(0.5);
  });

  it("extracts numbers, proper names and negations as sensitive tokens", () => {
    expect(extractSensitiveTokens("O total é R$ 1.250,00 em 2026-12-30.")).toMatchObject({
      numbers: ["1.250,00", "2026-12-30"],
    });
    expect(extractSensitiveTokens("Marcelo e Ana Júlia chegaram.").names).toEqual([
      "ana",
      "julia",
      "marcelo",
    ]);
    expect(extractSensitiveTokens("Não podemos fazer isso.").negations).toEqual(["nao"]);
    expect(extractSensitiveTokens("Bom dia a todos").names).toEqual([]);
  });
});

describe("consensus classification", () => {
  const models = ["microsoft/mai-transcribe-2", "openai/whisper-large-v3-turbo", "elevenlabs/scribe-v2"];

  it("classifies full agreement as consensus", () => {
    const result = classifyTurn("t1", [
      { model: models[0]!, text: "Bom dia a todos." },
      { model: models[1]!, text: "bom dia a todos" },
      { model: models[2]!, text: "Bom dia a todos!" },
    ]);
    expect(result.classification).toBe("consensus");
    expect(result.decision).toBe("consensus");
    expect(result.needsAgent).toBe(false);
    expect(result.text.toLowerCase()).toContain("bom dia a todos");
    expect(result.similarities.every((pair) => pair.similarity >= 0.9)).toBe(true);
  });

  it("classifies 2/3 agreement as majority and audits minority", () => {
    const result = classifyTurn("t2", [
      { model: models[0]!, text: "vamos comecar a reuniao agora" },
      { model: models[1]!, text: "vamos comecar a reuniao agora." },
      { model: models[2]!, text: "o orcamento esta aprovado" },
    ]);
    expect(result.classification).toBe("majority");
    expect(result.decision).toBe("majority");
    expect(result.majorityModels).toEqual([models[0], models[1]]);
    expect(result.text).toContain("vamos comecar a reuniao agora");
    expect(result.alternativeTexts).toContain("o orcamento esta aprovado");
  });

  it("sends ordinary 3-way divergence to the agent", () => {
    const result = classifyTurn("t3", [
      { model: models[0]!, text: "vamos falar sobre o projeto" },
      { model: models[1]!, text: "o time terminou a tarefa" },
      { model: models[2]!, text: "precisamos revisar o documento" },
    ]);
    expect(result.classification).toBe("needs_agent");
    expect(result.needsAgent).toBe(true);
    expect(result.decision).toBeNull();
  });

  it("accepts 2-model agreement as consensus and sends 2-model divergence to agent", () => {
    const agree = classifyTurn("t4", [
      { model: "a", text: "vamos comecar a reuniao" },
      { model: "b", text: "vamos comecar a reuniao." },
    ]);
    expect(agree.decision).toBe("consensus");
    const disagree = classifyTurn("t5", [
      { model: "a", text: "vamos comecar a reuniao" },
      { model: "b", text: "o orcamento esta aprovado" },
    ]);
    expect(disagree.needsAgent).toBe(true);
  });

  it("never resolves divergent sensitive numbers by majority", () => {
    const result = classifyTurn("t6", [
      { model: models[0]!, text: "o total e 10 reais" },
      { model: models[1]!, text: "o total e 20 reais" },
      { model: models[2]!, text: "o total e 10 reais" },
    ]);
    expect(result.sensitive.divergent).toBe(true);
    expect(result.sensitive.numbersDivergent).toBe(true);
    expect(result.classification).toBe("sensitive_divergence");
    expect(result.decision).toBe("not_understood");
    expect(result.text).toBe("o total e [não entendido] reais");
    expect(result.text).not.toContain("10");
    expect(result.text).not.toContain("20");
    expect(result.needsAgent).toBe(false);
  });

  it("never resolves divergent proper names or negations by majority", () => {
    const names = classifyTurn("t7", [
      { model: models[0]!, text: "Marcelo chegou cedo" },
      { model: models[1]!, text: "Rafael chegou cedo" },
      { model: models[2]!, text: "Marcelo chegou cedo" },
    ]);
    expect(names.sensitive.namesDivergent).toBe(true);
    expect(names.decision).toBe("not_understood");
    expect(names.text).toBe("[não entendido] chegou cedo");
    expect(names.text).not.toContain("Marcelo");
    expect(names.text).not.toContain("Rafael");

    const negations = classifyTurn("t8", [
      { model: models[0]!, text: "podemos fazer isso" },
      { model: models[1]!, text: "nao podemos fazer isso" },
      { model: models[2]!, text: "podemos fazer isso" },
    ]);
    expect(negations.sensitive.negationsDivergent).toBe(true);
    expect(negations.decision).toBe("not_understood");
    expect(negations.text).toBe(NOT_UNDERSTOOD_MARKER);
  });

  it("handles empty and single-candidate turns", () => {
    const empty = classifyTurn("t9", [{ model: "a", text: "   " }]);
    expect(empty.decision).toBe("not_understood");
    expect(empty.text).toBe(NOT_UNDERSTOOD_MARKER);
    const single = classifyTurn("t10", [{ model: "a", text: "Bom dia." }]);
    expect(single.decision).toBe("consensus");
    expect(single.text).toBe("Bom dia.");
  });
});

describe("merge guardrail", () => {
  const turn = {
    turnId: "t1",
    label: "Person 1",
    candidates: {
      a: "vamos revisar o projeto novo",
      b: "vamos revisar o projeto",
      c: "precisamos revisar o projeto novo",
    },
  };

  it("accepts a decision supported by candidate tokens", () => {
    const result = validateAgentDecision(turn, {
      turnId: "t1",
      text: "vamos revisar o projeto novo",
      decision: "judged",
    });
    expect(result.ok).toBe(true);
    expect(() =>
      assertAgentDecision(turn, {
        turnId: "t1",
        text: "vamos revisar o projeto novo",
        decision: "judged",
      }),
    ).not.toThrow();
  });

  it("rejects invented tokens", () => {
    const result = validateAgentDecision(turn, {
      turnId: "t1",
      text: "vamos revisar o projeto elefante",
      decision: "judged",
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("tokens not supported");
  });

  it("rejects changed speaker labels", () => {
    const result = validateAgentDecision(turn, {
      turnId: "t1",
      text: "[Person 2] vamos revisar o projeto",
      decision: "judged",
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("speaker label changed");
  });

  it("requires marker/spans consistency", () => {
    const missingMarker = validateAgentDecision(turn, {
      turnId: "t1",
      text: "vamos revisar",
      decision: "not_understood",
    });
    expect(missingMarker.ok).toBe(false);
    expect(missingMarker.errors.join(" ")).toContain("[não entendido]");

    const markerWithoutSpans = validateAgentDecision(turn, {
      turnId: "t1",
      text: "[não entendido]",
      decision: "judged",
    });
    expect(markerWithoutSpans.ok).toBe(false);
    expect(markerWithoutSpans.errors.join(" ")).toContain("disputedSpans");

    const validMarker = validateAgentDecision(turn, {
      turnId: "t1",
      text: "[não entendido]",
      decision: "not_understood",
      disputedSpans: [{ alternatives: ["a", "b"], reason: "divergencia" }],
    });
    expect(validMarker.ok).toBe(true);
  });
});

describe("fuzzy proper-name handling", () => {
  it("does not treat small spelling variants as material name divergence", () => {
    const comparison = compareSensitiveTokens([
      { model: "a", text: "como foi virar Baldus Gate" },
      { model: "b", text: "como foi virar Baldur's Gate" },
    ]);
    expect(comparison.namesDivergent).toBe(false);
    expect(comparison.divergent).toBe(false);
  });

  it("still treats clearly different names as sensitive divergence", () => {
    const result = classifyTurn("t1", [
      { model: "a", text: "Marcelo chegou cedo" },
      { model: "b", text: "Rafael chegou cedo" },
    ]);
    expect(result.sensitive.namesDivergent).toBe(true);
    expect(result.decision).toBe("not_understood");
  });

  it("sends small shallower name variant turns to the agent instead of blocking", () => {
    const result = classifyTurn("t1", [
      {
        model: "a",
        text: "E Ana Júlia, como foi virar Baldus Gate, seu primeiro RPG?",
      },
      {
        model: "b",
        text: "E aí, Ana Júlia, como foi virar Baldur's Gate, seu primeiro RPG?",
      },
    ]);
    expect(result.sensitive.namesDivergent).toBe(false);
    expect(result.needsAgent).toBe(true);
  });
});
