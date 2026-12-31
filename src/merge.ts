import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { UsageDoc, type TaskId } from "@earendil-works/pi-durable";
import {
  buildMergeWindows,
  createMergeExtension,
  loadDecisionRecords,
  MERGE_PROMPT_VERSION,
  validateWindowDecisionRecord,
  writeDecisionRecords,
  type MergeAgentState,
  type MergeWindow,
  type MergeWindowDecisionRecord,
} from "./agents/merge.js";
import { createOpenRouterModels, validateOpenRouterChatModel } from "./agents/models.js";
import type { MinutesConfig } from "./config.js";
import { UserError } from "./errors.js";
import { MeetingDocToken, type MeetingDoc } from "./durable/meeting-doc.js";
import { openMinutesHarness } from "./durable/storage.js";
import { readAlignment } from "./align.js";
import { listMeetingRecords } from "./ingest.js";
import { atomicWriteFile, atomicWriteJson } from "./paths.js";
import {
  classifyTurn,
  CONSENSUS_VERSION,
  NOT_UNDERSTOOD_MARKER,
  validateAgentDecision,
  type AgentTurnDecision,
  type DisputedSpan,
  type MergeDecisionKind,
  type TurnConsensusResult,
} from "./pipeline/consensus.js";
import type { AlignmentResult } from "./pipeline/alignment-types.js";

export const MERGED_TRANSCRIPT_PATH = "transcript.merged.md";
export const MERGE_REPORT_PATH = "merge_report.json";
export const MERGE_REPORT_VERSION = 1;

export interface MergeReportTurn {
  turnId: string;
  startS: number;
  endS: number;
  label: string;
  candidates: Record<string, string>;
  similarities: { a: string; b: string; similarity: number }[];
  sensitive: TurnConsensusResult["sensitive"];
  classification: TurnConsensusResult["classification"];
  decision: MergeDecisionKind;
  origin: "deterministic" | "agent" | "fallback";
  text: string;
  chosenModel?: string;
  majorityModels?: string[];
  reason?: string;
  alternativeTexts: string[];
  disputedSpans?: DisputedSpan[];
}

export interface MergeReportSummary {
  turns: number;
  consensus: number;
  majority: number;
  judged: number;
  notUnderstood: number;
}

export interface MergeReport {
  version: typeof MERGE_REPORT_VERSION;
  meetingId: string;
  audioSha256: string;
  promptVersion: string;
  consensusVersion: string;
  mode: "deterministic" | "fake" | "agent";
  agentModel?: string;
  agentConversationId?: number;
  inputHash: string;
  summary: MergeReportSummary;
  agentUsage?: { costUsd: number };
  turns: MergeReportTurn[];
  warnings: string[];
}

export interface MergeMeetingOptions {
  fake?: boolean;
  fixturePath?: string;
  now?: Date;
}

export interface MergeMeetingResult {
  meetingId: string;
  status: "identifying";
  mode: MergeReport["mode"];
  report: MergeReport;
  mergedPath: string;
  reportPath: string;
  updated: boolean;
  warnings: string[];
  doc: Readonly<MeetingDoc>;
}

interface ClusterEntry {
  clusterId: string;
  label: string;
}

interface MergeInputTurn {
  turnId: string;
  startS: number;
  endS: number;
  label: string;
  candidates: Record<string, string>;
}

function safeReadJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function formatTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return [hours, minutes, secs].map((value) => String(value).padStart(2, "0")).join(":");
}

function writeTextIfChanged(path: string, content: string): boolean {
  let existing: string | undefined;
  try {
    existing = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  } catch {
    existing = undefined;
  }
  if (existing === content) return false;
  atomicWriteFile(path, content);
  return true;
}

function writeJsonIfChanged(path: string, value: unknown): boolean {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  return writeTextIfChanged(path, serialized);
}

function loadClusterLabels(meetingDir: string): Map<string, string> {
  const clusters = safeReadJson<{
    clusters?: Array<{ clusterId?: string; label?: string }>;
  }>(join(meetingDir, "derived", "speakers", "clusters.json"));
  const map = new Map<string, string>();
  if (!clusters || !Array.isArray(clusters.clusters)) {
    throw new UserError(
      "Clusters not found; run \"minutes link\" before \"minutes merge\".",
    );
  }
  for (const cluster of clusters.clusters) {
    if (typeof cluster.clusterId === "string" && typeof cluster.label === "string") {
      map.set(cluster.clusterId, cluster.label);
    }
  }
  return map;
}

function buildInputTurns(
  alignment: AlignmentResult,
  clusterLabels: Map<string, string>,
): MergeInputTurn[] {
  return alignment.turns.map((turn) => {
    const clusterId = turn.clusterId;
    if (!clusterId) {
      throw new UserError(
        `Turn ${turn.turnId} has no clusterId; run "minutes link" before "minutes merge".`,
      );
    }
    const label = clusterLabels.get(clusterId);
    if (!label) {
      throw new UserError(`Unknown cluster ${clusterId} for turn ${turn.turnId}.`);
    }
    const candidates: Record<string, string> = {};
    for (const [modelId, candidate] of Object.entries(turn.candidates)) {
      const text = candidate.text?.trim();
      if (text) candidates[modelId] = text;
    }
    return {
      turnId: turn.turnId,
      startS: turn.startS,
      endS: turn.endS,
      label,
      candidates,
    };
  });
}

function computeInputHash(input: {
  alignmentInputHash: string;
  turns: MergeInputTurn[];
  mode: MergeReport["mode"];
  agentModel: string;
  promptVersion: string;
  consensusVersion: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        alignmentInputHash: input.alignmentInputHash,
        turns: input.turns,
        mode: input.mode,
        agentModel: input.agentModel,
        promptVersion: input.promptVersion,
        consensusVersion: input.consensusVersion,
      }),
    )
    .digest("hex");
}

function makeFallbackDecision(turn: {
  turnId: string;
  candidates: Record<string, string>;
}): AgentTurnDecision {
  const alternatives = [...new Set(Object.values(turn.candidates))];
  return {
    turnId: turn.turnId,
    text: NOT_UNDERSTOOD_MARKER,
    decision: "not_understood",
    disputedSpans: [
      {
        alternatives,
        reason: "divergência sem decisão válida do agente",
      },
    ],
  };
}

function loadFakeFixtureDecisions(
  fixturePath: string | undefined,
): Map<string, AgentTurnDecision> {
  const map = new Map<string, AgentTurnDecision>();
  if (!fixturePath) return map;
  const parsed = safeReadJson<unknown>(fixturePath);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return map;
  const record = parsed as Record<string, unknown>;
  const source = record.turns ?? record.decisions ?? record;
  const entries: Array<[string, unknown]> = Array.isArray(source)
    ? source.map((item) => {
        const itemRecord =
          item && typeof item === "object" ? (item as Record<string, unknown>) : {};
        return [String(itemRecord.turnId ?? ""), item];
      })
    : source && typeof source === "object"
      ? Object.entries(source as Record<string, unknown>)
      : [];
  for (const [key, value] of entries) {
    if (!key || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const item = value as Record<string, unknown>;
    const turnId = typeof item.turnId === "string" ? item.turnId : key;
    const text = typeof item.text === "string" ? item.text : undefined;
    const decision = item.decision;
    if (
      !text ||
      (decision !== "consensus" &&
        decision !== "majority" &&
        decision !== "judged" &&
        decision !== "not_understood")
    ) {
      continue;
    }
    map.set(turnId, {
      turnId,
      text,
      decision,
      ...(Array.isArray(item.disputedSpans)
        ? { disputedSpans: item.disputedSpans as DisputedSpan[] }
        : {}),
    });
  }
  return map;
}

function fakeWindowDecisions(
  window: MergeWindow,
  fixture: Map<string, AgentTurnDecision>,
  warnings: string[],
): AgentTurnDecision[] {
  return window.turns.map((turn) => {
    const fromFixture = fixture.get(turn.turnId);
    if (fromFixture) {
      const candidateDecision: AgentTurnDecision = {
        ...fromFixture,
        turnId: turn.turnId,
      };
      const validation = validateAgentDecision(
        { turnId: turn.turnId, label: turn.label, candidates: turn.candidates },
        candidateDecision,
      );
      if (validation.ok) return candidateDecision;
      warnings.push(
        `Fake fixture decision for ${turn.turnId} rejected by guardrail: ${validation.errors.join("; ")}`,
      );
    }
    return makeFallbackDecision(turn);
  });
}

function aggregateAgentCost(usage: {
  models: Record<string, unknown>;
}): number {
  let total = 0;
  for (const value of Object.values(usage.models)) {
    if (!value || typeof value !== "object") continue;
    const cost = (value as { cost?: { total?: unknown } }).cost;
    if (cost && typeof cost.total === "number" && Number.isFinite(cost.total)) {
      total += cost.total;
    }
  }
  return Math.round(total * 1e8) / 1e8;
}

export async function mergeMeeting(
  config: MinutesConfig,
  meetingId: string,
  options: MergeMeetingOptions = {},
): Promise<MergeMeetingResult> {
  const fake = options.fake ?? false;
  const warnings: string[] = [];
  const mergeExtensionState: MergeAgentState = {
    windows: new Map(),
    decisions: new Map(),
    decisionsPath: "",
  };
  const needsRealModels = !fake;
  let models: Models | undefined;
  if (needsRealModels) {
    models = createOpenRouterModels(config.openrouterApiKey);
  }
  let agentConversationId: number | undefined;
  let agentUsageCost = 0;
  const opened = await openMinutesHarness(config, {
    extensions: [createMergeExtension(mergeExtensionState)],
    ...(models ? { models } : {}),
  });
  try {
    const { harness } = opened;
    const records = await listMeetingRecords(harness);
    const record = records.find((item) => item.doc.meetingId === meetingId);
    if (!record) throw new UserError(`Meeting not found: ${meetingId}`);
    const meetingDir = join(config.meetingsDir, record.doc.folder);
    const alignment = readAlignment(meetingDir);
    if (!alignment) {
      throw new UserError(
        `Alignment not found for meeting ${meetingId}; run "minutes align ${meetingId}" first.`,
      );
    }
    const clusterLabels = loadClusterLabels(meetingDir);
    const inputTurns = buildInputTurns(alignment, clusterLabels);
    const classifications = inputTurns.map((turn) =>
      classifyTurn(
        turn.turnId,
        Object.entries(turn.candidates).map(([model, text]) => ({ model, text })),
      ),
    );
    const canUseAgentModel = !fake && config.chatModelMerge.trim().length > 0;
    const pendingTurns = inputTurns.filter((_turn, index) => {
      const classification = classifications[index]!;
      if (classification.needsAgent) return true;
      return (
        canUseAgentModel &&
        classification.classification === "sensitive_divergence" &&
        classification.text === NOT_UNDERSTOOD_MARKER
      );
    });
    const mode: MergeReport["mode"] = fake
      ? "fake"
      : pendingTurns.length > 0
        ? "agent"
        : "deterministic";
    const agentModel = mode === "agent" ? config.chatModelMerge.trim() : "";
    const promptVersion = MERGE_PROMPT_VERSION;
    const consensusVersion = CONSENSUS_VERSION;
    const inputHash = computeInputHash({
      alignmentInputHash: alignment.inputHash,
      turns: inputTurns,
      mode,
      agentModel,
      promptVersion,
      consensusVersion,
    });
    const mergedPath = join(meetingDir, MERGED_TRANSCRIPT_PATH);
    const reportPath = join(meetingDir, MERGE_REPORT_PATH);
    const decisionsPath = join(
      meetingDir,
      "derived",
      "merge",
      `decisions-${fake ? "fake" : "agent"}-${inputHash.slice(0, 8)}.json`,
    );
    mergeExtensionState.decisionsPath = decisionsPath;

    const existingReport = safeReadJson<MergeReport>(reportPath);
    if (
      existingReport &&
      existingReport.inputHash === inputHash &&
      existsSync(mergedPath)
    ) {
      const sttCost = Object.values(record.doc.models).reduce(
        (sum, entry) => sum + (entry.usage?.costUsd ?? 0),
        0,
      );
      const agentCost = existingReport.agentUsage?.costUsd ?? 0;
      const summary = existingReport.summary;
      const consensusTurns = summary.turns - summary.notUnderstood;
      const linkData: NonNullable<MeetingDoc["merge"]> = {
        reportPath: MERGE_REPORT_PATH,
        turns: summary.turns,
        consensusTurns,
        notUnderstoodTurns: summary.notUnderstood,
        ...(existingReport.agentConversationId !== undefined
          ? { agentConversationId: existingReport.agentConversationId }
          : {}),
      };
      let doc = record.doc;
      const docNeedsUpdate =
        record.doc.status !== "identifying" ||
        JSON.stringify(record.doc.merge ?? null) !== JSON.stringify(linkData) ||
        Math.abs(record.doc.costUsd - (sttCost + agentCost)) > 1e-9 ||
        record.doc.error !== undefined;
      if (docNeedsUpdate) {
        await harness.commit(async (tx) => {
          const draft = await tx.doc(MeetingDocToken, record.conversationId);
          draft.status = "identifying";
          delete draft.error;
          draft.merge = linkData;
          draft.costUsd = sttCost + agentCost;
        }, BACKGROUND_CONTEXT);
        const saved = await harness.snapshot(
          MeetingDocToken,
          record.conversationId,
          BACKGROUND_CONTEXT,
        );
        if (saved) doc = saved;
      }
      return {
        meetingId,
        status: "identifying",
        mode: existingReport.mode,
        report: existingReport,
        mergedPath,
        reportPath,
        updated: docNeedsUpdate,
        warnings: existingReport.warnings,
        doc,
      };
    }

    if (mode === "agent") {
      if (!agentModel) {
        throw new UserError(
          "MINUTES_CHAT_MODEL_MERGE is not set; configure it in .env or environment (or use --fake).",
        );
      }
      const validation = validateOpenRouterChatModel(agentModel);
      if (!validation.ok) {
        throw new UserError(`Invalid MINUTES_CHAT_MODEL_MERGE: ${validation.reason}`);
      }
      if (!config.openrouterApiKey) {
        throw new UserError(
          "OPENROUTER_API_KEY is not set; configure it in .env or environment (or use --fake).",
        );
      }
    }

    if (pendingTurns.length > 0) {
      const windows = buildMergeWindows(pendingTurns);
      for (const window of windows) mergeExtensionState.windows.set(window.windowId, window);
      const loaded = loadDecisionRecords(decisionsPath);
      for (const window of windows) {
        const recordForWindow = loaded.get(window.windowId);
        if (!recordForWindow) continue;
        const valid = validateWindowDecisionRecord(window, recordForWindow);
        if (valid.ok) {
          mergeExtensionState.decisions.set(window.windowId, recordForWindow);
        }
      }

      if (fake) {
        const fixture = loadFakeFixtureDecisions(options.fixturePath);
        for (const window of windows) {
          if (mergeExtensionState.decisions.has(window.windowId)) continue;
          const decisions = fakeWindowDecisions(window, fixture, warnings);
          mergeExtensionState.decisions.set(window.windowId, {
            windowId: window.windowId,
            origin: "agent",
            decisions,
          });
          writeDecisionRecords(decisionsPath, mergeExtensionState.decisions);
        }
      } else {
        const ownership =
          record.doc.pipelineTaskId !== undefined
            ? ({ kind: "task", taskId: record.doc.pipelineTaskId as TaskId } as const)
            : ({ kind: "ownerless" } as const);
        const conversation = await harness.createConversation(
          {
            ownership,
            agent: {
              model: { provider: "openrouter", modelId: agentModel },
              maxTurns: 10,
            },
          },
          BACKGROUND_CONTEXT,
        );
        agentConversationId = conversation.id;
        for (const window of windows) {
          if (mergeExtensionState.decisions.has(window.windowId)) continue;
          const prompt = [
            `Resolva a janela de merge ${window.windowId} (${window.turns.length} turno(s)).`,
            `Chame get_turn_candidates("${window.windowId}") e depois record_merge_decision("${window.windowId}", turns) com uma decisão para cada turnId.`,
          ].join("\n");
          const submission = await conversation.submit(
            {
              type: "input",
              content: prompt,
              requestId: `merge:${meetingId}:${window.windowId}`,
            },
            BACKGROUND_CONTEXT,
          );
          await submission.wait(BACKGROUND_CONTEXT);
          const recorded = mergeExtensionState.decisions.get(window.windowId);
          if (!recorded) {
            const decisions = window.turns.map(makeFallbackDecision);
            mergeExtensionState.decisions.set(window.windowId, {
              windowId: window.windowId,
              origin: "fallback",
              decisions,
            });
            writeDecisionRecords(decisionsPath, mergeExtensionState.decisions);
            warnings.push(
              `Window ${window.windowId}: agent did not record valid decisions; deterministic fallback applied.`,
            );
          }
        }
      }
      agentUsageCost = 0;
      if (!fake && agentConversationId !== undefined) {
        const conversationUsage = await harness.snapshot(
          UsageDoc,
          agentConversationId as import("@earendil-works/pi-durable").ConversationId,
          BACKGROUND_CONTEXT,
        );
        if (conversationUsage) {
          agentUsageCost = aggregateAgentCost(
            conversationUsage as { models: Record<string, unknown> },
          );
        }
      }
    }

    const reportTurns: MergeReportTurn[] = [];
    const decisionByTurn = new Map<
      string,
      { decision: AgentTurnDecision; origin: MergeReportTurn["origin"] }
    >();
    for (const window of mergeExtensionState.windows.values()) {
      const recordForWindow = mergeExtensionState.decisions.get(window.windowId);
      if (!recordForWindow) continue;
      for (const decision of recordForWindow.decisions) {
        decisionByTurn.set(decision.turnId, {
          decision,
          origin: recordForWindow.origin,
        });
      }
    }
    const windowTurnLookup = new Map<string, MergeWindow>();
    for (const window of mergeExtensionState.windows.values()) {
      for (const turn of window.turns) windowTurnLookup.set(turn.turnId, window);
    }

    for (let index = 0; index < inputTurns.length; index += 1) {
      const turn = inputTurns[index]!;
      const classification = classifications[index]!;
      let decisionKind: MergeDecisionKind;
      let text: string;
      let origin: MergeReportTurn["origin"];
      let disputedSpans: DisputedSpan[] | undefined;
      let reason = classification.reason;
      const recorded = decisionByTurn.get(turn.turnId);
      if (recorded && (classification.needsAgent || classification.decision === "not_understood")) {
        decisionKind = recorded.decision.decision;
        text = recorded.decision.text.trim();
        origin = recorded.origin;
        disputedSpans = recorded.decision.disputedSpans;
      } else if (!classification.needsAgent) {
        decisionKind = classification.decision ?? "not_understood";
        text = classification.text;
        origin = "deterministic";
        if (decisionKind === "not_understood") {
          disputedSpans = [
            {
              alternatives: classification.alternativeTexts,
              reason: classification.reason ?? "divergência",
            },
          ];
        }
      } else {
        decisionKind = "not_understood";
        text = NOT_UNDERSTOOD_MARKER;
        origin = "fallback";
        disputedSpans = [
          {
            alternatives: classification.alternativeTexts,
            reason: "agente não produziu decisão",
          },
        ];
        reason = "agent_missing";
      }
      reportTurns.push({
        turnId: turn.turnId,
        startS: turn.startS,
        endS: turn.endS,
        label: turn.label,
        candidates: turn.candidates,
        similarities: classification.similarities,
        sensitive: classification.sensitive,
        classification: classification.classification,
        decision: decisionKind,
        origin,
        text,
        ...(classification.chosenModel ? { chosenModel: classification.chosenModel } : {}),
        ...(classification.majorityModels
          ? { majorityModels: classification.majorityModels }
          : {}),
        ...(reason ? { reason } : {}),
        alternativeTexts: classification.alternativeTexts,
        ...(disputedSpans && disputedSpans.length > 0 ? { disputedSpans } : {}),
      });
    }

    const summary: MergeReportSummary = {
      turns: reportTurns.length,
      consensus: reportTurns.filter((turn) => turn.decision === "consensus").length,
      majority: reportTurns.filter((turn) => turn.decision === "majority").length,
      judged: reportTurns.filter((turn) => turn.decision === "judged").length,
      notUnderstood: reportTurns.filter((turn) => turn.decision === "not_understood").length,
    };
    const report: MergeReport = {
      version: MERGE_REPORT_VERSION,
      meetingId,
      audioSha256: record.doc.audio.sha256,
      promptVersion,
      consensusVersion,
      mode,
      ...(agentModel ? { agentModel } : {}),
      ...(agentConversationId !== undefined ? { agentConversationId } : {}),
      inputHash,
      summary,
      ...(agentUsageCost > 0 ? { agentUsage: { costUsd: agentUsageCost } } : {}),
      turns: reportTurns,
      warnings: [...warnings],
    };

    const mergedText = `${reportTurns
      .map(
        (turn) =>
          `[${formatTimestamp(turn.startS)}] [${turn.label}]: ${turn.text}`,
      )
      .join("\n")}\n`;
    let updated = writeTextIfChanged(mergedPath, mergedText);
    updated = writeJsonIfChanged(reportPath, report) || updated;

    const sttCost = Object.values(record.doc.models).reduce(
      (sum, entry) => sum + (entry.usage?.costUsd ?? 0),
      0,
    );
    const consensusTurns = summary.turns - summary.notUnderstood;
    const mergeData: NonNullable<MeetingDoc["merge"]> = {
      reportPath: MERGE_REPORT_PATH,
      turns: summary.turns,
      consensusTurns,
      notUnderstoodTurns: summary.notUnderstood,
      ...(agentConversationId !== undefined ? { agentConversationId } : {}),
    };
    const mergedWarnings = Array.from(
      new Set([...(record.doc.warnings ?? []), ...report.warnings]),
    );
    const docNeedsUpdate =
      record.doc.status !== "identifying" ||
      JSON.stringify(record.doc.merge ?? null) !== JSON.stringify(mergeData) ||
      JSON.stringify(record.doc.warnings ?? []) !== JSON.stringify(mergedWarnings) ||
      Math.abs(record.doc.costUsd - (sttCost + agentUsageCost)) > 1e-9 ||
      record.doc.error !== undefined;
    let doc = record.doc;
    if (docNeedsUpdate) {
      await harness.commit(async (tx) => {
        const draft = await tx.doc(MeetingDocToken, record.conversationId);
        draft.status = "identifying";
        delete draft.error;
        draft.merge = mergeData;
        draft.costUsd = sttCost + agentUsageCost;
        if (mergedWarnings.length > 0) draft.warnings = mergedWarnings;
        else delete draft.warnings;
      }, BACKGROUND_CONTEXT);
      const saved = await harness.snapshot(
        MeetingDocToken,
        record.conversationId,
        BACKGROUND_CONTEXT,
      );
      if (saved) doc = saved;
      updated = true;
    }

    return {
      meetingId,
      status: "identifying",
      mode,
      report,
      mergedPath,
      reportPath,
      updated,
      warnings: report.warnings,
      doc,
    };
  } finally {
    await opened.close();
  }
}

