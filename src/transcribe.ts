import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import type { MinutesConfig } from "./config.js";
import { UserError } from "./errors.js";
import { MeetingDocToken, type MeetingDoc } from "./durable/meeting-doc.js";
import { openMinutesHarness } from "./durable/storage.js";
import {
  TranscribeModelTask,
  type TranscribeModelTaskInput,
  type TranscribeModelTaskResult,
} from "./durable/tasks.js";
import { listMeetingRecords } from "./ingest.js";
import { prepareMeeting } from "./prepare.js";
import { getSttModelConfig } from "./stt/models.js";

export interface TranscribeMeetingOptions {
  models?: string[];
  fake?: boolean;
  fixturesDir?: string;
  now?: Date;
}

export interface TranscribeModelSummary {
  status: "pending" | "running" | "done" | "failed";
  artifact?: string;
  error?: string;
  usage?: { seconds: number; costUsd: number };
}

export interface TranscribeMeetingResult {
  meetingId: string;
  status: "aligning" | "failed";
  degraded: boolean;
  warnings: string[];
  costUsd: number;
  models: Record<string, TranscribeModelSummary>;
  artifacts: string[];
}

function resolveSelectedModels(config: MinutesConfig, requested?: string[]): string[] {
  const list =
    requested && requested.length > 0
      ? requested.map((model) => model.trim()).filter(Boolean)
      : config.sttModels;
  const unique: string[] = [];
  for (const modelId of list) {
    if (!unique.includes(modelId)) unique.push(modelId);
  }
  if (unique.length === 0) {
    throw new UserError("No STT models selected.");
  }
  for (const modelId of unique) {
    try {
      getSttModelConfig(modelId);
    } catch {
      throw new UserError(`Unsupported STT model: ${modelId}`);
    }
  }
  return unique;
}

function outcomeStatus(record: {
  state: { status: string; outcome?: { status: string } };
}): string | undefined {
  if (record.state.status !== "terminal") return undefined;
  return record.state.outcome?.status;
}

export async function transcribeMeeting(
  config: MinutesConfig,
  meetingId: string,
  options: TranscribeMeetingOptions = {},
): Promise<TranscribeMeetingResult> {
  const selectedModels = resolveSelectedModels(config, options.models);
  const fake = options.fake ?? false;
  if (!fake && !config.openrouterApiKey) {
    throw new UserError(
      "OPENROUTER_API_KEY is not set; configure it in .env or environment (or use --fake).",
    );
  }

  // Ensure the manifest/chunks exist before touching the durable transcribe tasks.
  await prepareMeeting(config, meetingId);

  const opened = await openMinutesHarness(config, { taskMode: "transcribe" });
  try {
    const { harness } = opened;
    const records = await listMeetingRecords(harness);
    const record = records.find((item) => item.doc.meetingId === meetingId);
    if (!record) throw new UserError(`Meeting not found: ${meetingId}`);
    const conversationId = record.conversationId;
    const doc = record.doc;

    const taskRecords = await harness.commit(async (tx) => {
      const all: Array<{
        id: TaskId;
        state: { status: string; outcome?: { status: string } };
        input: TranscribeModelTaskInput;
      }> = [];
      let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
      while (true) {
        const page = await tx.scanTasks(
          { conversationId, kind: "minutes.transcribe-model", order: "ascending" },
          100,
          cursor,
        );
        for (const item of page.items) {
          all.push({
            id: item.id as TaskId,
            state: item.state,
            input: item.input as unknown as TranscribeModelTaskInput,
          });
        }
        if (!page.next) break;
        cursor = page.next;
      }
      return all;
    }, BACKGROUND_CONTEXT);

    const decisions = selectedModels.map((modelId) => {
      const matching = taskRecords.filter(
        (task) =>
          task.input.meetingId === meetingId &&
          task.input.modelId === modelId &&
          task.input.fake === fake,
      );
      const latest = matching.at(-1);
      if (latest) {
        const status = latest.state.status;
        if (status === "terminal" && outcomeStatus(latest) === "completed") {
          return { modelId, action: "reuse" as const, taskId: latest.id };
        }
        if (status !== "terminal") {
          return { modelId, action: "reuse" as const, taskId: latest.id };
        }
      }
      return { modelId, action: "create" as const, taskId: undefined };
    });

    const taskIdByModel = new Map<string, TaskId>();
    for (const decision of decisions) {
      if (decision.taskId !== undefined) taskIdByModel.set(decision.modelId, decision.taskId);
    }

    const toCreate = decisions.filter((decision) => decision.action === "create");
    if (toCreate.length > 0) {
      await harness.commit(async (tx) => {
        const draft = await tx.doc(MeetingDocToken, conversationId);
        for (const decision of toCreate) {
          const input: TranscribeModelTaskInput = {
            meetingId,
            modelId: decision.modelId,
            fake,
            cwd: config.cwd,
            meetingsDir: config.meetingsDir,
            language: config.language,
            ...(options.fixturesDir ? { fixturesDir: options.fixturesDir } : {}),
            maxRetries: config.maxRetries,
          };
          const pipelineTaskId = doc.pipelineTaskId as TaskId | undefined;
          const ownership =
            pipelineTaskId !== undefined
              ? ({ kind: "task", taskId: pipelineTaskId } as const)
              : ({ kind: "conversation" } as const);
          const taskId = await tx.createTask(TranscribeModelTask, input, {
            ownership,
            conversationId,
          });
          taskIdByModel.set(decision.modelId, taskId);
          const existing = draft.models[decision.modelId];
          draft.models[decision.modelId] = {
            modelId: decision.modelId,
            status: "pending",
            attempts: existing?.attempts ?? 0,
          };
        }
      }, BACKGROUND_CONTEXT);
    }

    for (const decision of decisions) {
      const taskId = taskIdByModel.get(decision.modelId);
      if (taskId === undefined) continue;
      await harness.waitForTask(taskId, BACKGROUND_CONTEXT);
    }

    const preSnapshot = await harness.snapshot(
      MeetingDocToken,
      conversationId,
      BACKGROUND_CONTEXT,
    );
    const currentDoc = preSnapshot ?? doc;
    const failedModels = selectedModels.filter((modelId) => {
      const entry = currentDoc.models[modelId];
      return entry?.status === "failed";
    });
    const warnings = failedModels.map((modelId) => {
      const entry = currentDoc.models[modelId];
      return `STT model ${modelId} failed: ${entry?.error ?? "unknown error"}`;
    });
    const doneModels = selectedModels.filter(
      (modelId) => currentDoc.models[modelId]?.status === "done",
    );
    const requiredMinimum = Math.min(2, selectedModels.length);
    const failed = doneModels.length < requiredMinimum;
    const at = (options.now ?? new Date()).toISOString();
    const errorMessage = failed
      ? `Only ${doneModels.length}/${selectedModels.length} STT models succeeded (minimum ${requiredMinimum})`
      : undefined;

    await harness.commit(async (tx) => {
      const draft = await tx.doc(MeetingDocToken, conversationId);
      draft.costUsd = Object.values(draft.models).reduce(
        (sum, entry) => sum + (entry.usage?.costUsd ?? 0),
        0,
      );
      if (failed) {
        draft.status = "failed";
        draft.error = { phase: "transcribe", message: errorMessage!, at };
      } else {
        draft.status = "aligning";
        delete draft.error;
      }
      if (warnings.length > 0) draft.warnings = warnings;
      else delete draft.warnings;
    }, BACKGROUND_CONTEXT);

    const finalDoc =
      (await harness.snapshot(MeetingDocToken, conversationId, BACKGROUND_CONTEXT)) ??
      currentDoc;
    const models: Record<string, TranscribeModelSummary> = {};
    const artifacts: string[] = [];
    for (const modelId of selectedModels) {
      const entry = finalDoc.models[modelId];
      if (!entry) {
        models[modelId] = { status: "failed", error: "No model record persisted" };
        continue;
      }
      models[modelId] = {
        status: entry.status,
        ...(entry.artifact ? { artifact: entry.artifact } : {}),
        ...(entry.error ? { error: entry.error } : {}),
        ...(entry.usage ? { usage: entry.usage } : {}),
      };
      if (entry.status === "done" && entry.artifact) artifacts.push(entry.artifact);
    }

    return {
      meetingId,
      status: finalDoc.status === "failed" ? "failed" : "aligning",
      degraded: !failed && warnings.length > 0,
      warnings,
      costUsd: finalDoc.costUsd,
      models,
      artifacts,
    };
  } finally {
    await opened.close();
  }
}

export type { TranscribeModelTaskResult };
