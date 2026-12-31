import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  anonymizeCandidates,
  buildMergeWindows,
  createMergeExtension,
  decisionsPathForMeeting,
  loadDecisionRecords,
  loadMergePrompt,
  MERGE_PROMPT_VERSION,
  validateWindowDecisionRecord,
  writeDecisionRecords,
  type MergeAgentState,
  type MergeWindow,
} from "../src/agents/merge.js";
import { makeTempProject } from "./helpers.js";

describe("merge agent utilities", () => {
  it("loads the versioned prompt with merge rules", () => {
    expect(MERGE_PROMPT_VERSION).toBe("merge.v1");
    const prompt = loadMergePrompt();
    expect(prompt).toContain("merge.v1");
    expect(prompt).toContain("record_merge_decision");
    expect(prompt).toContain("[não entendido]");
    expect(prompt).toContain("[Person N]");
  });

  it("anonymizes candidates deterministically per turn without model names", () => {
    const candidates = {
      "microsoft/mai-transcribe-2": "texto mai",
      "openai/whisper-large-v3-turbo": "texto whisper",
      "elevenlabs/scribe-v2": "texto scribe",
    };
    const first = anonymizeCandidates("t0001", candidates);
    const second = anonymizeCandidates("t0001", {
      "elevenlabs/scribe-v2": "texto scribe",
      "microsoft/mai-transcribe-2": "texto mai",
      "openai/whisper-large-v3-turbo": "texto whisper",
    });
    expect(second).toEqual(first);
    expect(Object.keys(first).sort()).toEqual(["A", "B", "C"]);
    expect(Object.values(first).sort()).toEqual([
      "texto mai",
      "texto scribe",
      "texto whisper",
    ]);
    expect(JSON.stringify(first)).not.toContain("microsoft");
    expect(JSON.stringify(first)).not.toContain("scribe-v2");
  });

  it("builds bounded windows of pending turns", () => {
    const turns = Array.from({ length: 5 }, (_, index) => ({
      turnId: `t${index + 1}`,
      startS: index,
      endS: index + 1,
      label: "Person 1",
      candidates: { a: `texto ${index}` },
    }));
    const windows = buildMergeWindows(turns, { maxTurns: 2 });
    expect(windows.map((window) => window.windowId)).toEqual(["w0001", "w0002", "w0003"]);
    expect(windows.map((window) => window.turns.length)).toEqual([2, 2, 1]);
  });

  it("persists decision records and validates guardrails per window", () => {
    const cwd = makeTempProject("minutes-merge-agent-");
    const path = decisionsPathForMeeting(cwd);
    const window: MergeWindow = {
      windowId: "w0001",
      turns: [
        {
          turnId: "t0001",
          startS: 0,
          endS: 2,
          label: "Person 1",
          candidates: { A: "vamos revisar o projeto", B: "vamos revisar o projeto novo" },
        },
      ],
    };
    const record = {
      windowId: "w0001",
      origin: "agent" as const,
      decisions: [
        {
          turnId: "t0001",
          text: "vamos revisar o projeto novo",
          decision: "judged" as const,
        },
      ],
    };
    expect(validateWindowDecisionRecord(window, record).ok).toBe(true);
    writeDecisionRecords(path, new Map([["w0001", record]]));
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      version: 1,
      windows: { w0001: { windowId: "w0001", origin: "agent" } },
    });
    expect(loadDecisionRecords(path).get("w0001")).toEqual(record);
    expect(decisionsPathForMeeting(cwd)).toBe(join(cwd, "derived/merge/decisions.json"));

    const bad = {
      ...record,
      decisions: [{ turnId: "t0001", text: "inventado", decision: "judged" as const }],
    };
    expect(validateWindowDecisionRecord(window, bad).ok).toBe(false);
    const missing = { ...record, decisions: [] };
    expect(validateWindowDecisionRecord(window, missing).errors.join(" ")).toContain(
      "missing decision",
    );
    const unknown = {
      ...record,
      decisions: [
        ...record.decisions,
        { turnId: "t9999", text: "x", decision: "judged" as const },
      ],
    };
    expect(validateWindowDecisionRecord(window, unknown).errors.join(" ")).toContain(
      "unknown turnId",
    );
  });

  it("executes get_turn_candidates and record_merge_decision tools with guardrail", async () => {
    const cwd = makeTempProject("minutes-merge-tools-");
    const state: MergeAgentState = {
      windows: new Map([
        [
          "w0001",
          {
            windowId: "w0001",
            turns: [
              {
                turnId: "t0001",
                startS: 0,
                endS: 2,
                label: "Person 1",
                candidates: { A: "bom dia a todos", B: "bom dia a todos." },
              },
            ],
          },
        ],
      ]),
      decisions: new Map(),
      decisionsPath: join(cwd, "derived/merge/decisions.json"),
    };
    const extension = createMergeExtension(state);
    expect(extension.name).toBe("minutes.merge");
    const tools = extension.tools ?? [];
    expect(tools.map((tool) => tool.name)).toEqual([
      "get_turn_candidates",
      "record_merge_decision",
    ]);
    const getTool = tools.find((tool) => tool.name === "get_turn_candidates")!;
    const recordTool = tools.find((tool) => tool.name === "record_merge_decision")!;
    const api = {} as Parameters<typeof getTool.execute>[1];
    const getResult = await getTool.execute({ windowId: "w0001" }, api, {} as never);
    expect(JSON.stringify(getResult)).toContain("bom dia a todos");
    expect(JSON.stringify(getResult)).not.toContain("mai-transcribe");

    await expect(
      recordTool.execute(
        {
          windowId: "w0001",
          turns: [{ turnId: "t0001", text: "texto inventado", decision: "judged" }],
        },
        api,
        {} as never,
      ),
    ).rejects.toThrow(/Guardrail rejected/);

    const okResult = await recordTool.execute(
      {
        windowId: "w0001",
        turns: [{ turnId: "t0001", text: "bom dia a todos", decision: "consensus" }],
      },
      api,
      {} as never,
    );
    expect(okResult).toMatchObject({ structuredOutput: { ok: true, windowId: "w0001", turns: 1 } });
    expect(existsSync(state.decisionsPath)).toBe(true);
    expect(state.decisions.get("w0001")?.decisions[0]?.text).toBe("bom dia a todos");
  });
});
