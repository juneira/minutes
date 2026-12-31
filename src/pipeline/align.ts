import { createHash } from "node:crypto";
import type { NormalizedSegment, NormalizedWord } from "../stt/normalize.js";
import type { TranscriptionArtifact } from "../transcribe-core.js";
import {
  alignmentModelAlias,
  type AlignmentCandidate,
  type AlignmentConfidence,
  type AlignmentModelInfo,
  type AlignmentResult,
  type AlignmentTurn,
} from "./alignment-types.js";

export const ALIGNMENT_VERSION = 1;
export const MAX_TURN_DURATION_S = 30;
export const TURN_MERGE_GAP_S = 1.5;
export const OVERLAP_BOUNDARY_TOLERANCE_S = 0.25;
export const SECONDARY_IOU_THRESHOLD = 0.5;

const PRIMARY_PRIORITY = [
  "microsoft/mai-transcribe-2",
  "elevenlabs/scribe-v2",
  "openai/whisper-large-v3-turbo",
];

interface TimedSegment extends NormalizedSegment {
  chunkIndex: number;
}

interface TimedWord extends NormalizedWord {
  chunkIndex: number;
}

interface ModelTimeline {
  modelId: string;
  alias: string;
  artifact: TranscriptionArtifact;
  hasDiarization: boolean;
  usedWords: boolean;
  segments: TimedSegment[];
  words: TimedWord[];
}

interface DiarizedUnit {
  startS: number;
  endS: number;
  speaker: number;
  speakerLabel: string;
  chunkIndex: number;
  text: string;
}

interface MutableTurn {
  startS: number;
  endS: number;
  localLabels: Record<string, string>;
  speakerAgreement: boolean;
  fallback?: boolean;
  primaryLabel?: string;
  primaryChunkIndex?: number;
}

interface Token {
  startS: number;
  endS: number;
  text: string;
}

function roundTime(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function clampTime(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return roundTime(Math.min(max, Math.max(min, value)));
}

function buildTimeline(artifact: TranscriptionArtifact, durationS: number): ModelTimeline {
  const chunks = [...artifact.chunks].sort(
    (a, b) => a.startS - b.startS || a.index - b.index,
  );
  const segments: TimedSegment[] = [];
  const words: TimedWord[] = [];
  let previousEndS: number | undefined;
  let recentWords: TimedWord[] = [];

  for (const chunk of chunks) {
    const chunkEnd = Math.min(Math.max(chunk.endS, chunk.startS), durationS);
    const chunkStart = Math.max(0, Math.min(chunk.startS, chunkEnd));
    const threshold =
      previousEndS !== undefined
        ? previousEndS - OVERLAP_BOUNDARY_TOLERANCE_S
        : Number.NEGATIVE_INFINITY;

    const chunkWords: TimedWord[] = [];
    for (const word of chunk.words ?? []) {
      const startS = clampTime(word.startS, chunkStart, chunkEnd);
      const endS = Math.max(startS, clampTime(word.endS, chunkStart, chunkEnd));
      if (startS < threshold) continue;
      if (
        previousEndS !== undefined &&
        startS < previousEndS &&
        recentWords.some(
          (existing) =>
            existing.word === word.word && Math.abs(existing.startS - startS) <= 0.35,
        )
      ) {
        continue;
      }
      const timed: TimedWord = {
        word: word.word,
        startS,
        endS,
        chunkIndex: chunk.index,
      };
      if (word.speaker !== undefined) timed.speaker = word.speaker;
      chunkWords.push(timed);
    }
    chunkWords.sort((a, b) => a.startS - b.startS || a.endS - b.endS);
    words.push(...chunkWords);

    const chunkSegments: TimedSegment[] = [];
    for (const segment of chunk.segments ?? []) {
      let startS = clampTime(segment.startS, chunkStart, chunkEnd);
      let endS = Math.max(startS, clampTime(segment.endS, chunkStart, chunkEnd));
      if (previousEndS !== undefined) {
        if (endS <= threshold) continue;
        if (startS < threshold) startS = roundTime(threshold);
        if (endS < startS) continue;
      }
      const timed: TimedSegment = {
        startS,
        endS,
        text: segment.text,
        chunkIndex: chunk.index,
      };
      if (segment.speaker !== undefined) timed.speaker = segment.speaker;
      chunkSegments.push(timed);
    }
    chunkSegments.sort((a, b) => a.startS - b.startS || a.endS - b.endS);
    segments.push(...chunkSegments);

    if (chunkEnd > (previousEndS ?? Number.NEGATIVE_INFINITY)) {
      previousEndS = chunkEnd;
    }
    const currentEnd = previousEndS ?? chunkEnd;
    recentWords = words.filter((word) => word.startS >= currentEnd - 1.5);
  }

  const hasDiarization =
    segments.some((segment) => segment.speaker !== undefined) ||
    words.some((word) => word.speaker !== undefined);

  return {
    modelId: artifact.model,
    alias: alignmentModelAlias(artifact.model),
    artifact,
    hasDiarization,
    usedWords: words.length > 0,
    segments,
    words,
  };
}

function groupWordsIntoUnits(words: TimedWord[]): DiarizedUnit[] {
  const units: DiarizedUnit[] = [];
  let current: DiarizedUnit | undefined;
  for (const word of [...words].sort((a, b) => a.startS - b.startS)) {
    if (word.speaker === undefined) continue;
    const label = `chunk${word.chunkIndex}:S${word.speaker}`;
    if (
      current &&
      current.speaker === word.speaker &&
      current.chunkIndex === word.chunkIndex &&
      word.startS - current.endS <= TURN_MERGE_GAP_S
    ) {
      current.endS = Math.max(current.endS, word.endS);
      current.text = [current.text, word.word].filter(Boolean).join(" ");
    } else {
      current = {
        startS: word.startS,
        endS: word.endS,
        speaker: word.speaker,
        speakerLabel: label,
        chunkIndex: word.chunkIndex,
        text: word.word,
      };
      units.push(current);
    }
  }
  return units;
}

function getDiarizedUnits(timeline: ModelTimeline): DiarizedUnit[] {
  const diarizedSegments = timeline.segments.filter(
    (segment) => segment.speaker !== undefined,
  );
  if (diarizedSegments.length > 0) {
    return diarizedSegments.map((segment) => ({
      startS: segment.startS,
      endS: segment.endS,
      speaker: segment.speaker!,
      speakerLabel: `chunk${segment.chunkIndex}:S${segment.speaker}`,
      chunkIndex: segment.chunkIndex,
      text: segment.text,
    }));
  }
  return groupWordsIntoUnits(timeline.words);
}

function splitLongTurn(turn: MutableTurn, maxDurationS = MAX_TURN_DURATION_S): MutableTurn[] {
  const durationS = turn.endS - turn.startS;
  if (durationS <= maxDurationS) return [turn];
  const parts = Math.ceil(durationS / maxDurationS);
  const result: MutableTurn[] = [];
  for (let i = 0; i < parts; i += 1) {
    const startS = roundTime(turn.startS + (durationS * i) / parts);
    const endS = roundTime(turn.startS + (durationS * (i + 1)) / parts);
    result.push({
      ...turn,
      startS,
      endS,
      localLabels: { ...turn.localLabels },
    });
  }
  return result;
}

function unitsToTurns(
  units: DiarizedUnit[],
  primaryAlias: string,
  maxDurationS = MAX_TURN_DURATION_S,
): MutableTurn[] {
  const sorted = [...units].sort((a, b) => a.startS - b.startS || a.endS - b.endS);
  const merged: MutableTurn[] = [];
  for (const unit of sorted) {
    const last = merged.at(-1);
    const gap = last ? unit.startS - last.endS : Number.POSITIVE_INFINITY;
    if (
      last &&
      last.primaryLabel === unit.speakerLabel &&
      last.primaryChunkIndex === unit.chunkIndex &&
      gap < TURN_MERGE_GAP_S &&
      Math.max(last.endS, unit.endS) - last.startS <= maxDurationS
    ) {
      last.endS = Math.max(last.endS, unit.endS);
    } else {
      merged.push({
        startS: unit.startS,
        endS: unit.endS,
        localLabels: { [primaryAlias]: unit.speakerLabel },
        speakerAgreement: true,
        primaryLabel: unit.speakerLabel,
        primaryChunkIndex: unit.chunkIndex,
      });
    }
  }
  return merged.flatMap((turn) => splitLongTurn(turn, maxDurationS));
}

function pickFallbackTimeline(timelines: ModelTimeline[]): ModelTimeline | undefined {
  for (const modelId of PRIMARY_PRIORITY) {
    const timeline = timelines.find(
      (candidate) =>
        candidate.modelId === modelId &&
        (candidate.segments.length > 0 || candidate.words.length > 0),
    );
    if (timeline) return timeline;
  }
  return timelines.find(
    (candidate) => candidate.segments.length > 0 || candidate.words.length > 0,
  );
}

function buildFallbackTurns(timeline: ModelTimeline): MutableTurn[] {
  const tokens: Token[] =
    timeline.segments.length > 0
      ? timeline.segments.map((segment) => ({
          startS: segment.startS,
          endS: segment.endS,
          text: segment.text,
        }))
      : timeline.words.map((word) => ({
          startS: word.startS,
          endS: word.endS,
          text: word.word,
        }));
  const sorted = tokens
    .filter((token) => token.text && token.endS >= token.startS)
    .sort((a, b) => a.startS - b.startS || a.endS - b.endS);
  const turns: MutableTurn[] = [];
  for (const token of sorted) {
    const last = turns.at(-1);
    if (
      last &&
      token.startS - last.endS < TURN_MERGE_GAP_S &&
      Math.max(last.endS, token.endS) - last.startS <= MAX_TURN_DURATION_S
    ) {
      last.endS = Math.max(last.endS, token.endS);
    } else {
      turns.push({
        startS: token.startS,
        endS: token.endS,
        localLabels: {},
        speakerAgreement: true,
        fallback: true,
      });
    }
  }
  return turns.flatMap((turn) => splitLongTurn(turn));
}

function tokenContains(turn: MutableTurn, midpoint: number): boolean {
  return midpoint >= turn.startS - 1e-6 && midpoint <= turn.endS + 1e-6;
}

function findContainingTurnIndex(
  turns: readonly MutableTurn[],
  midpoint: number,
): number | undefined {
  let bestIndex: number | undefined;
  let bestSpan = Number.POSITIVE_INFINITY;
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    if (!tokenContains(turn, midpoint)) continue;
    const span = turn.endS - turn.startS;
    if (span < bestSpan) {
      bestSpan = span;
      bestIndex = i;
    }
  }
  return bestIndex;
}

function timelineTokens(timeline: ModelTimeline): { source: "words" | "segments"; tokens: Token[] } {
  if (timeline.words.length > 0) {
    return {
      source: "words",
      tokens: timeline.words
        .map((word) => ({ startS: word.startS, endS: word.endS, text: word.word }))
        .filter((token) => token.text.trim().length > 0),
    };
  }
  return {
    source: "segments",
    tokens: timeline.segments
      .map((segment) => ({ startS: segment.startS, endS: segment.endS, text: segment.text }))
      .filter((token) => token.text.trim().length > 0),
  };
}

function extendOrCreateFallbackTurns(
  turns: MutableTurn[],
  timelines: ModelTimeline[],
): { turns: MutableTurn[]; created: number } {
  const uncovered: Token[] = [];
  for (const timeline of timelines) {
    const { tokens } = timelineTokens(timeline);
    for (const token of tokens) {
      const midpoint = (token.startS + token.endS) / 2;
      if (findContainingTurnIndex(turns, midpoint) !== undefined) continue;
      let nearestIndex: number | undefined;
      let nearestDistance = Number.POSITIVE_INFINITY;
      for (let i = 0; i < turns.length; i += 1) {
        const turn = turns[i]!;
        const distance = Math.max(
          turn.startS - midpoint,
          midpoint - turn.endS,
          0,
        );
        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearestIndex = i;
        }
      }
      if (nearestIndex !== undefined && nearestDistance <= TURN_MERGE_GAP_S) {
        const turn = turns[nearestIndex]!;
        turn.startS = Math.min(turn.startS, token.startS);
        turn.endS = Math.max(turn.endS, token.endS);
      } else {
        uncovered.push(token);
      }
    }
  }
  if (uncovered.length === 0) return { turns, created: 0 };

  const sorted = [...uncovered].sort(
    (a, b) => a.startS - b.startS || a.endS - b.endS || a.text.localeCompare(b.text),
  );
  const createdTurns: MutableTurn[] = [];
  for (const token of sorted) {
    const last = createdTurns.at(-1);
    if (
      last &&
      token.startS - last.endS < TURN_MERGE_GAP_S &&
      Math.max(last.endS, token.endS) - last.startS <= MAX_TURN_DURATION_S
    ) {
      last.endS = Math.max(last.endS, token.endS);
    } else {
      createdTurns.push({
        startS: token.startS,
        endS: token.endS,
        localLabels: {},
        speakerAgreement: true,
        fallback: true,
      });
    }
  }
  return { turns: [...turns, ...createdTurns], created: createdTurns.length };
}

function computeIou(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  const intersection = Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
  if (intersection <= 0) return 0;
  const union = aEnd - aStart + (bEnd - bStart) - intersection;
  return union > 0 ? intersection / union : 0;
}

function applySecondaryAgreement(
  turns: MutableTurn[],
  primaryAlias: string | undefined,
  secondaryTimeline: ModelTimeline | undefined,
  warnings: string[],
): void {
  if (!secondaryTimeline) {
    if (primaryAlias) {
      warnings.push(
        "Only one diarization model available; speaker agreement was not cross-checked.",
      );
    }
    return;
  }
  const secondaryAlias = secondaryTimeline.alias;
  const secondaryUnits = getDiarizedUnits(secondaryTimeline);
  const primaryToSecondary = new Map<string, string>();
  const secondaryToPrimary = new Map<string, string>();

  turns.forEach((turn, index) => {
    const turnId = `t${String(index + 1).padStart(4, "0")}`;
    if (!turn.primaryLabel) {
      // Fallback turns have no primary diarization label to compare.
      return;
    }
    let bestUnit: DiarizedUnit | undefined;
    let bestIou = 0;
    for (const unit of secondaryUnits) {
      const iou = computeIou(turn.startS, turn.endS, unit.startS, unit.endS);
      if (iou > bestIou + 1e-9) {
        bestIou = iou;
        bestUnit = unit;
      }
    }
    if (!bestUnit || bestIou < SECONDARY_IOU_THRESHOLD) {
      turn.speakerAgreement = false;
      warnings.push(
        `Turn ${turnId}: secondary diarization (${secondaryAlias}) has no overlap with IoU >= ${SECONDARY_IOU_THRESHOLD}.`,
      );
      return;
    }
    const primaryLabel = turn.localLabels[primaryAlias!] ?? turn.primaryLabel;
    const secondaryLabel = bestUnit.speakerLabel;
    const existingSecondary = primaryToSecondary.get(primaryLabel);
    const existingPrimary = secondaryToPrimary.get(secondaryLabel);
    const conflict =
      (existingSecondary !== undefined && existingSecondary !== secondaryLabel) ||
      (existingPrimary !== undefined && existingPrimary !== primaryLabel);
    turn.localLabels[secondaryAlias] = secondaryLabel;
    if (conflict) {
      turn.speakerAgreement = false;
      warnings.push(
        `Turn ${turnId}: diarization disagreement between ${primaryAlias} (${primaryLabel}) and ${secondaryAlias} (${secondaryLabel}).`,
      );
      return;
    }
    primaryToSecondary.set(primaryLabel, secondaryLabel);
    secondaryToPrimary.set(secondaryLabel, primaryLabel);
    turn.speakerAgreement = true;
  });
}

function formatCandidateText(tokens: Token[]): string {
  return tokens
    .map((token) => token.text.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface AlignArtifactsContext {
  meetingId: string;
  audioSha256: string;
  durationS: number;
}

export interface AlignArtifactsOutput {
  alignment: AlignmentResult;
  inputHash: string;
}

export function alignArtifacts(
  artifacts: TranscriptionArtifact[],
  context: AlignArtifactsContext,
): AlignArtifactsOutput {
  if (artifacts.length < 2) {
    throw new Error(`Alignment requires at least 2 transcription artifacts (found ${artifacts.length})`);
  }
  const sortedArtifacts = [...artifacts].sort((a, b) => a.model.localeCompare(b.model));
  const inputHash = createHash("sha256")
    .update(
      JSON.stringify({
        version: ALIGNMENT_VERSION,
        meetingId: context.meetingId,
        audioSha256: context.audioSha256,
        durationS: context.durationS,
        artifacts: sortedArtifacts,
      }),
    )
    .digest("hex");

  const timelines = sortedArtifacts.map((artifact) =>
    buildTimeline(artifact, context.durationS),
  );
  const warnings: string[] = [];

  let primaryTimeline: ModelTimeline | undefined;
  for (const modelId of PRIMARY_PRIORITY) {
    const candidate = timelines.find(
      (timeline) => timeline.modelId === modelId && timeline.hasDiarization,
    );
    if (candidate) {
      primaryTimeline = candidate;
      break;
    }
  }
  if (!primaryTimeline) {
    primaryTimeline = timelines.find((timeline) => timeline.hasDiarization);
  }
  const secondaryTimeline = primaryTimeline
    ? timelines.find(
        (timeline) =>
          timeline.modelId !== primaryTimeline!.modelId && timeline.hasDiarization,
      )
    : undefined;
  const fallback = !primaryTimeline;

  let mutableTurns: MutableTurn[] = [];
  if (primaryTimeline) {
    mutableTurns = unitsToTurns(
      getDiarizedUnits(primaryTimeline),
      primaryTimeline.alias,
    );
  } else {
    const fallbackTimeline = pickFallbackTimeline(timelines);
    if (fallbackTimeline) {
      mutableTurns = buildFallbackTurns(fallbackTimeline);
    }
    warnings.push(
      "No diarization model available; turns were built from segment fallback.",
    );
  }

  const extended = extendOrCreateFallbackTurns(mutableTurns, timelines);
  mutableTurns = extended.turns;
  if (extended.created > 0) {
    warnings.push(
      `Created ${extended.created} fallback turn(s) from tokens outside diarized turns.`,
    );
  }
  mutableTurns.sort((a, b) => a.startS - b.startS || a.endS - b.endS);

  applySecondaryAgreement(
    mutableTurns,
    primaryTimeline?.alias,
    secondaryTimeline,
    warnings,
  );

  const turns: AlignmentTurn[] = mutableTurns.map((turn, index) => ({
    turnId: `t${String(index + 1).padStart(4, "0")}`,
    startS: roundTime(turn.startS),
    endS: roundTime(turn.endS),
    localLabels: { ...turn.localLabels },
    speakerAgreement: turn.speakerAgreement,
    candidates: {},
    ...(turn.fallback ? { fallback: true } : {}),
  }));

  for (const timeline of timelines) {
    const { source, tokens } = timelineTokens(timeline);
    const buckets: Token[][] = turns.map(() => []);
    for (const token of tokens) {
      const midpoint = (token.startS + token.endS) / 2;
      const index = findContainingTurnIndex(mutableTurns, midpoint);
      if (index === undefined) continue;
      buckets[index]!.push(token);
    }
    turns.forEach((turn, index) => {
      const bucket = buckets[index]!.sort(
        (a, b) => a.startS - b.startS || a.endS - b.endS,
      );
      const text = formatCandidateText(bucket);
      if (!text) return;
      const candidate: AlignmentCandidate = {
        model: timeline.modelId,
        text,
        source,
        tokenCount: bucket.length,
        startS: roundTime(bucket[0]!.startS),
        endS: roundTime(bucket[bucket.length - 1]!.endS),
      };
      turn.candidates[timeline.modelId] = candidate;
    });
  }

  const modelInfos: AlignmentModelInfo[] = timelines.map((timeline) => ({
    model: timeline.modelId,
    alias: timeline.alias,
    hasDiarization: timeline.hasDiarization,
    usedWords: timeline.usedWords,
    role:
      timeline.modelId === primaryTimeline?.modelId
        ? "primary"
        : timeline.modelId === secondaryTimeline?.modelId
          ? "secondary"
          : "text",
  }));

  const speakerLabels = new Set<string>();
  if (primaryTimeline) {
    for (const turn of turns) {
      const label = turn.localLabels[primaryTimeline.alias];
      if (label) speakerLabels.add(label);
    }
  }
  const speakerCount = primaryTimeline
    ? speakerLabels.size
    : turns.length > 0
      ? 1
      : 0;

  const hasDisagreement = turns.some((turn) => !turn.speakerAgreement);
  let confidence: AlignmentConfidence;
  if (fallback) confidence = "low";
  else if (!secondaryTimeline || hasDisagreement || warnings.length > 0) confidence = "medium";
  else confidence = "high";

  const alignment: AlignmentResult = {
    version: ALIGNMENT_VERSION,
    meetingId: context.meetingId,
    audioSha256: context.audioSha256,
    durationS: context.durationS,
    inputHash,
    models: modelInfos,
    primaryDiarizer: primaryTimeline?.modelId ?? null,
    secondaryDiarizer: secondaryTimeline?.modelId ?? null,
    fallback,
    turnCount: turns.length,
    speakerCount,
    confidence,
    warnings,
    turns,
  };

  return { alignment, inputHash };
}
