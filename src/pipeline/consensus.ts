export const NOT_UNDERSTOOD_MARKER = "[não entendido]";
export const CONSENSUS_VERSION = "consensus.v4";
export const CONSENSUS_SIMILARITY_THRESHOLD = 0.9;

export type MergeDecisionKind =
  | "consensus"
  | "majority"
  | "judged"
  | "not_understood";

export interface ConsensusCandidate {
  model: string;
  text: string;
}

export interface CandidateSimilarity {
  a: string;
  b: string;
  similarity: number;
}

export interface SensitiveTokenSets {
  numbers: string[];
  names: string[];
  negations: string[];
}

export interface SensitiveComparison {
  divergent: boolean;
  numbersDivergent: boolean;
  namesDivergent: boolean;
  negationsDivergent: boolean;
  byCandidate: Record<string, SensitiveTokenSets>;
}

export interface DisputedSpan {
  startS?: number;
  endS?: number;
  alternatives?: string[];
  reason?: string;
}

export interface AgentTurnDecision {
  turnId: string;
  text: string;
  decision: MergeDecisionKind;
  disputedSpans?: DisputedSpan[];
}

export type ConsensusClassification =
  | "consensus"
  | "majority"
  | "sensitive_divergence"
  | "needs_agent"
  | "not_understood";

export interface TurnConsensusResult {
  turnId: string;
  candidates: ConsensusCandidate[];
  similarities: CandidateSimilarity[];
  sensitive: SensitiveComparison;
  classification: ConsensusClassification;
  decision: MergeDecisionKind | null;
  text: string;
  chosenModel?: string;
  majorityModels?: string[];
  reason?: string;
  needsAgent: boolean;
  alternativeTexts: string[];
}

const NEGATIONS = new Set([
  "nao",
  "nunca",
  "jamais",
  "nem",
  "sem",
  "ninguem",
  "nada",
  "nenhum",
  "nenhuma",
]);

const COMMON_CAPITALIZED = new Set([
  "bom",
  "boa",
  "oi",
  "ola",
  "ei",
  "ah",
  "oh",
  "ahn",
  "hum",
  "entao",
  "mas",
  "ou",
  "e",
  "se",
  "isso",
  "isto",
  "esse",
  "essa",
  "este",
  "esta",
  "aquele",
  "aquela",
  "eu",
  "voce",
  "voces",
  "ele",
  "ela",
  "eles",
  "elas",
  "nos",
  "meu",
  "minha",
  "seu",
  "sua",
  "nosso",
  "nossa",
  "um",
  "uma",
  "uns",
  "umas",
  "o",
  "a",
  "os",
  "as",
  "de",
  "do",
  "da",
  "dos",
  "das",
  "em",
  "no",
  "na",
  "nos",
  "nas",
  "por",
  "para",
  "com",
  "sem",
  "sobre",
  "entre",
  "ate",
  "sim",
  "nao",
  "ok",
  "beleza",
  "legal",
  "tudo",
  "bem",
  "mal",
  "hoje",
  "ontem",
  "amanha",
  "aqui",
  "la",
  "ai",
  "qual",
  "que",
  "quem",
  "como",
  "quando",
  "onde",
  "porque",
  "obrigado",
  "obrigada",
  "vamos",
  "vai",
  "vao",
  "vou",
  "tem",
  "temos",
  "tinha",
  "teve",
  "foi",
  "era",
  "ser",
  "estar",
  "sou",
  "somos",
  "estou",
  "esta",
  "estao",
  "estava",
  "fui",
  "foram",
  "posso",
  "pode",
  "podemos",
  "deve",
  "devemos",
  "quero",
  "queremos",
  "preciso",
  "precisamos",
  "falar",
  "falo",
  "falou",
  "fala",
  "faz",
  "fazemos",
  "fiz",
  "feito",
  "fazendo",
  "fazer",
  "acho",
  "acha",
  "achamos",
  "achei",
  "muito",
  "mais",
  "menos",
  "pouco",
  "tambem",
  "so",
  "ja",
  "ainda",
  "agora",
  "depois",
  "antes",
  "primeiro",
  "segundo",
  "cara",
  "gente",
  "pessoal",
  "filho",
  "dia",
  "tarde",
  "noite",
  "semana",
  "reuniao",
  "teste",
  "audio",
  "voz",
  "microfone",
  "logan",
  "login",
  "projeto",
  "documento",
  "tarefa",
  "time",
  "orcamento",
]);

function stripDiacritics(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export function normalizeTextForComparison(text: string): string {
  return stripDiacritics(text)
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function tokenizeNormalized(text: string): string[] {
  const normalized = normalizeTextForComparison(text);
  return normalized ? normalized.split(" ") : [];
}

function levenshteinDistance(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let previous = new Array<number>(b.length + 1);
  let current = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) previous[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + cost,
      );
    }
    [previous, current] = [current, previous];
  }
  return previous[b.length]!;
}

export function textSimilarity(a: string, b: string): number {
  const tokensA = tokenizeNormalized(a);
  const tokensB = tokenizeNormalized(b);
  if (tokensA.length === 0 && tokensB.length === 0) return 1;
  const maxLength = Math.max(tokensA.length, tokensB.length);
  if (maxLength === 0) return 1;
  return 1 - levenshteinDistance(tokensA, tokensB) / maxLength;
}

export function extractSensitiveTokens(text: string): SensitiveTokenSets {
  const numbers = new Set<string>();
  const names = new Set<string>();
  const negations = new Set<string>();

  const numberPattern = /\d+(?:[.,:/\\-]\d+)*/g;
  for (const match of text.matchAll(numberPattern)) {
    numbers.add(match[0]);
  }

  const wordPattern = /[\p{L}][\p{L}\p{M}'-]*/gu;
  let wordIndex = 0;
  for (const match of text.matchAll(wordPattern)) {
    const rawWord = match[0];
    const normalized = stripDiacritics(rawWord).toLowerCase();
    if (NEGATIONS.has(normalized)) negations.add(normalized);
    const isCapitalized = /^[\p{Lu}]/u.test(rawWord);
    if (
      isCapitalized &&
      rawWord.length >= 2 &&
      !COMMON_CAPITALIZED.has(normalized)
    ) {
      names.add(normalized.replace(/['-]/g, ""));
    }
    wordIndex += 1;
  }
  void wordIndex;

  return {
    numbers: [...numbers].sort(),
    names: [...names].sort(),
    negations: [...negations].sort(),
  };
}

function setsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

function editDistanceStrings(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = 0; i <= a.length; i += 1) dp[i]![0] = i;
  for (let j = 0; j <= b.length; j += 1) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[a.length]![b.length]!;
}

function namesAllowableEdit(name: string): number {
  if (name.length >= 8) return 2;
  if (name.length >= 4) return 1;
  return 0;
}

/** Proper names match when they are equal or differ only by a small spelling/typo edit. */
function nameSetsFuzzyEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 && b.length === 0) return true;
  if (a.length === 0 || b.length === 0) return false;
  const used = new Set<number>();
  for (const nameA of a) {
    let matched = false;
    for (let i = 0; i < b.length; i += 1) {
      if (used.has(i)) continue;
      const nameB = b[i]!;
      const limit = Math.max(namesAllowableEdit(nameA), namesAllowableEdit(nameB));
      if (nameA === nameB || editDistanceStrings(nameA, nameB) <= limit) {
        used.add(i);
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return used.size === b.length;
}

export function compareSensitiveTokens(
  candidates: readonly ConsensusCandidate[],
): SensitiveComparison {
  const byCandidate: Record<string, SensitiveTokenSets> = {};
  for (const candidate of candidates) {
    byCandidate[candidate.model] = extractSensitiveTokens(candidate.text);
  }
  if (candidates.length <= 1) {
    return {
      divergent: false,
      numbersDivergent: false,
      namesDivergent: false,
      negationsDivergent: false,
      byCandidate,
    };
  }
  const first = byCandidate[candidates[0]!.model]!;
  let numbersDivergent = false;
  let namesDivergent = false;
  let negationsDivergent = false;
  for (const candidate of candidates.slice(1)) {
    const current = byCandidate[candidate.model]!;
    if (!setsEqual(current.numbers, first.numbers)) numbersDivergent = true;
    if (!nameSetsFuzzyEqual(current.names, first.names)) namesDivergent = true;
    if (!setsEqual(current.negations, first.negations)) negationsDivergent = true;
  }
  return {
    divergent: numbersDivergent || namesDivergent || negationsDivergent,
    numbersDivergent,
    namesDivergent,
    negationsDivergent,
    byCandidate,
  };
}

function chooseRepresentative(
  candidates: readonly ConsensusCandidate[],
  groupModels: readonly string[],
  similarities: readonly CandidateSimilarity[],
): ConsensusCandidate {
  const group = candidates.filter((candidate) => groupModels.includes(candidate.model));
  let best = group[0]!;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const candidate of group) {
    let score = 0;
    for (const other of group) {
      if (other.model === candidate.model) continue;
      score +=
        similarities.find(
          (pair) =>
            (pair.a === candidate.model && pair.b === other.model) ||
            (pair.a === other.model && pair.b === candidate.model),
        )?.similarity ?? 0;
    }
    if (
      score > bestScore + 1e-12 ||
      (Math.abs(score - bestScore) <= 1e-12 &&
        tokenizeNormalized(candidate.text).length >
          tokenizeNormalized(best.text).length)
    ) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}

function similarityGroups(
  candidates: readonly ConsensusCandidate[],
  similarities: readonly CandidateSimilarity[],
): string[][] {
  const parent = new Map<string, string>();
  for (const candidate of candidates) parent.set(candidate.model, candidate.model);
  const find = (key: string): string => {
    let root = key;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let current = key;
    while (parent.get(current) !== root) {
      const next = parent.get(current)!;
      parent.set(current, root);
      current = next;
    }
    return root;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const pair of similarities) {
    if (pair.similarity >= CONSENSUS_SIMILARITY_THRESHOLD) union(pair.a, pair.b);
  }
  const groups = new Map<string, string[]>();
  for (const candidate of candidates) {
    const root = find(candidate.model);
    const list = groups.get(root) ?? [];
    list.push(candidate.model);
    groups.set(root, list);
  }
  return [...groups.values()].sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!));
}


function sensitiveTokenSetsUnionAndIntersection(
  candidates: readonly ConsensusCandidate[],
): { union: Set<string>; intersection: Set<string> } {
  const perCandidate = candidates.map((candidate) => {
    const tokens = extractSensitiveTokens(candidate.text);
    return new Set<string>([
      ...tokens.numbers.map((token) => `n:${token}`),
      ...tokens.names.map((token) => `w:${token}`),
      ...tokens.negations.map((token) => `g:${token}`),
    ]);
  });
  const union = new Set<string>();
  for (const set of perCandidate) for (const token of set) union.add(token);
  const intersection = new Set<string>();
  if (perCandidate.length > 0) {
    for (const token of perCandidate[0]!) {
      if (perCandidate.every((set) => set.has(token))) intersection.add(token);
    }
  }
  return { union, intersection };
}

function replaceDisputedSensitiveTokens(
  text: string,
  disputed: ReadonlySet<string>,
): { text: string; replaced: boolean } {
  if (disputed.size === 0) return { text, replaced: false };
  const tokenPattern = /[\p{L}][\p{L}\p{M}'-]*|\d+(?:[.,:/\\-]\d+)*/gu;
  let replaced = false;
  let result = "";
  let cursor = 0;
  let lastWasMarker = false;
  for (const match of text.matchAll(tokenPattern)) {
    const raw = match[0];
    const index = match.index ?? 0;
    const normalizedWord = stripDiacritics(raw).toLowerCase();
    const isNumeric = /^\d/.test(raw);
    const sensitiveKey = isNumeric
      ? `n:${raw}`
      : NEGATIONS.has(normalizedWord)
        ? `g:${normalizedWord}`
        : /^[\p{Lu}]/u.test(raw) &&
            raw.length >= 2 &&
            !COMMON_CAPITALIZED.has(normalizedWord)
          ? `w:${normalizedWord}`
          : undefined;
    const between = text.slice(cursor, index);
    if (sensitiveKey && disputed.has(sensitiveKey)) {
      if (lastWasMarker && /^\s*$/.test(between)) {
        // Collapse adjacent disputed tokens separated only by whitespace into one marker.
      } else {
        result += between;
        if (lastWasMarker) result += " ";
        result += NOT_UNDERSTOOD_MARKER;
      }
      lastWasMarker = true;
      replaced = true;
      cursor = index + raw.length;
    } else {
      result += between + raw;
      lastWasMarker = false;
      cursor = index + raw.length;
    }
  }
  result += text.slice(cursor);
  return { text: result.replace(/\s+/g, " ").trim(), replaced };
}

export function classifyTurn(
  turnId: string,
  rawCandidates: readonly ConsensusCandidate[],
): TurnConsensusResult {
  const candidates = rawCandidates
    .filter((candidate) => candidate.text.trim().length > 0)
    .sort((a, b) => a.model.localeCompare(b.model));
  const alternativeTexts = [
    ...new Set(candidates.map((candidate) => candidate.text.trim())),
  ];

  if (candidates.length === 0) {
    return {
      turnId,
      candidates: [],
      similarities: [],
      sensitive: compareSensitiveTokens([]),
      classification: "not_understood",
      decision: "not_understood",
      text: NOT_UNDERSTOOD_MARKER,
      reason: "no_candidates",
      needsAgent: false,
      alternativeTexts: [],
    };
  }

  const similarities: CandidateSimilarity[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      similarities.push({
        a: candidates[i]!.model,
        b: candidates[j]!.model,
        similarity: Math.round(textSimilarity(candidates[i]!.text, candidates[j]!.text) * 1e6) / 1e6,
      });
    }
  }
  const sensitive = compareSensitiveTokens(candidates);
  const groups = candidates.length > 1 ? similarityGroups(candidates, similarities) : [candidates.map((c) => c.model)];

  if (sensitive.divergent) {
    const reasons: string[] = [];
    if (sensitive.numbersDivergent) reasons.push("numbers");
    if (sensitive.namesDivergent) reasons.push("names");
    if (sensitive.negationsDivergent) reasons.push("negations");
    const majorityGroup = groups.find((group) => group.length >= 2);
    if (majorityGroup) {
      const representative = chooseRepresentative(candidates, majorityGroup, similarities);
      const { union, intersection } = sensitiveTokenSetsUnionAndIntersection(candidates);
      const disputed = new Set<string>();
      for (const token of union) {
        if (!intersection.has(token)) disputed.add(token);
      }
      const replaced = replaceDisputedSensitiveTokens(representative.text, disputed);
      const mustBlockMajority = sensitive.negationsDivergent && !replaced.replaced;
      if (mustBlockMajority) {
        return {
          turnId,
          candidates,
          similarities,
          sensitive,
          classification: "sensitive_divergence",
          decision: "not_understood",
          text: NOT_UNDERSTOOD_MARKER,
          reason: `sensitive_token_divergence:${reasons.join(",")}`,
          needsAgent: false,
          alternativeTexts,
        };
      }
      return {
        turnId,
        candidates,
        similarities,
        sensitive,
        classification: "sensitive_divergence",
        decision: replaced.replaced ? "not_understood" : "majority",
        text: replaced.replaced ? replaced.text : representative.text.trim(),
        chosenModel: representative.model,
        majorityModels: majorityGroup,
        reason: `sensitive_token_divergence:${reasons.join(",")}`,
        needsAgent: false,
        alternativeTexts,
      };
    }
    return {
      turnId,
      candidates,
      similarities,
      sensitive,
      classification: "sensitive_divergence",
      decision: "not_understood",
      text: NOT_UNDERSTOOD_MARKER,
      reason: `sensitive_token_divergence:${reasons.join(",")}`,
      needsAgent: false,
      alternativeTexts,
    };
  }

  if (candidates.length === 1) {
    return {
      turnId,
      candidates,
      similarities,
      sensitive,
      classification: "consensus",
      decision: "consensus",
      text: candidates[0]!.text.trim(),
      chosenModel: candidates[0]!.model,
      reason: "single_candidate",
      needsAgent: false,
      alternativeTexts,
    };
  }

  const largest = groups[0]!;
  if (largest.length === candidates.length) {
    const representative = chooseRepresentative(candidates, largest, similarities);
    return {
      turnId,
      candidates,
      similarities,
      sensitive,
      classification: "consensus",
      decision: "consensus",
      text: representative.text.trim(),
      chosenModel: representative.model,
      majorityModels: largest,
      needsAgent: false,
      alternativeTexts,
    };
  }
  if (largest.length >= 2) {
    const representative = chooseRepresentative(candidates, largest, similarities);
    return {
      turnId,
      candidates,
      similarities,
      sensitive,
      classification: "majority",
      decision: "majority",
      text: representative.text.trim(),
      chosenModel: representative.model,
      majorityModels: largest,
      needsAgent: false,
      alternativeTexts,
    };
  }
  return {
    turnId,
    candidates,
    similarities,
    sensitive,
    classification: "needs_agent",
    decision: null,
    text: "",
    needsAgent: true,
    alternativeTexts,
  };
}

export interface GuardrailTurnContext {
  turnId: string;
  label: string;
  candidates: Record<string, string>;
}

export interface GuardrailResult {
  ok: boolean;
  errors: string[];
}

export function validateAgentDecision(
  turn: GuardrailTurnContext,
  decision: AgentTurnDecision,
): GuardrailResult {
  const errors: string[] = [];
  if (decision.turnId !== turn.turnId) {
    errors.push(`turnId mismatch: ${decision.turnId} != ${turn.turnId}`);
  }
  const text = decision.text.trim();
  if (!text) errors.push("empty decision text");
  const markerRegex = /\[\s*n[aã]o\s+entendido\s*\]/gi;
  const hasMarker = markerRegex.test(text);
  markerRegex.lastIndex = 0;

  if (decision.decision === "not_understood" && !hasMarker) {
    errors.push("not_understood decision must include [não entendido]");
  }
  if (decision.decision !== "not_understood" && hasMarker && !(decision.disputedSpans?.length)) {
    errors.push("text contains [não entendido] without disputedSpans");
  }

  for (const labelMatch of text.matchAll(/\[Person\s+(\d+)\]/gi)) {
    const found = `Person ${labelMatch[1]}`;
    if (found !== turn.label) {
      errors.push(`speaker label changed: ${found} != ${turn.label}`);
    } else {
      errors.push("speaker label must not appear in decision text");
    }
  }

  const unionTokens = new Set<string>();
  for (const candidateText of Object.values(turn.candidates)) {
    for (const token of tokenizeNormalized(candidateText)) unionTokens.add(token);
  }
  const textWithoutMarker = text.replace(markerRegex, " ").replace(markerRegex, " ");
  const decisionTokens = tokenizeNormalized(textWithoutMarker);
  const unknownTokens = decisionTokens.filter((token) => !unionTokens.has(token));
  if (unknownTokens.length > 0) {
    errors.push(`tokens not supported by candidates: ${[...new Set(unknownTokens)].join(", ")}`);
  }

  return { ok: errors.length === 0, errors };
}

export class MergeGuardrailError extends Error {
  readonly errors: string[];
  constructor(message: string, errors: string[]) {
    super(message);
    this.name = "MergeGuardrailError";
    this.errors = errors;
  }
}

export function assertAgentDecision(
  turn: GuardrailTurnContext,
  decision: AgentTurnDecision,
): void {
  const result = validateAgentDecision(turn, decision);
  if (!result.ok) {
    throw new MergeGuardrailError(
      `Guardrail rejected decision for ${turn.turnId}: ${result.errors.join("; ")}`,
      result.errors,
    );
  }
}
