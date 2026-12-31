import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { loadConfig, type MinutesConfig } from "../src/config.js";
import { MeetingDocToken } from "../src/durable/meeting-doc.js";
import { openMinutesHarness } from "../src/durable/storage.js";
import { ingestAudio } from "../src/ingest.js";
import { mergeMeeting, type MergeReport } from "../src/merge.js";
import { atomicWriteJson } from "../src/paths.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { makeTempProject } from "./helpers.js";

const MODELS = [
  "microsoft/mai-transcribe-2",
  "openai/whisper-large-v3-turbo",
  "elevenlabs/scribe-v2",
];
const FIXTURE_PATH = join(process.cwd(), "test", "fixtures", "merge", "fake-decisions.json");

function configFor(cwd: string, extra: Record<string, string> = {}): MinutesConfig {
  return loadConfig({
    env: { OPENROUTER_API_KEY: "sk-or-test", ...extra },
    cwd,
  });
}

function writeMeetingArtifacts(
  cwd: string,
  meetingId: string,
  meetingDir: string,
  audioSha256: string,
  turns: Array<{
    turnId: string;
    startS: number;
    endS: number;
    clusterId: string;
    candidates: Record<string, string>;
  }>,
) {
  mkdirSync(join(meetingDir, "derived", "speakers"), { recursive: true });
  atomicWriteJson(join(meetingDir, "derived", "alignment.json"), {
    version: 1,
    meetingId,
    audioSha256,
    durationS: 20,
    inputHash: `align-${meetingId}`,
    models: [],
    primaryDiarizer: "microsoft/mai-transcribe-2",
    secondaryDiarizer: "elevenlabs/scribe-v2",
    fallback: false,
    turnCount: turns.length,
    speakerCount: 2,
    confidence: "high",
    warnings: [],
    turns: turns.map((turn) => ({
      turnId: turn.turnId,
      startS: turn.startS,
      endS: turn.endS,
      localLabels: { mai: "chunk0:S0" },
      speakerAgreement: true,
      clusterId: turn.clusterId,
      candidates: Object.fromEntries(
        Object.entries(turn.candidates).map(([model, text]) => [
          model,
          {
            model,
            text,
            source: "words",
            tokenCount: text.split(/\s+/).length,
            startS: turn.startS,
            endS: turn.endS,
          },
        ]),
      ),
    })),
  });
  atomicWriteJson(join(meetingDir, "derived", "speakers", "clusters.json"), {
    version: 1,
    clusters: [
      { clusterId: "c_01", label: "Person 1" },
      { clusterId: "c_02", label: "Person 2" },
    ],
  });
}

async function createMergeMeeting(
  cwd: string,
  config: MinutesConfig,
  options: {
    name: string;
    turns: Array<{
      turnId: string;
      startS: number;
      endS: number;
      clusterId: string;
      candidates: Record<string, string>;
    }>;
  },
) {
  const audioPath = join(cwd, `${options.name}.mp3`);
  writeFileSync(audioPath, Buffer.from(`fake-audio-${options.name}`));
  const ingested = await ingestAudio(config, { audioPath, date: "2026-12-31" });
  const meetingDir = join(cwd, "meetings", ingested.meetingId);
  writeMeetingArtifacts(
    cwd,
    ingested.meetingId,
    meetingDir,
    ingested.doc.audio.sha256,
    options.turns,
  );
  return { ingested, meetingDir };
}

function standardTurns() {
  return [
    {
      turnId: "t0001",
      startS: 1.2,
      endS: 3,
      clusterId: "c_01",
      candidates: {
        [MODELS[0]!]: "Bom dia a todos.",
        [MODELS[1]!]: "bom dia a todos",
        [MODELS[2]!]: "Bom dia a todos!",
      },
    },
    {
      turnId: "t0002",
      startS: 65.4,
      endS: 68,
      clusterId: "c_02",
      candidates: {
        [MODELS[0]!]: "vamos comecar a reuniao agora",
        [MODELS[1]!]: "vamos comecar a reuniao agora.",
        [MODELS[2]!]: "o orcamento esta aprovado",
      },
    },
    {
      turnId: "t0003",
      startS: 70,
      endS: 73,
      clusterId: "c_01",
      candidates: {
        [MODELS[0]!]: "o total e 10 reais",
        [MODELS[1]!]: "o total e 20 reais",
        [MODELS[2]!]: "o total e 10 reais",
      },
    },
    {
      turnId: "t0004",
      startS: 74,
      endS: 77,
      clusterId: "c_02",
      candidates: {
        [MODELS[0]!]: "vamos falar sobre o projeto",
        [MODELS[1]!]: "o time terminou a tarefa",
        [MODELS[2]!]: "precisamos revisar o documento",
      },
    },
  ];
}

describe("merge", () => {
  it("runs consensus + fake agent, writes transcript/report and is idempotent", async () => {
    const cwd = makeTempProject("minutes-merge-");
    const config = configFor(cwd);
    const { ingested, meetingDir } = await createMergeMeeting(cwd, config, {
      name: "meeting",
      turns: standardTurns(),
    });

    const result = await mergeMeeting(config, ingested.meetingId, {
      fake: true,
      fixturePath: FIXTURE_PATH,
    });
    expect(result.mode).toBe("fake");
    expect(result.status).toBe("identifying");
    expect(result.updated).toBe(true);
    expect(result.report.summary).toEqual({
      turns: 4,
      consensus: 1,
      majority: 1,
      judged: 1,
      notUnderstood: 1,
    });
    expect(result.report.turns.map((turn) => [turn.turnId, turn.decision, turn.origin])).toEqual([
      ["t0001", "consensus", "deterministic"],
      ["t0002", "majority", "deterministic"],
      ["t0003", "not_understood", "deterministic"],
      ["t0004", "judged", "agent"],
    ]);
    expect(result.report.turns[2]!.text).toBe("o total e [não entendido] reais");
    expect(result.report.turns[2]!.text).not.toContain("10");
    expect(result.report.turns[2]!.text).not.toContain("20");
    expect(result.report.turns[2]!.sensitive.numbersDivergent).toBe(true);
    expect(result.report.turns[3]!.text).toBe("vamos revisar o projeto");

    const mergedPath = join(meetingDir, "transcript.merged.md");
    const reportPath = join(meetingDir, "merge_report.json");
    expect(existsSync(mergedPath)).toBe(true);
    expect(existsSync(reportPath)).toBe(true);
    const merged = readFileSync(mergedPath, "utf8");
    expect(merged).toContain("[00:00:01] [Person 1]: Bom dia a todos");
    expect(merged).toContain("[00:01:05] [Person 2]: vamos comecar a reuniao agora");
    expect(merged).toContain("[00:01:10] [Person 1]: o total e [não entendido] reais");
    expect(merged).toContain("[00:01:14] [Person 2]: vamos revisar o projeto");
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as MergeReport;
    expect(report).toEqual(result.report);
    expect(report.turns[0]!.candidates[MODELS[0]!]).toBe("Bom dia a todos.");
    expect(report.turns[0]!.similarities.length).toBe(3);

    const opened = await openMinutesHarness(config, { readOnly: true });
    try {
      const doc = await opened.harness.snapshot(
        MeetingDocToken,
        ingested.conversationId,
        BACKGROUND_CONTEXT,
      );
      expect(doc?.status).toBe("identifying");
      expect(doc?.merge).toEqual({
        reportPath: "merge_report.json",
        turns: 4,
        consensusTurns: 3,
        notUnderstoodTurns: 1,
      });
      expect(doc?.costUsd).toBe(0);
    } finally {
      await opened.close();
    }

    const mtimeMerged = statSync(mergedPath).mtimeMs;
    const mtimeReport = statSync(reportPath).mtimeMs;
    const rerun = await mergeMeeting(config, ingested.meetingId, {
      fake: true,
      fixturePath: FIXTURE_PATH,
    });
    expect(rerun.updated).toBe(false);
    expect(rerun.report).toEqual(result.report);
    expect(statSync(mergedPath).mtimeMs).toBe(mtimeMerged);
    expect(statSync(reportPath).mtimeMs).toBe(mtimeReport);
  });

  it("rejects an invalid fake fixture decision with guardrail and falls back", async () => {
    const cwd = makeTempProject("minutes-merge-guardrail-");
    const config = configFor(cwd);
    const { ingested, meetingDir } = await createMergeMeeting(cwd, config, {
      name: "guardrail",
      turns: standardTurns(),
    });
    const badFixture = join(cwd, "bad-fixture.json");
    writeFileSync(
      badFixture,
      JSON.stringify({
        turns: { t0004: { text: "texto completamente inventado xyz", decision: "judged" } },
      }),
    );
    const result = await mergeMeeting(config, ingested.meetingId, {
      fake: true,
      fixturePath: badFixture,
    });
    expect(result.report.turns[3]!.decision).toBe("not_understood");
    expect(result.report.turns[3]!.origin).toBe("agent");
    expect(result.report.warnings.some((warning) => /rejected by guardrail/.test(warning))).toBe(
      true,
    );
    expect(readFileSync(join(meetingDir, "transcript.merged.md"), "utf8")).toContain(
      "[não entendido]",
    );
  });

  it("runs deterministic merge without chat model when all turns resolve locally", async () => {
    const cwd = makeTempProject("minutes-merge-det-");
    const config = loadConfig({
      env: { OPENROUTER_API_KEY: "", MINUTES_CHAT_MODEL_MERGE: "" },
      cwd,
      requireApiKey: false,
    });
    const { ingested } = await createMergeMeeting(cwd, config, {
      name: "deterministic",
      turns: standardTurns().slice(0, 2),
    });
    const result = await mergeMeeting(config, ingested.meetingId);
    expect(result.mode).toBe("deterministic");
    expect(result.report.summary.notUnderstood).toBe(0);
    expect(result.report.turns.every((turn) => turn.origin === "deterministic")).toBe(true);
  });

  it("requires alignment and clusters before merging", async () => {
    const cwd = makeTempProject("minutes-merge-missing-");
    const config = configFor(cwd);
    const audioPath = join(cwd, "meeting.mp3");
    writeFileSync(audioPath, Buffer.from("fake-audio"));
    const ingested = await ingestAudio(config, { audioPath, date: "2026-12-31" });
    await expect(mergeMeeting(config, ingested.meetingId, { fake: true })).rejects.toThrow(
      /Alignment not found/,
    );
  });

  it("supports CLI merge --fake, show --format merged and status --json", async () => {
    const cwd = makeTempProject("minutes-merge-cli-");
    const config = configFor(cwd);
    const { ingested } = await createMergeMeeting(cwd, config, {
      name: "cli",
      turns: standardTurns(),
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      cwd,
      env: {
        OPENROUTER_API_KEY: "sk-or-test",
        MINUTES_MERGE_FIXTURE: FIXTURE_PATH,
      },
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    };
    expect(await runCli(["merge", ingested.meetingId, "--fake"], io)).toBe(0);
    const output = stdout.join("\n");
    expect(output).toContain("Merge");
    expect(output).toContain("consensus=1 majority=1 judged=1 not_understood=1");

    stdout.length = 0;
    expect(await runCli(["merge", ingested.meetingId, "--fake"], io)).toBe(0);
    expect(stdout.join("\n")).toContain("já está atualizado");

    stdout.length = 0;
    expect(await runCli(["show", ingested.meetingId, "--format", "merged"], io)).toBe(0);
    const merged = stdout.join("\n");
    expect(merged).toContain("[Person 1]");
    expect(merged).toContain("[não entendido]");

    stdout.length = 0;
    expect(await runCli(["show", ingested.meetingId, "--format", "merged", "--json"], io)).toBe(0);
    const report = JSON.parse(stdout.pop()!) as MergeReport;
    expect(report.summary.turns).toBe(4);

    stdout.length = 0;
    expect(await runCli(["status", ingested.meetingId, "--json"], io)).toBe(0);
    const status = JSON.parse(stdout.join("\n")) as {
      status: string;
      merge?: { turns: number; consensusTurns: number; notUnderstoodTurns: number };
    };
    expect(status.status).toBe("identifying");
    expect(status.merge).toMatchObject({
      turns: 4,
      consensusTurns: 3,
      notUnderstoodTurns: 1,
    });
  });
});
