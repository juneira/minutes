export interface NormalizedSegment {
  startS: number;
  endS: number;
  text: string;
  speaker?: number;
}

export interface NormalizedWord {
  word: string;
  startS: number;
  endS: number;
  speaker?: number;
}

export interface NormalizedUsage {
  seconds: number;
  costUsd: number;
}

export interface NormalizedChunkResult {
  text: string;
  segments: NormalizedSegment[];
  words: NormalizedWord[];
  speakerLabels: number[];
  usage: NormalizedUsage;
  generationId: string;
  language?: string;
}

export interface NormalizeContext {
  chunkStartS: number;
  chunkEndS: number;
  generationId?: string;
  modelId?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function roundTime(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function parseSpeaker(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string") {
    const match = /^[Ss]?(\d+)$/.exec(value.trim());
    if (match) return Number(match[1]);
  }
  return undefined;
}

function readTimeRange(
  record: Record<string, unknown>,
  defaults: { start?: number; end?: number },
): { start: number; end: number } {
  const start =
    asNumber(record.start) ??
    asNumber(record.startS) ??
    asNumber(record.start_time) ??
    defaults.start ??
    0;
  const end =
    asNumber(record.end) ??
    asNumber(record.endS) ??
    asNumber(record.end_time) ??
    defaults.end ??
    start;
  return { start, end: Math.max(start, end) };
}

export function normalizeSttResponse(
  raw: unknown,
  context: NormalizeContext,
): NormalizedChunkResult {
  const root = asRecord(raw) ?? {};
  const chunkDurationS = Math.max(0, context.chunkEndS - context.chunkStartS);
  const offset = context.chunkStartS;

  const segments: NormalizedSegment[] = [];
  for (const item of asArray(root.segments)) {
    const record = asRecord(item);
    if (!record) continue;
    const { start, end } = readTimeRange(record, {});
    const text = String(record.text ?? record.segment ?? "").trim();
    const speaker = parseSpeaker(record.speaker ?? record.speaker_id ?? record.speakerId);
    const segment: NormalizedSegment = {
      startS: roundTime(offset + start),
      endS: roundTime(offset + end),
      text,
    };
    if (speaker !== undefined) segment.speaker = speaker;
    segments.push(segment);
  }

  const words: NormalizedWord[] = [];
  for (const item of asArray(root.words)) {
    const record = asRecord(item);
    if (!record) continue;
    const text = String(record.word ?? record.text ?? "").trim();
    const { start, end } = readTimeRange(record, {});
    const speaker = parseSpeaker(record.speaker ?? record.speaker_id ?? record.speakerId);
    const word: NormalizedWord = {
      word: text,
      startS: roundTime(offset + start),
      endS: roundTime(offset + end),
    };
    if (speaker !== undefined) word.speaker = speaker;
    words.push(word);
  }

  const labelSet = new Set<number>();
  for (const item of asArray(root.speaker_labels ?? root.speakerLabels)) {
    const label = parseSpeaker(item);
    if (label !== undefined) labelSet.add(label);
  }
  for (const segment of segments) {
    if (segment.speaker !== undefined) labelSet.add(segment.speaker);
  }
  for (const word of words) {
    if (word.speaker !== undefined) labelSet.add(word.speaker);
  }
  const speakerLabels = [...labelSet].sort((a, b) => a - b);

  let text = String(root.text ?? "").trim();
  if (!text) {
    const fromSegments = segments
      .map((segment) => segment.text)
      .filter(Boolean)
      .join(" ");
    text =
      fromSegments ||
      words
        .map((word) => word.word)
        .filter(Boolean)
        .join(" ")
        .trim();
  }

  const usageRecord = asRecord(root.usage) ?? {};
  const usageSeconds =
    asNumber(usageRecord.seconds) ??
    asNumber(usageRecord.duration) ??
    asNumber(root.duration) ??
    chunkDurationS;
  const usageCost =
    asNumber(usageRecord.cost) ??
    asNumber(usageRecord.costUsd) ??
    asNumber(usageRecord.total_cost) ??
    0;

  const generationId = String(
    context.generationId ??
      root.generationId ??
      root.generation_id ??
      root.id ??
      "",
  );
  const language = typeof root.language === "string" ? root.language : undefined;

  return {
    text,
    segments,
    words,
    speakerLabels,
    usage: {
      seconds: usageSeconds,
      costUsd: usageCost,
    },
    generationId,
    ...(language !== undefined ? { language } : {}),
  };
}

export function mergeNormalizedChunks(
  left: NormalizedChunkResult,
  right: NormalizedChunkResult,
): NormalizedChunkResult {
  const segments = [...left.segments, ...right.segments].sort((a, b) => a.startS - b.startS);
  const words = [...left.words, ...right.words].sort((a, b) => a.startS - b.startS);
  const labels = new Set<number>([...left.speakerLabels, ...right.speakerLabels]);
  const generationIds = [left.generationId, right.generationId].filter(Boolean);
  return {
    text: [left.text, right.text].filter(Boolean).join(" ").trim(),
    segments,
    words,
    speakerLabels: [...labels].sort((a, b) => a - b),
    usage: {
      seconds: left.usage.seconds + right.usage.seconds,
      costUsd: left.usage.costUsd + right.usage.costUsd,
    },
    generationId: generationIds.join(","),
    ...(left.language ?? right.language ? { language: left.language ?? right.language } : {}),
  };
}
