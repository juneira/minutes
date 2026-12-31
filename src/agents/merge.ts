import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { arr, bool, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { JsonValue } from "@earendil-works/chord/json";
import { atomicWriteJson } from "../paths.js";
import {
  assertAgentDecision,
  type AgentTurnDecision,
  type DisputedSpan,
  type MergeDecisionKind,
} from "../pipeline/consensus.js";

export const MERGE_PROMPT_VERSION = "merge.v1";
export const MERGE_DECISIONS_PATH = "derived/merge/decisions.json";

export interface AnonymizedTurn {
  turnId: string;
  startS: number;
  endS: number;
  label: string;
  candidates: Record<string, string>;
}

export interface MergeWindow {
  windowId: string;
  turns: AnonymizedTurn[];
}

export interface MergeWindowDecisionRecord {
  windowId: string;
  origin: "agent" | "fallback";
  decisions: AgentTurnDecision[];
}

export interface MergeAgentState {
  windows: Map<string, MergeWindow>;
  decisions: Map<string, MergeWindowDecisionRecord>;
  decisionsPath: string;
}

export interface MergeDecisionsFile {
  version: 1;
  windows: Record<string, MergeWindowDecisionRecord>;
}

export function loadMergePrompt(): string {
  const promptPath = fileURLToPath(new URL("../prompts/merge.v1.md", import.meta.url));
  return readFileSync(promptPath, "utf8");
}

export function anonymizeCandidates(
  turnId: string,
  candidates: Record<string, string>,
): Record<string, string> {
  const modelIds = Object.keys(candidates).sort((a, b) => {
    const hashA = createHash("sha256").update(`${turnId}:${a}`).digest("hex");
    const hashB = createHash("sha256").update(`${turnId}:${b}`).digest("hex");
    return hashA.localeCompare(hashB) || a.localeCompare(b);
  });
  const anonymized: Record<string, string> = {};
  modelIds.forEach((modelId, index) => {
    const letter = String.fromCharCode(65 + (index % 26));
    anonymized[letter] = candidates[modelId]!;
  });
  return anonymized;
}

export function buildMergeWindows(
  turns: readonly {
    turnId: string;
    startS: number;
    endS: number;
    label: string;
    candidates: Record<string, string>;
  }[],
  options: { maxTurns?: number; maxChars?: number } = {},
): MergeWindow[] {
  const maxTurns = options.maxTurns ?? 6;
  const maxChars = options.maxChars ?? 6000;
  const windows: MergeWindow[] = [];
  let currentTurns: AnonymizedTurn[] = [];
  let currentChars = 0;

  const flush = () => {
    if (currentTurns.length === 0) return;
    windows.push({
      windowId: `w${String(windows.length + 1).padStart(4, "0")}`,
      turns: currentTurns,
    });
    currentTurns = [];
    currentChars = 0;
  };

  for (const turn of turns) {
    const anonymized: AnonymizedTurn = {
      turnId: turn.turnId,
      startS: turn.startS,
      endS: turn.endS,
      label: turn.label,
      candidates: anonymizeCandidates(turn.turnId, turn.candidates),
    };
    const size = JSON.stringify(anonymized).length;
    if (
      currentTurns.length > 0 &&
      (currentTurns.length >= maxTurns || currentChars + size > maxChars)
    ) {
      flush();
    }
    currentTurns.push(anonymized);
    currentChars += size;
  }
  flush();
  return windows;
}

export function loadDecisionRecords(path: string): Map<string, MergeWindowDecisionRecord> {
  const map = new Map<string, MergeWindowDecisionRecord>();
  if (!existsSync(path)) return map;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return map;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return map;
  const windows = (parsed as { windows?: unknown }).windows;
  if (!windows || typeof windows !== "object" || Array.isArray(windows)) return map;
  for (const [windowId, value] of Object.entries(windows as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as Partial<MergeWindowDecisionRecord>;
    if (record.windowId !== windowId) continue;
    if (!Array.isArray(record.decisions)) continue;
    if (record.origin !== "agent" && record.origin !== "fallback") continue;
    const decisions: AgentTurnDecision[] = [];
    let valid = true;
    for (const item of record.decisions) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        valid = false;
        break;
      }
      const decision = item as Partial<AgentTurnDecision>;
      if (
        typeof decision.turnId !== "string" ||
        typeof decision.text !== "string" ||
        (decision.decision !== "consensus" &&
          decision.decision !== "majority" &&
          decision.decision !== "judged" &&
          decision.decision !== "not_understood")
      ) {
        valid = false;
        break;
      }
      decisions.push({
        turnId: decision.turnId,
        text: decision.text,
        decision: decision.decision,
        ...(Array.isArray(decision.disputedSpans)
          ? { disputedSpans: decision.disputedSpans as DisputedSpan[] }
          : {}),
      });
    }
    if (valid) {
      map.set(windowId, {
        windowId,
        origin: record.origin,
        decisions,
      });
    }
  }
  return map;
}

export function writeDecisionRecords(
  path: string,
  decisions: ReadonlyMap<string, MergeWindowDecisionRecord>,
): void {
  const windows: Record<string, MergeWindowDecisionRecord> = {};
  for (const [windowId, record] of [...decisions.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    windows[windowId] = record;
  }
  const content: MergeDecisionsFile = { version: 1, windows };
  atomicWriteJson(path, content);
}

export function validateWindowDecisionRecord(
  window: MergeWindow,
  record: MergeWindowDecisionRecord,
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (record.windowId !== window.windowId) {
    errors.push(`windowId mismatch: ${record.windowId} != ${window.windowId}`);
  }
  const windowTurnIds = new Set(window.turns.map((turn) => turn.turnId));
  const seen = new Set<string>();
  for (const decision of record.decisions) {
    if (!windowTurnIds.has(decision.turnId)) {
      errors.push(`unknown turnId in window: ${decision.turnId}`);
      continue;
    }
    if (seen.has(decision.turnId)) {
      errors.push(`duplicate decision for ${decision.turnId}`);
      continue;
    }
    seen.add(decision.turnId);
    const turn = window.turns.find((item) => item.turnId === decision.turnId)!;
    const guardrail = validateDecisionWithTurn(turn, decision);
    if (!guardrail.ok) errors.push(...guardrail.errors);
  }
  for (const turnId of windowTurnIds) {
    if (!seen.has(turnId)) errors.push(`missing decision for ${turnId}`);
  }
  return { ok: errors.length === 0, errors };
}

function validateDecisionWithTurn(
  turn: AnonymizedTurn,
  decision: AgentTurnDecision,
): { ok: boolean; errors: string[] } {
  try {
    assertAgentDecision(
      {
        turnId: turn.turnId,
        label: turn.label,
        candidates: turn.candidates,
      },
      decision,
    );
    return { ok: true, errors: [] };
  } catch (error) {
    const errors =
      error && typeof error === "object" && "errors" in error
        ? ((error as { errors?: string[] }).errors ?? [String(error)])
        : [error instanceof Error ? error.message : String(error)];
    return { ok: false, errors };
  }
}

const decisionSchema = obj({
  turnId: str(),
  text: str(),
  decision: oneOf(["consensus", "majority", "judged", "not_understood"]),
  disputedSpans: opt(
    arr(
      obj({
        startS: opt(num()),
        endS: opt(num()),
        alternatives: opt(arr(str())),
        reason: opt(str()),
      }),
    ),
  ),
});

const getTurnCandidatesParameters = obj({ windowId: str() });
const recordMergeDecisionParameters = obj({
  windowId: str(),
  turns: arr(decisionSchema, { minItems: 1 }),
});

export function createMergeExtension(state: MergeAgentState) {
  const getTurnCandidates = defineTool({
    name: "get_turn_candidates",
    description:
      "Return the turn candidates (anonymized as A/B/C) for a merge window.",
    parameters: getTurnCandidatesParameters,
    replay: "safe",
    async execute(args) {
      const window = state.windows.get(args.windowId);
      if (!window) {
        throw new Error(`Unknown merge window: ${args.windowId}`);
      }
      return {
        output: [{ type: "text", text: JSON.stringify(window) }],
      };
    },
  });

  const recordMergeDecision = defineTool({
    name: "record_merge_decision",
    description:
      "Validate and record the merge decisions for every turn in a merge window.",
    parameters: recordMergeDecisionParameters,
    replay: "safe",
    structuredOutputSchema: obj({
      ok: bool(),
      windowId: str(),
      turns: num(),
    }),
    async execute(args) {
      const window = state.windows.get(args.windowId);
      if (!window) {
        throw new Error(`Unknown merge window: ${args.windowId}`);
      }
      const decisions: AgentTurnDecision[] = args.turns.map((decision) => ({
        turnId: decision.turnId,
        text: decision.text,
        decision: decision.decision as MergeDecisionKind,
        ...(decision.disputedSpans
          ? {
              disputedSpans: decision.disputedSpans.map((span) => ({
                ...(span.startS !== undefined ? { startS: span.startS } : {}),
                ...(span.endS !== undefined ? { endS: span.endS } : {}),
                ...(span.alternatives ? { alternatives: span.alternatives } : {}),
                ...(span.reason ? { reason: span.reason } : {}),
              })),
            }
          : {}),
      }));
      const record: MergeWindowDecisionRecord = {
        windowId: window.windowId,
        origin: "agent",
        decisions,
      };
      const validation = validateWindowDecisionRecord(window, record);
      if (!validation.ok) {
        throw new Error(
          `Guardrail rejected window ${window.windowId}: ${validation.errors.join("; ")}`,
        );
      }
      state.decisions.set(window.windowId, record);
      writeDecisionRecords(state.decisionsPath, state.decisions);
      const structured: JsonValue = {
        ok: true,
        windowId: window.windowId,
        turns: decisions.length,
      };
      return {
        output: [
          {
            type: "text",
            text: `Recorded ${decisions.length} merge decision(s) for ${window.windowId}.`,
          },
        ],
        structuredOutput: structured,
      };
    },
  });

  const prompt = loadMergePrompt();
  return defineExtension({
    name: "minutes.merge",
    sections: [section("merge_prompt", () => prompt)],
    tools: [getTurnCandidates, recordMergeDecision],
  });
}

export function decisionsPathForMeeting(meetingDir: string): string {
  return join(meetingDir, MERGE_DECISIONS_PATH);
}
