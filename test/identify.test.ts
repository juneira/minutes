import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { loadConfig, type MinutesConfig } from "../src/config.js";
import { MeetingDocToken } from "../src/durable/meeting-doc.js";
import { openMinutesHarness } from "../src/durable/storage.js";
import { identifyMeeting, setSpeakerInMeeting } from "../src/identify.js";
import { ingestAudio } from "../src/ingest.js";
import { atomicWriteJson } from "../src/paths.js";
import { ensurePerson } from "../src/persons/persons.js";
import {
  readVoiceprintsFile,
  voiceprintsPath,
  writeVoiceprintsFile,
} from "../src/persons/voiceprints.js";
import { prepareMeeting } from "../src/prepare.js";
import { createIdentifyExtension, type IdentifyAgentState } from "../src/agents/identify.js";
import {
  cutClipForMeeting,
  deterministicClipId,
  transcribeClipForMeeting,
} from "../src/speakers/clips.js";
import { formatTimestampSeconds } from "../src/speakers/speaker-map.js";
import { generateToneWav, makeTempProject } from "./helpers.js";

const fixture = JSON.parse(
  readFileSync(join(process.cwd(), "test", "fixtures", "voice", "synthetic-embeddings.json"), "utf8"),
) as { model: string; dim: number; vectors: Record<string, number[]> };
const V = fixture.vectors;
const MODEL = fixture.model;
const DIM = fixture.dim;

const testEnv = {
  OPENROUTER_API_KEY: "sk-or-test",
  MINUTES_EMBEDDING_DIM: String(DIM),
};

function configFor(cwd: string, extra: Record<string, string> = {}): MinutesConfig {
  return loadConfig({ env: { ...testEnv, ...extra }, cwd });
}

function writePersonWithVoiceprint(
  cwd: string,
  config: MinutesConfig,
  name: string,
  vector: number[],
  meetingId = "seed",
) {
  const person = ensurePerson(config, name);
  writeVoiceprintsFile(join(cwd, "persons", person.folder), {
    model: MODEL,
    dim: DIM,
    updatedAt: "2026-12-30T12:00:00Z",
    samples: [
      {
        id: "vp_seed",
        vector,
        meetingId,
        turnId: "t1",
        startS: 0,
        endS: 2,
        durationS: 2,
        quality: 0.9,
        source: "manual",
      },
    ],
  });
  return person;
}

interface TestClusterSpec {
  clusterId: string;
  label: string;
  match?: {
    personFolder: string | null;
    score: number;
    margin: number;
    decision: "auto" | "gray" | "none";
  };
  turns: Array<{ turnId: string; startS: number; endS: number; vector?: number[] }>;
  lines: Array<{ startS: number; text: string }>;
}

async function createControlledMeeting(
  cwd: string,
  config: MinutesConfig,
  clusters: TestClusterSpec[],
  audioName = "meeting",
) {
  const audioPath = join(cwd, `${audioName}.wav`);
  generateToneWav(audioPath, 6, 440);
  const ingested = await ingestAudio(config, { audioPath, date: "2026-12-31" });
  await prepareMeeting(config, ingested.meetingId);
  const meetingDir = join(cwd, "meetings", ingested.meetingId);
  const audioSha = ingested.doc.audio.sha256;
  const alignmentTurns: Array<Record<string, unknown>> = [];
  const embeddings: Array<Record<string, unknown>> = [];
  const clusterRecords: Array<Record<string, unknown>> = [];
  const galleryClusters: Array<Record<string, unknown>> = [];
  const transcriptLines: string[] = [];

  for (const cluster of clusters) {
    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = Number.NEGATIVE_INFINITY;
    let durationS = 0;
    for (const turn of cluster.turns) {
      minStart = Math.min(minStart, turn.startS);
      maxEnd = Math.max(maxEnd, turn.endS);
      durationS += turn.endS - turn.startS;
      alignmentTurns.push({
        turnId: turn.turnId,
        startS: turn.startS,
        endS: turn.endS,
        localLabels: { mai: "chunk0:S0" },
        speakerAgreement: true,
        clusterId: cluster.clusterId,
        candidates: {},
      });
      if (turn.vector) {
        embeddings.push({
          turnId: turn.turnId,
          startS: turn.startS,
          endS: turn.endS,
          vector: turn.vector,
          quality: 0.9,
          model: MODEL,
          dim: DIM,
        });
      }
    }
    for (const line of cluster.lines) {
      transcriptLines.push(
        `[${formatTimestampSeconds(line.startS)}] [${cluster.label}]: ${line.text}`,
      );
    }
    clusterRecords.push({
      clusterId: cluster.clusterId,
      label: cluster.label,
      startS: minStart,
      endS: maxEnd,
      durationS,
      turnCount: cluster.turns.length,
      turnIds: cluster.turns.map((turn) => turn.turnId),
      embeddingCount: cluster.turns.filter((turn) => turn.vector).length,
      confidence: "high",
      ...(cluster.match ? { match: cluster.match } : {}),
    });
    const match = cluster.match ?? {
      personFolder: null,
      score: 0,
      margin: 0,
      decision: "none" as const,
    };
    galleryClusters.push({
      clusterId: cluster.clusterId,
      label: cluster.label,
      personFolder: match.personFolder,
      score: match.score,
      margin: match.margin,
      decision: match.decision,
      candidates: [],
    });
  }
  atomicWriteJson(join(meetingDir, "derived", "alignment.json"), {
    version: 1,
    meetingId: ingested.meetingId,
    audioSha256: audioSha,
    durationS: ingested.doc.audio.durationS,
    inputHash: `align-${ingested.meetingId}`,
    models: [],
    primaryDiarizer: "microsoft/mai-transcribe-2",
    secondaryDiarizer: null,
    fallback: false,
    turnCount: alignmentTurns.length,
    speakerCount: clusters.length,
    confidence: "high",
    warnings: [],
    turns: alignmentTurns,
  });
  mkdirSync(join(meetingDir, "derived", "speakers"), { recursive: true });
  atomicWriteJson(join(meetingDir, "derived", "speakers", "embeddings.json"), {
    version: 1,
    meetingId: ingested.meetingId,
    audioSha256: audioSha,
    alignmentInputHash: `align-${ingested.meetingId}`,
    model: MODEL,
    dim: DIM,
    mode: "local-onnx",
    warnings: [],
    embeddings,
  });
  atomicWriteJson(join(meetingDir, "derived", "speakers", "clusters.json"), {
    version: 1,
    meetingId: ingested.meetingId,
    audioSha256: audioSha,
    model: MODEL,
    dim: DIM,
    mode: "local-onnx",
    threshold: 0.45,
    clusters: clusterRecords,
    warnings: [],
  });
  atomicWriteJson(join(meetingDir, "derived", "speakers", "gallery_match.json"), {
    version: 1,
    meetingId: ingested.meetingId,
    audioSha256: audioSha,
    model: MODEL,
    dim: DIM,
    mode: "local-onnx",
    thresholds: { high: 0.75, gray: 0.6, margin: 0.08 },
    clusters: galleryClusters,
    warnings: [],
  });
  atomicWriteJson(join(meetingDir, "merge_report.json"), {
    version: 1,
    meetingId: ingested.meetingId,
    mode: "fake",
    summary: { turns: alignmentTurns.length, consensus: 0, majority: 0, judged: 0, notUnderstood: 0 },
    turns: [],
    warnings: [],
  });
  mkdirSync(meetingDir, { recursive: true });
  writeFileSync(
    join(meetingDir, "transcript.merged.md"),
    `${transcriptLines.join("\n")}\n`,
  );
  return { ingested, meetingDir };
}

describe("identify --fake", () => {
  it("keeps auto voiceprint matches and creates/enrolls a new person from strong verbal evidence", async () => {
    const cwd = makeTempProject("minutes-identify-");
    const config = configFor(cwd);
    writePersonWithVoiceprint(cwd, config, "Marcelo", V.A!);
    const { ingested, meetingDir } = await createControlledMeeting(cwd, config, [
      {
        clusterId: "c_01",
        label: "Person 1",
        match: { personFolder: "Marcelo", score: 0.99, margin: 0.9, decision: "auto" },
        turns: [{ turnId: "t0001", startS: 0, endS: 2, vector: V.A_close! }],
        lines: [{ startS: 0, text: "Oi, tudo bem?" }],
      },
      {
        clusterId: "c_02",
        label: "Person 2",
        match: { personFolder: null, score: 0.1, margin: 0.2, decision: "none" },
        turns: [{ turnId: "t0002", startS: 2, endS: 4, vector: V.B! }],
        lines: [{ startS: 2, text: "Bom dia, meu nome é João da Silva." }],
      },
    ]);

    const result = await identifyMeeting(config, ingested.meetingId, { fake: true });
    expect(result.mode).toBe("fake");
    expect(result.status).toBe("replacing");
    expect(result.updated).toBe(true);
    expect(result.speakerMap.speakers.map((s) => [s.label, s.personFolder, s.matchedBy])).toEqual([
      ["Person 1", "Marcelo", "voiceprint"],
      ["Person 2", "Joao_Da_Silva", "verbal_evidence"],
    ]);
    expect(result.speakerMap.createdPersons).toEqual(["Joao_Da_Silva"]);
    expect(result.speakerMap.unmatchedNames).toEqual([]);

    const auto = result.speakerMap.speakers[0]!;
    expect(auto.evidence[0]).toMatchObject({
      type: "voiceprint_gallery",
      score: 0.99,
      margin: 0.9,
      model: MODEL,
    });
    const created = result.speakerMap.speakers[1]!;
    expect(created.evidence[0]).toMatchObject({
      type: "self_introduction",
      startS: 2,
      endS: 4,
      quote: "Bom dia, meu nome é João da Silva.",
    });
    expect(String(created.evidence[0]!.clipId)).toMatch(/^clip_/);
    expect(created.voiceprintEnrolled).toMatchObject({ samplesAdded: 1, reason: "new_person" });

    const personJson = JSON.parse(
      readFileSync(join(cwd, "persons", "Joao_Da_Silva", "person.json"), "utf8"),
    ) as { displayName: string; createdBy: string; sourceMeetingId: string };
    expect(personJson).toMatchObject({
      displayName: "João da Silva",
      createdBy: "auto",
      sourceMeetingId: ingested.meetingId,
    });
    const vpPath = voiceprintsPath(join(cwd, "persons", "Joao_Da_Silva"));
    expect(existsSync(vpPath)).toBe(true);
    expect(statSync(vpPath).mode & 0o777).toBe(0o600);
    const vp = readVoiceprintsFile(vpPath)!;
    expect(vp.model).toBe(MODEL);
    expect(vp.dim).toBe(DIM);
    expect(vp.samples.length).toBeGreaterThanOrEqual(1);
    expect(vp.samples[0]!.source).toBe("cluster_enrollment");
    expect(vp.centroid?.length).toBe(DIM);

    const clipsDir = join(meetingDir, "derived", "speakers", "clips");
    expect(existsSync(clipsDir)).toBe(true);
    const clipsIndex = JSON.parse(readFileSync(join(clipsDir, "clips.json"), "utf8")) as {
      clips: Record<string, { clipId: string }>;
    };
    expect(Object.keys(clipsIndex.clips)).toHaveLength(1);
    expect(readdirSync(clipsDir).filter((name) => name.endsWith(".mp3"))).toHaveLength(1);

    const opened = await openMinutesHarness(config, { readOnly: true });
    try {
      const doc = await opened.harness.snapshot(
        MeetingDocToken,
        ingested.conversationId,
        BACKGROUND_CONTEXT,
      );
      expect(doc?.status).toBe("replacing");
      expect(doc?.speakerMap).toMatchObject({
        path: "speaker_map.json",
        identified: 2,
        unidentified: 0,
        unmatchedNames: [],
        createdPersons: ["Joao_Da_Silva"],
      });
      expect(doc?.speakerMap?.enrolled?.[0]).toMatchObject({
        personFolder: "Joao_Da_Silva",
        clusterId: "c_02",
        samplesAdded: 1,
      });
    } finally {
      await opened.close();
    }

    const vpBefore = readFileSync(vpPath, "utf8");
    const clipsBefore = readdirSync(clipsDir).length;
    const rerun = await identifyMeeting(config, ingested.meetingId, { fake: true });
    expect(rerun.updated).toBe(false);
    expect(rerun.speakerMap).toEqual(result.speakerMap);
    expect(readFileSync(vpPath, "utf8")).toBe(vpBefore);
    expect(readdirSync(clipsDir)).toHaveLength(clipsBefore);
  });

  it("does not create a person from weak single-name evidence", async () => {
    const cwd = makeTempProject("minutes-identify-weak-");
    const config = configFor(cwd);
    const { ingested } = await createControlledMeeting(cwd, config, [
      {
        clusterId: "c_01",
        label: "Person 1",
        match: { personFolder: null, score: 0, margin: 0, decision: "none" },
        turns: [{ turnId: "t0001", startS: 0, endS: 2, vector: V.B! }],
        lines: [{ startS: 0, text: "Oi, meu nome é Joao." }],
      },
    ]);
    const result = await identifyMeeting(config, ingested.meetingId, { fake: true });
    const entry = result.speakerMap.speakers[0]!;
    expect(entry.personFolder).toBeNull();
    expect(entry.matchedBy).toBe("none");
    expect(result.speakerMap.unmatchedNames).toContain("Joao");
    expect(result.speakerMap.createdPersons).toEqual([]);
    expect(existsSync(join(cwd, "persons", "Joao"))).toBe(false);
    expect(result.status).toBe("needs_review");
  });

  it("reuses an existing person matched by normalized name/alias without duplicating folders", async () => {
    const cwd = makeTempProject("minutes-identify-existing-");
    const config = configFor(cwd);
    ensurePerson(config, "João da Silva", { aliases: ["Joao"] });
    const { ingested } = await createControlledMeeting(cwd, config, [
      {
        clusterId: "c_01",
        label: "Person 1",
        match: { personFolder: null, score: 0, margin: 0, decision: "none" },
        turns: [{ turnId: "t0001", startS: 0, endS: 2, vector: V.A! }],
        lines: [{ startS: 0, text: "Meu nome é João da Silva." }],
      },
    ]);
    const result = await identifyMeeting(config, ingested.meetingId, { fake: true });
    const entry = result.speakerMap.speakers[0]!;
    expect(entry.personFolder).toBe("Joao_Da_Silva");
    expect(entry.matchedBy).toBe("verbal_evidence");
    expect(result.speakerMap.createdPersons).toEqual([]);
    expect(readdirSync(join(cwd, "persons"))).toEqual(["Joao_Da_Silva"]);
    const vp = readVoiceprintsFile(voiceprintsPath(join(cwd, "persons", "Joao_Da_Silva")))!;
    expect(vp.samples).toHaveLength(1);
  });

  it("detects a probable homonym when the cluster voice diverges from the existing person's gallery", async () => {
    const cwd = makeTempProject("minutes-identify-homonym-");
    const config = configFor(cwd);
    writePersonWithVoiceprint(cwd, config, "João da Silva", V.C!);
    const vpPath = voiceprintsPath(join(cwd, "persons", "Joao_Da_Silva"));
    const vpBefore = readFileSync(vpPath, "utf8");
    const { ingested } = await createControlledMeeting(cwd, config, [
      {
        clusterId: "c_01",
        label: "Person 1",
        match: { personFolder: null, score: 0, margin: 0, decision: "none" },
        turns: [{ turnId: "t0001", startS: 0, endS: 2, vector: V.A! }],
        lines: [{ startS: 0, text: "Meu nome é João da Silva." }],
      },
    ]);
    const result = await identifyMeeting(config, ingested.meetingId, { fake: true });
    const entry = result.speakerMap.speakers[0]!;
    expect(entry.personFolder).toBeNull();
    expect(result.speakerMap.unmatchedNames).toContain("João da Silva");
    expect(result.speakerMap.notes.some((note) => /homonym/.test(note))).toBe(true);
    expect(result.status).toBe("needs_review");
    expect(readFileSync(vpPath, "utf8")).toBe(vpBefore);
  });

  it("attaches a compatible sample to an existing person with voiceprints", async () => {
    const cwd = makeTempProject("minutes-identify-compatible-");
    const config = configFor(cwd);
    const person = writePersonWithVoiceprint(cwd, config, "Ana Julia", V.A!);
    const { ingested } = await createControlledMeeting(cwd, config, [
      {
        clusterId: "c_01",
        label: "Person 1",
        match: { personFolder: null, score: 0, margin: 0, decision: "none" },
        turns: [{ turnId: "t0001", startS: 0, endS: 2, vector: V.A_mid! }],
        lines: [{ startS: 0, text: "Oi, eu sou Ana Julia." }],
      },
    ]);
    const result = await identifyMeeting(config, ingested.meetingId, { fake: true });
    const entry = result.speakerMap.speakers[0]!;
    expect(entry.personFolder).toBe(person.folder);
    expect(entry.matchedBy).toBe("both");
    const vp = readVoiceprintsFile(voiceprintsPath(join(cwd, "persons", person.folder)))!;
    expect(vp.samples.length).toBeGreaterThanOrEqual(2);
  });
});

describe("identify tools and clips", () => {
  it("cuts deterministic cached clips and caches clip transcription", async () => {
    const cwd = makeTempProject("minutes-clips-");
    const audioPath = join(cwd, "audio.mp3");
    generateToneWav(audioPath, 4);
    const meetingDir = join(cwd, "meeting");
    mkdirSync(join(meetingDir, "derived"), { recursive: true });
    const normalizedPath = join(meetingDir, "derived", "audio.mp3");
    const { normalizeAudio, probeAudio } = await import("../src/audio/ffmpeg.js");
    normalizeAudio(audioPath, normalizedPath);
    const durationS = probeAudio(normalizedPath).durationS;
    const options = {
      meetingId: "m1",
      meetingDir,
      durationS,
      normalizedAudioPath: normalizedPath,
      startS: 1,
      endS: 2.5,
      padS: 0.5,
    };
    const first = cutClipForMeeting(options);
    expect(first.clipId).toBe(deterministicClipId("m1", 1, 2.5, 0.5));
    expect(existsSync(first.absolutePath)).toBe(true);
    const second = cutClipForMeeting(options);
    expect(second.clipId).toBe(first.clipId);
    expect(second.sha256).toBe(first.sha256);
    expect(() =>
      cutClipForMeeting({ ...options, startS: 0, endS: 61, padS: 0 }),
    ).toThrow(/range|duration/i);

    let fetchCalls = 0;
    const fetchImpl = async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        headers: {
          get(name: string) {
            return name.toLowerCase() === "x-generation-id" ? "gen-clip-1" : null;
          },
        },
        text: async () =>
          JSON.stringify({
            text: "Meu nome é João da Silva",
            language: "pt",
            segments: [{ start: 0, end: 1, text: "Meu nome é João da Silva" }],
            words: [{ word: "Meu", start: 0, end: 0.2 }],
            usage: { seconds: 1.5, cost: 0.0001 },
          }),
      };
    };
    const config = configFor(cwd);
    const result = await transcribeClipForMeeting({
      meetingId: "m1",
      meetingDir,
      clipId: first.clipId,
      config,
      keyterms: ["João da Silva", "Joao"],
      fetchImpl,
    });
    expect(fetchCalls).toBe(1);
    expect(result).toMatchObject({
      clipId: first.clipId,
      model: "elevenlabs/scribe-v2",
      text: "Meu nome é João da Silva",
      cached: false,
      generationId: "gen-clip-1",
    });
    expect(result.usage.costUsd).toBeCloseTo(0.0001, 8);
    expect(existsSync(result.cachePath)).toBe(true);

    const cached = await transcribeClipForMeeting({
      meetingId: "m1",
      meetingDir,
      clipId: first.clipId,
      config,
      keyterms: ["João da Silva", "Joao"],
      fetchImpl,
    });
    expect(cached.cached).toBe(true);
    expect(cached.text).toBe(result.text);
    expect(fetchCalls).toBe(1);
  });

  it("exposes identify tools with guardrails and no vectors in outputs", async () => {
    const cwd = makeTempProject("minutes-identify-tools-");
    const config = configFor(cwd);
    const state: IdentifyAgentState = {
      config,
      meetingId: "m1",
      meetingDir: cwd,
      speakerMapPath: join(cwd, "speaker_map.json"),
      durationS: 10,
      normalizedAudioPath: join(cwd, "derived", "audio.mp3"),
      mergedTranscript: "[00:00:01] [Person 1]: Meu nome é João da Silva.\n",
      clusters: [
        {
          clusterId: "c_01",
          label: "Person 1",
          startS: 0,
          endS: 2,
          durationS: 2,
          turnCount: 1,
          turnIds: ["t0001"],
          confidence: "high",
          match: { personFolder: null, score: 0, margin: 0, decision: "none" },
        },
      ],
      createdPersons: [],
      enrolled: [],
      notes: [],
    };
    const extension = createIdentifyExtension(state);
    expect(extension.tools?.map((tool) => tool.name)).toEqual([
      "get_speaker_clusters",
      "list_persons",
      "search_transcript",
      "cut_clip",
      "transcribe_clip",
      "create_person",
      "enroll_voiceprint",
      "save_speaker_map",
    ]);
    const api = {} as Parameters<NonNullable<typeof extension.tools>[number]["execute"]>[1];
    const ctx = {} as never;
    const getClustersTool = extension.tools!.find((t) => t.name === "get_speaker_clusters")!;
    const clustersOut = await getClustersTool.execute({}, api, ctx);
    expect(JSON.stringify(clustersOut)).toContain("c_01");
    expect(JSON.stringify(clustersOut)).not.toContain("vector");
    expect(JSON.stringify(clustersOut)).not.toContain("centroid");

    const searchTool = extension.tools!.find((t) => t.name === "search_transcript")!;
    const searchOut = await searchTool.execute(
      { query: "João", speaker: "Person 1" },
      api,
      ctx,
    );
    expect(JSON.stringify(searchOut)).toContain("João da Silva");

    const createTool = extension.tools!.find((t) => t.name === "create_person")!;
    await expect(
      createTool.execute(
        {
          displayName: "João da Silva",
          evidence: [{ type: "self_introduction" }],
        },
        api,
        ctx,
      ),
    ).rejects.toThrow(/Weak evidence/);
    await expect(
      createTool.execute(
        {
          displayName: "João",
          evidence: [{ type: "self_introduction", quote: "Meu nome é João" }],
        },
        api,
        ctx,
      ),
    ).rejects.toThrow(/Weak name/);

    const created = await createTool.execute(
      {
        displayName: "João da Silva",
        aliases: ["Joao"],
        evidence: [{ type: "self_introduction", quote: "Meu nome é João da Silva" }],
      },
      api,
      ctx,
    );
    expect(JSON.stringify(created)).toContain("Joao_Da_Silva");
    expect(existsSync(join(cwd, "persons", "Joao_Da_Silva", "person.json"))).toBe(true);
  });
});

describe("identify CLI and speakers", () => {
  it("runs identify --fake, speakers list/set and show speakers, respecting --no-enroll", async () => {
    const cwd = makeTempProject("minutes-identify-cli-");
    const config = configFor(cwd);
    const { ingested } = await createControlledMeeting(cwd, config, [
      {
        clusterId: "c_01",
        label: "Person 1",
        match: { personFolder: null, score: 0, margin: 0, decision: "none" },
        turns: [{ turnId: "t0001", startS: 0, endS: 2, vector: V.A! }],
        lines: [{ startS: 0, text: "Oi, meu nome é Joao." }],
      },
    ]);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      cwd,
      env: testEnv,
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    };
    expect(await runCli(["identify", ingested.meetingId, "--fake"], io)).toBe(0);
    expect(stdout.join("\n")).toContain("Identify");
    expect(stdout.join("\n")).toContain("unmatchedNames");

    stdout.length = 0;
    expect(await runCli(["speakers", "list", ingested.meetingId], io)).toBe(0);
    expect(stdout.join("\n")).toContain("Person 1 (c_01)");

    stdout.length = 0;
    expect(
      await runCli(["speakers", "set", ingested.meetingId, "Person 1", "Outra Pessoa"], io),
    ).toBe(0);
    expect(stdout.join("\n")).toContain("Outra_Pessoa");
    expect(existsSync(join(cwd, "persons", "Outra_Pessoa", "person.json"))).toBe(true);
    const vp = readVoiceprintsFile(
      voiceprintsPath(join(cwd, "persons", "Outra_Pessoa")),
    );
    expect(vp?.samples.length).toBeGreaterThanOrEqual(1);

    stdout.length = 0;
    expect(
      await runCli(["show", ingested.meetingId, "--format", "speakers", "--json"], io),
    ).toBe(0);
    const shown = JSON.parse(stdout.join("\n")) as {
      speakers: Array<{ label: string; personFolder: string | null }>;
    };
    expect(shown.speakers[0]!.personFolder).toBe("Outra_Pessoa");

    // --no-enroll creates person but does not add voiceprints.
    const noEnroll = await setSpeakerInMeeting(
      config,
      ingested.meetingId,
      "Person 1",
      "Sem_Voiceprint",
      { noEnroll: true },
    );
    expect(noEnroll.samplesAdded).toBe(0);
    expect(existsSync(join(cwd, "persons", "Sem_Voiceprint", "person.json"))).toBe(true);
    expect(existsSync(voiceprintsPath(join(cwd, "persons", "Sem_Voiceprint")))).toBe(false);
  });
});
