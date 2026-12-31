import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { loadConfig, type MinutesConfig } from "../src/config.js";
import { MeetingDocToken } from "../src/durable/meeting-doc.js";
import { openMinutesHarness } from "../src/durable/storage.js";
import { ingestAudio } from "../src/ingest.js";
import { linkMeeting } from "../src/link.js";
import { atomicWriteJson } from "../src/paths.js";
import { prepareMeeting } from "../src/prepare.js";
import { readPrepareManifest } from "../src/transcribe-core.js";
import { enrollCluster } from "../src/persons/enroll.js";
import { forgetPerson } from "../src/persons/persons.js";
import { voiceprintsPath } from "../src/persons/voiceprints.js";
import type { EmbeddingProvider } from "../src/voice/embeddings.js";
import { generateToneWav, makeTempProject } from "./helpers.js";

const fixture = JSON.parse(
  readFileSync(join(process.cwd(), "test", "fixtures", "voice", "synthetic-embeddings.json"), "utf8"),
) as { model: string; dim: number; vectors: Record<string, number[]> };
const V = fixture.vectors;
const DIM = fixture.dim;

const testEnv = {
  OPENROUTER_API_KEY: "sk-or-test",
  MINUTES_EMBEDDING_DIM: String(DIM),
};

function configFor(cwd: string, extra: Record<string, string> = {}): MinutesConfig {
  return loadConfig({ env: { ...testEnv, ...extra }, cwd });
}

interface TestTurn {
  startS: number;
  endS: number;
  label: string;
}

async function createMeeting(
  cwd: string,
  config: MinutesConfig,
  options: { frequency: number; turns: TestTurn[]; date: string },
) {
  const audioPath = join(cwd, `audio-${options.frequency}.wav`);
  generateToneWav(audioPath, 6, options.frequency);
  const ingested = await ingestAudio(config, { audioPath, date: options.date });
  await prepareMeeting(config, ingested.meetingId);
  const meetingDir = join(cwd, "meetings", ingested.meetingId);
  const manifest = readPrepareManifest(meetingDir);
  const alignment = {
    version: 1,
    meetingId: ingested.meetingId,
    audioSha256: ingested.doc.audio.sha256,
    durationS: manifest.normalized.probe.durationS,
    inputHash: `alignment-${ingested.meetingId}-${options.frequency}`,
    models: [
      {
        model: "microsoft/mai-transcribe-2",
        alias: "mai",
        hasDiarization: true,
        usedWords: true,
        role: "primary",
      },
    ],
    primaryDiarizer: "microsoft/mai-transcribe-2",
    secondaryDiarizer: null,
    fallback: false,
    turnCount: options.turns.length,
    speakerCount: 2,
    confidence: "high",
    warnings: [],
    turns: options.turns.map((turn, index) => ({
      turnId: `t${String(index + 1).padStart(4, "0")}`,
      startS: turn.startS,
      endS: turn.endS,
      localLabels: { mai: turn.label },
      speakerAgreement: true,
      candidates: {},
    })),
  };
  atomicWriteJson(join(meetingDir, "derived", "alignment.json"), alignment);
  return { ingested, meetingDir, alignment };
}

function makeProvider(
  vectorsByTurn: Record<string, number[]>,
  counter?: { calls: number },
): EmbeddingProvider {
  return {
    model: "ecapa-tdnn:1",
    dim: DIM,
    embed: async (_audio, context) => {
      if (counter) counter.calls += 1;
      return Float32Array.from(vectorsByTurn[context.turnId] ?? V.C!);
    },
  };
}

describe("link", () => {
  it("builds embeddings/clusters/gallery files, enrolls and recognizes across meetings, then forgets", async () => {
    const cwd = makeTempProject("minutes-link-");
    const config = configFor(cwd);

    const meeting1 = await createMeeting(cwd, config, {
      frequency: 440,
      date: "2026-12-30",
      turns: [
        { startS: 0, endS: 2, label: "chunk0:S0" },
        { startS: 2, endS: 4, label: "chunk0:S1" },
        { startS: 4, endS: 6, label: "chunk0:S0" },
      ],
    });
    const counter1 = { calls: 0 };
    const linked1 = await linkMeeting(config, meeting1.ingested.meetingId, {
      embeddingProvider: makeProvider(
        { t0001: V.A!, t0002: V.B!, t0003: V.A_close! },
        counter1,
      ),
    });
    expect(linked1.mode).toBe("local-onnx");
    expect(counter1.calls).toBe(3);
    expect(linked1.clusters).toHaveLength(2);
    expect(linked1.clusters[0]).toMatchObject({
      clusterId: "c_01",
      label: "Person 1",
      turnIds: ["t0001", "t0003"],
      match: { decision: "none", personFolder: null },
    });
    expect(linked1.clusters[1]).toMatchObject({
      clusterId: "c_02",
      label: "Person 2",
      turnIds: ["t0002"],
    });
    expect(existsSync(join(meeting1.meetingDir, "derived/speakers/embeddings.json"))).toBe(true);
    expect(existsSync(join(meeting1.meetingDir, "derived/speakers/clusters.json"))).toBe(true);
    expect(existsSync(join(meeting1.meetingDir, "derived/speakers/gallery_match.json"))).toBe(true);

    const alignmentAfter = JSON.parse(
      readFileSync(join(meeting1.meetingDir, "derived/alignment.json"), "utf8"),
    ) as { turns: Array<{ turnId: string; clusterId?: string }> };
    expect(alignmentAfter.turns.map((turn) => [turn.turnId, turn.clusterId])).toEqual([
      ["t0001", "c_01"],
      ["t0002", "c_02"],
      ["t0003", "c_01"],
    ]);
    const embeddingsFile = JSON.parse(
      readFileSync(join(meeting1.meetingDir, "derived/speakers/embeddings.json"), "utf8"),
    ) as { embeddings: Array<{ vector: number[] }>; mode: string; model: string; dim: number };
    expect(embeddingsFile.mode).toBe("local-onnx");
    expect(embeddingsFile.model).toBe("ecapa-tdnn:1");
    expect(embeddingsFile.dim).toBe(DIM);
    expect(embeddingsFile.embeddings).toHaveLength(3);

    const clustersText = readFileSync(
      join(meeting1.meetingDir, "derived/speakers/clusters.json"),
      "utf8",
    );
    const galleryText = readFileSync(
      join(meeting1.meetingDir, "derived/speakers/gallery_match.json"),
      "utf8",
    );
    expect(clustersText).not.toContain("centroid");
    expect(clustersText).not.toContain("vector");
    expect(galleryText).not.toContain("vector");

    const opened = await openMinutesHarness(config, { readOnly: true });
    try {
      const doc = await opened.harness.snapshot(
        MeetingDocToken,
        meeting1.ingested.conversationId,
        BACKGROUND_CONTEXT,
      );
      expect(doc?.status).toBe("merging");
      expect(doc?.link?.embeddingModel).toBe("ecapa-tdnn:1");
      expect(doc?.link?.embeddingDim).toBe(DIM);
      expect(doc?.link?.clusters).toHaveLength(2);
      expect(doc?.link?.embeddingsPath).toBe("derived/speakers/embeddings.json");
      expect(doc?.link?.clustersPath).toBe("derived/speakers/clusters.json");
      expect(doc?.link?.galleryMatchPath).toBe("derived/speakers/gallery_match.json");
    } finally {
      await opened.close();
    }

    // Rerun without --force reuses cached embeddings and leaves files untouched.
    const mtimes = [
      "derived/speakers/embeddings.json",
      "derived/speakers/clusters.json",
      "derived/speakers/gallery_match.json",
      "derived/alignment.json",
    ].map((path) => statSync(join(meeting1.meetingDir, path)).mtimeMs);
    const counterRerun = { calls: 0 };
    const rerun = await linkMeeting(config, meeting1.ingested.meetingId, {
      embeddingProvider: makeProvider({}, counterRerun),
    });
    expect(rerun.updated).toBe(false);
    expect(counterRerun.calls).toBe(0);
    expect(
      [
        "derived/speakers/embeddings.json",
        "derived/speakers/clusters.json",
        "derived/speakers/gallery_match.json",
        "derived/alignment.json",
      ].map((path) => statSync(join(meeting1.meetingDir, path)).mtimeMs),
    ).toEqual(mtimes);

    // Manual enroll from cluster c_01.
    const enrolled = enrollCluster(config, {
      meetingId: meeting1.ingested.meetingId,
      clusterId: "c_01",
      person: "Marcelo Teste",
      now: new Date("2026-12-30T12:00:00Z"),
    });
    expect(enrolled).toMatchObject({
      personFolder: "Marcelo_Teste",
      displayName: "Marcelo Teste",
      createdPerson: true,
      samplesAdded: 1,
      totalSamples: 1,
      model: "ecapa-tdnn:1",
      dim: DIM,
    });
    const voiceprints = voiceprintsPath(join(cwd, "persons", "Marcelo_Teste"));
    expect(existsSync(voiceprints)).toBe(true);
    expect(statSync(voiceprints).mode & 0o777).toBe(0o600);
    const vpBefore = readFileSync(voiceprints, "utf8");
    const enrolledAgain = enrollCluster(config, {
      meetingId: meeting1.ingested.meetingId,
      clusterId: "c_01",
      person: "Marcelo_Teste",
    });
    expect(enrolledAgain.samplesAdded).toBe(0);
    expect(enrolledAgain.totalSamples).toBe(1);
    expect(readFileSync(voiceprints, "utf8")).toBe(vpBefore);

    // Persons CLI does not leak vectors.
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      cwd,
      env: testEnv,
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    };
    expect(await runCli(["persons", "list", "--json"], io)).toBe(0);
    const listJson = stdout.pop()!;
    expect(listJson).toContain("Marcelo_Teste");
    expect(listJson).not.toContain("vector");
    expect(await runCli(["persons", "show", "Marcelo_Teste", "--json"], io)).toBe(0);
    const showJson = stdout.pop()!;
    expect(showJson).toContain("sampleCount");
    expect(showJson).not.toContain('"vector"');
    expect(showJson).not.toContain('"centroid"');
    expect(await runCli(["persons", "show", "Marcelo_Teste"], io)).toBe(0);
    const showHuman = stdout.join("\n");
    stdout.length = 0;
    expect(showHuman).toContain("voiceprints.samples: 1");
    expect(showHuman).not.toContain("vector");

    // Second meeting recognizes Marcelo by voiceprint without presentation.
    const meeting2 = await createMeeting(cwd, config, {
      frequency: 550,
      date: "2026-12-31",
      turns: [
        { startS: 0, endS: 2, label: "chunk0:S0" },
        { startS: 2, endS: 4, label: "chunk0:S1" },
      ],
    });
    const linked2 = await linkMeeting(config, meeting2.ingested.meetingId, {
      embeddingProvider: makeProvider({ t0001: V.A!, t0002: V.B! }),
    });
    expect(linked2.clusters).toHaveLength(2);
    expect(linked2.clusters[0]!.match).toMatchObject({
      decision: "auto",
      personFolder: "Marcelo_Teste",
    });
    expect(linked2.clusters[0]!.match!.score).toBeGreaterThanOrEqual(0.75);
    expect(linked2.clusters[0]!.match!.margin).toBeGreaterThanOrEqual(0.08);
    expect(linked2.clusters[1]!.match).toMatchObject({
      decision: "none",
      personFolder: null,
    });
    const gallery2 = JSON.parse(
      readFileSync(join(meeting2.meetingDir, "derived/speakers/gallery_match.json"), "utf8"),
    ) as { clusters: Array<{ clusterId: string; decision: string; personFolder: string | null }> };
    expect(gallery2.clusters.find((cluster) => cluster.clusterId === "c_01")).toMatchObject({
      decision: "auto",
      personFolder: "Marcelo_Teste",
    });

    // Show clusters via CLI without leaking vectors.
    expect(await runCli(["show", meeting2.ingested.meetingId, "--format", "clusters", "--json"], io)).toBe(0);
    const clustersJson = stdout.pop()!;
    expect(clustersJson).toContain("Marcelo_Teste");
    expect(clustersJson).not.toContain("vector");
    expect(clustersJson).not.toContain("centroid");

    // Forget removes voiceprints and next link does not recognize.
    const forgot = forgetPerson(config, "Marcelo_Teste");
    expect(forgot.removedVoiceprints).toBe(true);
    expect(existsSync(voiceprints)).toBe(false);
    const linkedAfterForget = await linkMeeting(config, meeting2.ingested.meetingId, {
      force: true,
      embeddingProvider: makeProvider({ t0001: V.A!, t0002: V.B! }),
    });
    expect(linkedAfterForget.clusters[0]!.match).toMatchObject({
      decision: "none",
      personFolder: null,
    });
  });

  it("works without ONNX when voiceprint mode is off and when the model is missing", async () => {
    const cwd = makeTempProject("minutes-link-fallback-");
    const configOff = configFor(cwd, { MINUTES_VOICEPRINT_MODE: "off" });
    const meeting = await createMeeting(cwd, configOff, {
      frequency: 660,
      date: "2026-12-30",
      turns: [
        { startS: 0, endS: 2, label: "chunk0:S0" },
        { startS: 2, endS: 4, label: "chunk0:S1" },
        { startS: 4, endS: 6, label: "chunk0:S0" },
      ],
    });
    const linked = await linkMeeting(configOff, meeting.ingested.meetingId);
    expect(linked.mode).toBe("off");
    expect(linked.clusters).toHaveLength(2);
    expect(linked.clusters[0]!.turnIds).toEqual(["t0001", "t0003"]);
    expect(linked.warnings.some((warning) => /MINUTES_VOICEPRINT_MODE=off/.test(warning))).toBe(
      true,
    );
    const embeddings = JSON.parse(
      readFileSync(join(meeting.meetingDir, "derived/speakers/embeddings.json"), "utf8"),
    ) as { mode: string; embeddings: unknown[] };
    expect(embeddings.mode).toBe("off");
    expect(embeddings.embeddings).toEqual([]);
    const gallery = JSON.parse(
      readFileSync(join(meeting.meetingDir, "derived/speakers/gallery_match.json"), "utf8"),
    ) as { mode: string; clusters: unknown[]; warnings: string[] };
    expect(gallery.mode).toBe("off");
    expect(gallery.clusters).toEqual([]);
    expect(gallery.warnings.some((warning) => /MINUTES_VOICEPRINT_MODE=off/.test(warning))).toBe(
      true,
    );

    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      cwd,
      env: { ...testEnv, MINUTES_VOICEPRINT_MODE: "off" },
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    };
    expect(await runCli(["link", meeting.ingested.meetingId, "--force"], io)).toBe(0);
    expect(stdout.join("\n")).toContain("(off)");

    // Mode on but model file missing falls back gracefully with a warning.
    const configOn = configFor(cwd);
    const fallback = await linkMeeting(configOn, meeting.ingested.meetingId, { force: true });
    expect(fallback.mode).toBe("fallback");
    expect(fallback.clusters).toHaveLength(2);
    expect(
      fallback.warnings.some((warning) => /Embedding model not found/.test(warning)),
    ).toBe(true);
  });
});
