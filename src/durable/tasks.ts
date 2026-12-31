import { join } from "node:path";
import { defineTask } from "@earendil-works/pi-durable";
import { loadEnv } from "../config.js";
import { getSttModelConfig } from "../stt/models.js";
import {
  consolidateModelArtifact,
  readPrepareManifest,
  transcribeChunkWithCache,
  type TranscribeCoreArgs,
} from "../transcribe-core.js";
import { MeetingDocToken, type MeetingDoc } from "./meeting-doc.js";

export interface TranscribeModelTaskInput {
  meetingId: string;
  modelId: string;
  fake: boolean;
  cwd: string;
  meetingsDir: string;
  language: string;
  fixturesDir?: string;
  maxRetries?: number;
}

export type TranscribeModelTaskState =
  | { phase: "chunk"; nextChunkIndex: number }
  | { phase: "consolidate" };

export interface TranscribeModelTaskResult {
  modelId: string;
  artifact: string;
  usage: { seconds: number; costUsd: number };
}

type ModelDocEntry = MeetingDoc["models"][string];

async function commitFailure(
  runtime: Parameters<NonNullable<Parameters<typeof defineTask>[0]["abort"]>>[1],
  conversationId: Parameters<NonNullable<Parameters<typeof defineTask>[0]["abort"]>>[0]["conversationId"],
  modelId: string,
  error: unknown,
  context: Parameters<NonNullable<Parameters<typeof defineTask>[0]["abort"]>>[2],
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await runtime.commit(async (tx) => {
    const doc = await tx.doc(MeetingDocToken, conversationId);
    const existing: ModelDocEntry = doc.models[modelId] ?? {
      modelId,
      status: "pending",
      attempts: 0,
    };
    const attempts =
      existing.status === "running" ? existing.attempts : existing.attempts + 1;
    doc.models[modelId] = {
      modelId,
      status: "failed",
      attempts,
      error: message,
    };
    return {
      status: "terminal" as const,
      outcome: { status: "failed" as const, error: { message } },
    };
  }, context);
}

function buildCoreArgs(
  input: TranscribeModelTaskInput,
  meetingDir: string,
  audioSha256: string,
  manifest: ReturnType<typeof readPrepareManifest>,
  apiKey: string,
): TranscribeCoreArgs {
  return {
    modelId: input.modelId,
    meetingDir,
    audioSha256,
    manifest,
    language: input.language,
    fake: input.fake,
    fixturesDir: input.fixturesDir,
    apiKey,
    maxRetries: input.maxRetries,
  };
}

export const TranscribeModelTask = defineTask<
  TranscribeModelTaskInput,
  TranscribeModelTaskState,
  TranscribeModelTaskResult
>({
  name: "minutes.transcribe-model",
  version: 1,
  initial: () => ({ phase: "chunk", nextChunkIndex: 0 }),
  phases: {
    chunk: async (task, runtime, context) => {
      try {
        const doc = await runtime.snapshot(
          MeetingDocToken,
          runtime.conversationId,
          context,
        );
        if (!doc) throw new Error("MeetingDoc not found for transcribe task");
        const meetingDir = join(task.input.meetingsDir, doc.folder);
        const manifest = readPrepareManifest(meetingDir);
        const state = task.state.checkpoint;
        if (state.nextChunkIndex >= manifest.chunks.length) {
          await runtime.commit(
            () => ({
              status: "running",
              checkpoint: { phase: "consolidate" },
            }),
            context,
          );
          return;
        }
        const chunk = manifest.chunks[state.nextChunkIndex]!;
        const env = loadEnv(task.input.cwd);
        const apiKey = (env.OPENROUTER_API_KEY ?? "").trim();
        if (!task.input.fake && !apiKey) {
          throw new Error(
            "OPENROUTER_API_KEY is not set; configure it in .env or environment (or use --fake)",
          );
        }
        const args = buildCoreArgs(
          task.input,
          meetingDir,
          doc.audio.sha256,
          manifest,
          apiKey,
        );
        await transcribeChunkWithCache(args, chunk);
        const nextIndex = state.nextChunkIndex + 1;
        await runtime.commit(async (tx) => {
          if (state.nextChunkIndex === 0) {
            const draft = await tx.doc(MeetingDocToken, runtime.conversationId);
            const existing: ModelDocEntry = draft.models[task.input.modelId] ?? {
              modelId: task.input.modelId,
              status: "pending",
              attempts: 0,
            };
            draft.models[task.input.modelId] = {
              ...existing,
              modelId: task.input.modelId,
              status: "running",
              attempts: existing.attempts + 1,
            };
            delete draft.models[task.input.modelId]!.error;
          }
          if (nextIndex >= manifest.chunks.length) {
            return {
              status: "running" as const,
              checkpoint: { phase: "consolidate" as const },
            };
          }
          return {
            status: "running" as const,
            checkpoint: { phase: "chunk" as const, nextChunkIndex: nextIndex },
          };
        }, context);
      } catch (error) {
        await commitFailure(runtime, runtime.conversationId, task.input.modelId, error, context);
      }
    },

    consolidate: async (task, runtime, context) => {
      try {
        const doc = await runtime.snapshot(
          MeetingDocToken,
          runtime.conversationId,
          context,
        );
        if (!doc) throw new Error("MeetingDoc not found for transcribe task");
        const meetingDir = join(task.input.meetingsDir, doc.folder);
        const manifest = readPrepareManifest(meetingDir);
        const env = loadEnv(task.input.cwd);
        const apiKey = (env.OPENROUTER_API_KEY ?? "").trim();
        if (!task.input.fake && !apiKey) {
          throw new Error(
            "OPENROUTER_API_KEY is not set; configure it in .env or environment (or use --fake)",
          );
        }
        const args = buildCoreArgs(
          task.input,
          meetingDir,
          doc.audio.sha256,
          manifest,
          apiKey,
        );
        const consolidated = await consolidateModelArtifact(args);
        const provider = getSttModelConfig(task.input.modelId).provider;
        await runtime.commit(async (tx) => {
          const draft = await tx.doc(MeetingDocToken, runtime.conversationId);
          const existing: ModelDocEntry = draft.models[task.input.modelId] ?? {
            modelId: task.input.modelId,
            status: "pending",
            attempts: 1,
          };
          draft.models[task.input.modelId] = {
            modelId: task.input.modelId,
            status: "done",
            artifact: consolidated.artifactRelativePath,
            provider,
            attempts: existing.attempts || 1,
            usage: consolidated.usage,
          };
          return {
            status: "terminal" as const,
            outcome: {
              status: "completed" as const,
              result: {
                modelId: task.input.modelId,
                artifact: consolidated.artifactRelativePath,
                usage: consolidated.usage,
              } satisfies TranscribeModelTaskResult,
            },
          };
        }, context);
      } catch (error) {
        await commitFailure(runtime, runtime.conversationId, task.input.modelId, error, context);
      }
    },
  },
  abort: async (task, runtime, context) => {
    const message = "Transcribe task aborted";
    await runtime.commit(async (tx) => {
      const doc = await tx.doc(MeetingDocToken, runtime.conversationId);
      const existing: ModelDocEntry = doc.models[task.input.modelId] ?? {
        modelId: task.input.modelId,
        status: "pending",
        attempts: 0,
      };
      doc.models[task.input.modelId] = {
        modelId: task.input.modelId,
        status: "failed",
        attempts:
          existing.status === "running" ? existing.attempts : existing.attempts + 1,
        error: message,
      };
      return {
        status: "terminal" as const,
        outcome: { status: "aborted" as const, reason: message },
      };
    }, context);
  },
});
