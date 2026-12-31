import { existsSync } from "node:fs";
import type { MinutesConfig } from "../config.js";
import { extractPcmFloat32 } from "../audio/ffmpeg.js";
import { l2Normalize, roundNumber } from "./math.js";

export const EMBEDDINGS_VERSION = 1;
export const MAX_EMBEDDING_SEGMENT_S = 10;

export interface EmbeddingContext {
  turnId: string;
  startS: number;
  endS: number;
}

export interface EmbeddingProvider {
  model: string;
  dim: number;
  embed(audio: Float32Array, context: EmbeddingContext): Promise<Float32Array> | Float32Array;
  close?(): Promise<void> | void;
}

export interface TurnEmbeddingRecord {
  turnId: string;
  startS: number;
  endS: number;
  vector: number[];
  quality: number;
  model: string;
  dim: number;
}

export interface EmbeddingsFile {
  version: 1;
  meetingId: string;
  audioSha256: string;
  alignmentInputHash: string;
  model: string;
  dim: number;
  mode: "local-onnx" | "fallback" | "off";
  warnings: string[];
  embeddings: TurnEmbeddingRecord[];
}

export interface EmbeddingTurn {
  turnId: string;
  startS: number;
  endS: number;
}

export function createOnnxEmbeddingProvider(options: {
  modelPath: string;
  model: string;
  dim: number;
}): Promise<EmbeddingProvider> {
  return (async () => {
    if (!existsSync(options.modelPath)) {
      throw new Error(`Embedding model not found: ${options.modelPath}`);
    }
    const ort = await import("onnxruntime-node");
    const session = await ort.InferenceSession.create(options.modelPath, {
      executionProviders: ["cpu"],
    });
    const inputName = session.inputNames[0];
    const outputName = session.outputNames[0];
    if (!inputName || !outputName) {
      await session.release();
      throw new Error(`Embedding model has no input/output: ${options.modelPath}`);
    }
    let closed = false;
    return {
      model: options.model,
      dim: options.dim,
      async embed(audio: Float32Array): Promise<Float32Array> {
        const tensor = new ort.Tensor("float32", audio, [1, audio.length]);
        const outputs = await session.run({ [inputName]: tensor });
        const output = outputs[outputName];
        if (!output) throw new Error(`Embedding model returned no output ${outputName}`);
        const data = output.data as Float32Array;
        if (data.length !== options.dim) {
          throw new Error(
            `Embedding model returned dimension ${data.length}, expected ${options.dim}`,
          );
        }
        const normalized = l2Normalize(Array.from(data));
        return Float32Array.from(normalized);
      },
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        await session.release();
      },
    };
  })();
}

function waveformRms(audio: Float32Array): number {
  if (audio.length === 0) return 0;
  let sum = 0;
  for (const sample of audio) sum += sample * sample;
  return Math.sqrt(sum / audio.length);
}

function segmentRanges(turn: EmbeddingTurn, minTurnS: number): EmbeddingTurn[] {
  const durationS = turn.endS - turn.startS;
  if (durationS < minTurnS) return [];
  const parts = Math.max(1, Math.ceil(durationS / MAX_EMBEDDING_SEGMENT_S));
  const pieces: EmbeddingTurn[] = [];
  for (let i = 0; i < parts; i += 1) {
    const startS = roundNumber(turn.startS + (durationS * i) / parts);
    const endS = roundNumber(turn.startS + (durationS * (i + 1)) / parts);
    if (endS - startS >= minTurnS) {
      pieces.push({ turnId: turn.turnId, startS, endS });
    }
  }
  return pieces;
}

export async function computeTurnEmbeddings(args: {
  config: MinutesConfig;
  meetingId: string;
  audioSha256: string;
  alignmentInputHash: string;
  audioPath: string;
  turns: readonly EmbeddingTurn[];
  provider: EmbeddingProvider;
  warnings: string[];
}): Promise<EmbeddingsFile> {
  const records: TurnEmbeddingRecord[] = [];
  const minTurnS = args.config.embeddingMinTurnS;
  const sortedTurns = [...args.turns].sort(
    (a, b) => a.startS - b.startS || a.endS - b.endS || a.turnId.localeCompare(b.turnId),
  );
  for (const turn of sortedTurns) {
    const pieces = segmentRanges(turn, minTurnS);
    if (pieces.length === 0) {
      args.warnings.push(
        `Turn ${turn.turnId}: duration below MINUTES_EMBEDDING_MIN_TURN_S (${minTurnS}s); skipped.`,
      );
      continue;
    }
    for (const piece of pieces) {
      let audio: Float32Array;
      try {
        audio = extractPcmFloat32(args.audioPath, piece.startS, piece.endS);
      } catch (error) {
        args.warnings.push(
          `Turn ${piece.turnId}: could not extract audio (${piece.startS}-${piece.endS}s): ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        continue;
      }
      const rms = waveformRms(audio);
      if (audio.length === 0 || rms < 0.001) {
        args.warnings.push(
          `Turn ${piece.turnId}: segment ${piece.startS}-${piece.endS}s has no usable energy; skipped.`,
        );
        continue;
      }
      const durationS = piece.endS - piece.startS;
      const durationScore = Math.min(1, durationS / 3);
      const energyScore = Math.min(1, rms / 0.02);
      const quality = roundNumber(0.4 * durationScore + 0.6 * energyScore, 3);
      let vector: Float32Array;
      try {
        vector = await args.provider.embed(audio, {
          turnId: piece.turnId,
          startS: piece.startS,
          endS: piece.endS,
        });
      } catch (error) {
        args.warnings.push(
          `Turn ${piece.turnId}: embedding failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        continue;
      }
      if (vector.length !== args.provider.dim) {
        throw new Error(
          `Embedding provider returned dimension ${vector.length}, expected ${args.provider.dim}`,
        );
      }
      const normalized = l2Normalize(Array.from(vector)).map((value) =>
        roundNumber(value, 6),
      );
      records.push({
        turnId: piece.turnId,
        startS: piece.startS,
        endS: piece.endS,
        vector: normalized,
        quality,
        model: args.provider.model,
        dim: args.provider.dim,
      });
    }
  }
  return {
    version: EMBEDDINGS_VERSION,
    meetingId: args.meetingId,
    audioSha256: args.audioSha256,
    alignmentInputHash: args.alignmentInputHash,
    model: args.provider.model,
    dim: args.provider.dim,
    mode: "local-onnx",
    warnings: [...args.warnings],
    embeddings: records,
  };
}
