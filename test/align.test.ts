import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { MeetingDocToken } from "../src/durable/meeting-doc.js";
import { openMinutesHarness } from "../src/durable/storage.js";
import { alignMeeting } from "../src/align.js";
import { ingestAudio } from "../src/ingest.js";
import { alignArtifacts } from "../src/pipeline/align.js";
import type { TranscriptionArtifact } from "../src/transcribe-core.js";
import { generateTone, makeTempProject } from "./helpers.js";

function loadFixture(name: string): TranscriptionArtifact {
  const path = join(process.cwd(), "test", "fixtures", "alignment", name);
  return JSON.parse(readFileSync(path, "utf8")) as TranscriptionArtifact;
}

const context = {
  meetingId: "2026_12_30_deadbeef",
  audioSha256: "a".repeat(64),
  durationS: 20,
};

describe("alignment core", () => {
  it("deduplicates chunk overlap, maps diarizers and builds candidates", () => {
    const artifacts = [
      loadFixture("mai.json"),
      loadFixture("scribe.json"),
      loadFixture("whisper.json"),
    ];
    const { alignment, inputHash } = alignArtifacts(artifacts, context);
    expect(inputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(alignment.version).toBe(1);
    expect(alignment.meetingId).toBe(context.meetingId);
    expect(alignment.primaryDiarizer).toBe("microsoft/mai-transcribe-2");
    expect(alignment.secondaryDiarizer).toBe("elevenlabs/scribe-v2");
    expect(alignment.fallback).toBe(false);
    expect(alignment.confidence).toBe("high");
    expect(alignment.warnings).toEqual([]);
    expect(alignment.turnCount).toBe(5);
    expect(alignment.turns).toHaveLength(5);
    expect(alignment.turns.map((turn) => turn.turnId)).toEqual([
      "t0001",
      "t0002",
      "t0003",
      "t0004",
      "t0005",
    ]);
    expect(alignment.models.map((model) => [model.alias, model.role])).toEqual([
      ["scribe", "secondary"],
      ["mai", "primary"],
      ["whisper", "text"],
    ]);

    for (let i = 0; i < alignment.turns.length; i += 1) {
      const turn = alignment.turns[i]!;
      expect(turn.startS).toBeLessThanOrEqual(turn.endS);
      expect(turn.startS).toBeGreaterThanOrEqual(0);
      expect(turn.endS).toBeLessThanOrEqual(context.durationS);
      expect(turn.speakerAgreement).toBe(true);
      if (i > 0) {
        expect(turn.startS).toBeGreaterThanOrEqual(alignment.turns[i - 1]!.startS);
      }
    }

    const first = alignment.turns[0]!;
    expect(first.localLabels).toEqual({ mai: "chunk0:S0", scribe: "chunk0:S1" });
    expect(first.startS).toBe(0);
    expect(first.endS).toBe(2);
    expect(first.candidates["microsoft/mai-transcribe-2"]?.text).toBe("Bom dia.");
    expect(first.candidates["openai/whisper-large-v3-turbo"]?.source).toBe("words");

    const overlapTurn = alignment.turns[2]!;
    expect(overlapTurn.startS).toBe(10);
    expect(overlapTurn.endS).toBe(11.5);
    for (const candidate of Object.values(overlapTurn.candidates)) {
      expect(candidate.text.match(/Fim/g)).toHaveLength(1);
      expect(candidate.text.match(/trecho/g)).toHaveLength(1);
    }
    expect(overlapTurn.candidates["microsoft/mai-transcribe-2"]?.tokenCount).toBe(4);
  });

  it("is deterministic for the same input", () => {
    const artifacts = [
      loadFixture("whisper.json"),
      loadFixture("scribe.json"),
      loadFixture("mai.json"),
    ];
    const first = alignArtifacts(artifacts, context);
    const second = alignArtifacts([...artifacts].reverse(), context);
    expect(second.inputHash).toBe(first.inputHash);
    expect(JSON.stringify(second.alignment)).toBe(JSON.stringify(first.alignment));
  });

  it("marks speakerAgreement=false and warns when diarizers disagree", () => {
    const mai = loadFixture("mai.json");
    const scribe = loadFixture("scribe.json");
    // Make Scribe label chunk0:S0 appear for two different primary speakers.
    scribe.chunks[0]!.segments[0]!.speaker = 0;
    const { alignment } = alignArtifacts([mai, scribe], context);
    expect(alignment.turns.some((turn) => !turn.speakerAgreement)).toBe(true);
    expect(alignment.warnings.some((warning) => /disagreement/.test(warning))).toBe(true);
    expect(alignment.confidence).toBe("medium");
  });

  it("handles 2 models with only one diarizer and segment fallback when words are absent", () => {
    const mai = loadFixture("mai.json");
    const whisper = loadFixture("whisper.json");
    whisper.chunks.forEach((chunk) => {
      chunk.words = [];
    });
    const { alignment } = alignArtifacts([mai, whisper], context);
    expect(alignment.primaryDiarizer).toBe("microsoft/mai-transcribe-2");
    expect(alignment.secondaryDiarizer).toBeNull();
    expect(alignment.confidence).toBe("medium");
    expect(alignment.warnings.some((warning) => /Only one diarization/.test(warning))).toBe(true);
    expect(alignment.turnCount).toBeGreaterThanOrEqual(4);
    const turn = alignment.turns[0]!;
    expect(turn.candidates["openai/whisper-large-v3-turbo"]).toMatchObject({
      source: "segments",
      text: "Bom dia",
    });
    expect(alignment.models.find((model) => model.alias === "whisper")).toMatchObject({
      usedWords: false,
      hasDiarization: false,
    });
  });

  it("falls back to segments and low confidence when no model has diarization", () => {
    const whisper = loadFixture("whisper.json");
    const other: TranscriptionArtifact = JSON.parse(JSON.stringify(whisper)) as TranscriptionArtifact;
    other.model = "other/no-diarization";
    const { alignment } = alignArtifacts([whisper, other], context);
    expect(alignment.fallback).toBe(true);
    expect(alignment.primaryDiarizer).toBeNull();
    expect(alignment.secondaryDiarizer).toBeNull();
    expect(alignment.confidence).toBe("low");
    expect(alignment.warnings.some((warning) => /No diarization model/.test(warning))).toBe(true);
    expect(alignment.turnCount).toBeGreaterThan(0);
    expect(alignment.turns.every((turn) => Object.keys(turn.localLabels).length === 0)).toBe(true);
    expect(alignment.turns[0]!.candidates["openai/whisper-large-v3-turbo"]?.text).toBe(
      "Bom dia Oi Marcelo",
    );
  });

  it("creates fallback turns for tokens outside diarized turns", () => {
    const mai = loadFixture("mai.json");
    const scribe = loadFixture("scribe.json");
    for (const artifact of [mai, scribe]) {
      const chunk = artifact.chunks[1]!;
      chunk.segments = chunk.segments.filter((segment) => !segment.text.includes("Tchau"));
      chunk.words = chunk.words.filter((word) => !word.word.includes("Tchau"));
    }
    const whisper = loadFixture("whisper.json");
    for (const chunk of whisper.chunks) {
      for (const segment of chunk.segments) {
        if (segment.text.includes("Tchau")) {
          segment.startS = 18.5;
          segment.endS = 19;
        }
      }
      for (const word of chunk.words) {
        if (word.word.includes("Tchau")) {
          word.startS = 18.5;
          word.endS = 19;
        }
      }
    }
    const { alignment } = alignArtifacts([mai, scribe, whisper], context);
    expect(alignment.warnings.some((warning) => /fallback turn/.test(warning))).toBe(true);
    const fallbackTurns = alignment.turns.filter((turn) => turn.fallback);
    expect(fallbackTurns.length).toBeGreaterThan(0);
    expect(
      fallbackTurns.some((turn) =>
        Object.values(turn.candidates).some((candidate) => candidate.text.includes("Tchau")),
      ),
    ).toBe(true);
  });
});

describe("align command and artifact", () => {
  it("aligns fake transcriptions, writes alignment.json, updates doc and is idempotent", async () => {
    const cwd = makeTempProject("minutes-align-");
    const audio = join(cwd, "curto.wav");
    generateTone(audio, 4);
    const config = loadConfig({ env: { OPENROUTER_API_KEY: "sk-or-test" }, cwd });
    const ingested = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });

    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      cwd,
      env: { OPENROUTER_API_KEY: "sk-or-test" },
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    };
    expect(await runCli(["transcribe", ingested.meetingId, "--fake"], io)).toBe(0);
    stdout.length = 0;
    stderr.length = 0;

    expect(await runCli(["align", ingested.meetingId], io)).toBe(0);
    expect(stdout.join("\n")).toContain("Alinhado");
    expect(stdout.join("\n")).toContain("2 turno(s)");

    const alignmentPath = join(
      cwd,
      "meetings",
      ingested.meetingId,
      "derived",
      "alignment.json",
    );
    expect(existsSync(alignmentPath)).toBe(true);
    const alignment = JSON.parse(readFileSync(alignmentPath, "utf8"));
    expect(alignment.meetingId).toBe(ingested.meetingId);
    expect(alignment.turnCount).toBe(2);
    expect(alignment.primaryDiarizer).toBe("microsoft/mai-transcribe-2");
    expect(alignment.secondaryDiarizer).toBe("elevenlabs/scribe-v2");
    expect(alignment.turns[0].candidates["microsoft/mai-transcribe-2"].text).toContain(
      "Bom dia a todos",
    );
    expect(alignment.turns[1].candidates["openai/whisper-large-v3-turbo"].text).toContain(
      "Vamos comecar",
    );

    const opened = await openMinutesHarness(config, { readOnly: true });
    try {
      const doc = await opened.harness.snapshot(
        MeetingDocToken,
        ingested.conversationId,
        BACKGROUND_CONTEXT,
      );
      expect(doc?.status).toBe("linking");
      expect(doc?.alignment).toEqual({
        artifact: "derived/alignment.json",
        speakerCount: 2,
        confidence: "high",
        warnings: [],
      });
    } finally {
      await opened.close();
    }

    const mtimeBefore = statSync(alignmentPath).mtimeMs;
    const contentBefore = readFileSync(alignmentPath, "utf8");
    stdout.length = 0;
    expect(await runCli(["align", ingested.meetingId], io)).toBe(0);
    expect(stdout.join("\n")).toContain("já está alinhado");
    expect(statSync(alignmentPath).mtimeMs).toBe(mtimeBefore);
    expect(readFileSync(alignmentPath, "utf8")).toBe(contentBefore);

    stdout.length = 0;
    expect(
      await runCli(["show", ingested.meetingId, "--format", "alignment"], io),
    ).toBe(0);
    const human = stdout.join("\n");
    expect(human).toContain("turnCount: 2");
    expect(human).toContain("incompleteTurns: 0/2");
    expect(human).toContain("primaryDiarizer: microsoft/mai-transcribe-2");
    expect(human).toContain("t0001");

    stdout.length = 0;
    expect(
      await runCli(["show", ingested.meetingId, "--format", "alignment", "--json"], io),
    ).toBe(0);
    const shown = JSON.parse(stdout.join("\n"));
    expect(shown).toEqual(alignment);
  });

  it("fails clearly when alignment artifact or transcriptions are missing", async () => {
    const cwd = makeTempProject("minutes-align-missing-");
    const audio = join(cwd, "curto.wav");
    generateTone(audio, 4);
    const config = loadConfig({ env: { OPENROUTER_API_KEY: "sk-or-test" }, cwd });
    const ingested = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });
    await expect(alignMeeting(config, ingested.meetingId)).rejects.toThrow(
      /at least 2 transcription artifacts/,
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(["show", ingested.meetingId, "--format", "alignment"], {
      cwd,
      env: { OPENROUTER_API_KEY: "sk-or-test" },
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });
    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("Alignment not found");
    expect(stdout).toEqual([]);
  });
});
