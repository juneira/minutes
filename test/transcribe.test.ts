import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { openMinutesHarness } from "../src/durable/storage.js";
import { ingestAudio, getMeeting } from "../src/ingest.js";
import { prepareMeeting, type PrepareManifest } from "../src/prepare.js";
import {
  consolidateModelArtifact,
  transcribeChunkWithCache,
  type TranscribeCoreArgs,
  type TranscriptionArtifact,
} from "../src/transcribe-core.js";
import { transcribeMeeting } from "../src/transcribe.js";
import { probeAudio } from "../src/audio/ffmpeg.js";
import { defaultSttFixturesDir } from "../src/stt/fake.js";
import { type FetchLike } from "../src/stt/openrouter-stt.js";
import { makeTempProject, generateTone } from "./helpers.js";

function configFor(cwd: string) {
  return loadConfig({ env: { OPENROUTER_API_KEY: "sk-or-test" }, cwd });
}

function copyFixturesExcept(targetDir: string, excludeModelFile: string[]): void {
  mkdirSync(targetDir, { recursive: true });
  const sourceDir = defaultSttFixturesDir();
  for (const name of readdirSync(sourceDir)) {
    if (excludeModelFile.includes(name)) continue;
    copyFileSync(join(sourceDir, name), join(targetDir, name));
  }
}

describe("transcribe --fake", () => {
  it("creates the 3 artifacts and updates MeetingDoc/cost", async () => {
    const cwd = makeTempProject("minutes-transcribe-");
    const audio = join(cwd, "curto.wav");
    generateTone(audio, 4);
    const config = configFor(cwd);
    const ingested = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });

    const result = await transcribeMeeting(config, ingested.meetingId, { fake: true });
    expect(result.status).toBe("aligning");
    expect(result.degraded).toBe(false);
    expect(result.warnings).toEqual([]);
    expect(Object.keys(result.models)).toHaveLength(3);
    expect(result.artifacts).toEqual([
      "transcriptions/microsoft__mai-transcribe-2.json",
      "transcriptions/openai__whisper-large-v3-turbo.json",
      "transcriptions/elevenlabs__scribe-v2.json",
    ]);
    expect(result.costUsd).toBeGreaterThan(0);

    const meetingDir = join(cwd, "meetings", ingested.meetingId);
    expect(readdirSync(join(meetingDir, "transcriptions")).sort()).toEqual([
      "elevenlabs__scribe-v2.json",
      "microsoft__mai-transcribe-2.json",
      "openai__whisper-large-v3-turbo.json",
    ]);

    const mai = JSON.parse(
      readFileSync(join(meetingDir, "transcriptions", "microsoft__mai-transcribe-2.json"), "utf8"),
    ) as TranscriptionArtifact;
    expect(mai.model).toBe("microsoft/mai-transcribe-2");
    expect(mai.audioSha256).toBe(ingested.doc.audio.sha256);
    expect(mai.language).toBe("pt");
    expect(mai.params).toMatchObject({ language: "pt", diarize: true, keyterms: [] });
    expect(mai.durationS).toBeGreaterThan(3.5);
    expect(mai.chunks).toHaveLength(1);
    const chunk = mai.chunks[0]!;
    expect(chunk.index).toBe(0);
    expect(chunk.startS).toBe(0);
    expect(chunk.overlapS).toBe(6);
    expect(chunk.text).toContain("Bom dia a todos.");
    expect(chunk.segments).toHaveLength(2);
    expect(chunk.segments[0]).toMatchObject({ speaker: 0 });
    expect(chunk.segments[1]).toMatchObject({ speaker: 1 });
    expect(chunk.words.length).toBeGreaterThan(0);
    expect(chunk.speakerLabels).toEqual([0, 1]);
    expect(chunk.usage.seconds).toBeGreaterThan(3.5);
    expect(chunk.usage.costUsd).toBeGreaterThan(0);
    expect(chunk.generationId).toMatch(/^fake-/);
    expect(mai.usage.costUsd).toBeCloseTo(chunk.usage.costUsd, 8);

    const whisper = JSON.parse(
      readFileSync(join(meetingDir, "transcriptions", "openai__whisper-large-v3-turbo.json"), "utf8"),
    ) as TranscriptionArtifact;
    expect(whisper.chunks[0]!.speakerLabels).toEqual([]);
    expect(whisper.params).not.toHaveProperty("keyterms");

    const doc = (await getMeeting(config, ingested.meetingId))?.doc;
    expect(doc?.status).toBe("aligning");
    expect(doc?.error).toBeUndefined();
    expect(doc?.costUsd).toBeCloseTo(result.costUsd, 8);
    for (const modelId of config.sttModels) {
      expect(doc?.models[modelId]).toMatchObject({
        modelId,
        status: "done",
        artifact: expect.stringMatching(/^transcriptions\//),
      });
      expect(doc?.models[modelId]?.usage?.costUsd ?? 0).toBeGreaterThan(0);
    }
    expect(existsSync(join(meetingDir, "derived", "transcribe-cache"))).toBe(true);
  });

  it("reuses completed durable tasks and artifacts on rerun", async () => {
    const cwd = makeTempProject("minutes-transcribe-");
    const audio = join(cwd, "curto.wav");
    generateTone(audio, 4);
    const config = configFor(cwd);
    const ingested = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });

    const first = await transcribeMeeting(config, ingested.meetingId, { fake: true });
    const meetingDir = join(cwd, "meetings", ingested.meetingId);
    const artifactPaths = first.artifacts.map((path) => join(meetingDir, path));
    const beforeMtimes = artifactPaths.map((path) => statSync(path).mtimeMs);
    const beforeContents = artifactPaths.map((path) => readFileSync(path, "utf8"));

    const countTasks = async () => {
      const opened = await openMinutesHarness(config, { readOnly: true });
      try {
        const page = await opened.harness.commit(
          async (tx) => tx.scanTasks({ kind: "minutes.transcribe-model" }, 100, undefined),
          BACKGROUND_CONTEXT,
        );
        return page.items.length;
      } finally {
        await opened.close();
      }
    };
    expect(await countTasks()).toBe(3);

    const second = await transcribeMeeting(config, ingested.meetingId, { fake: true });
    expect(second.status).toBe("aligning");
    expect(second.costUsd).toBeCloseTo(first.costUsd, 8);
    expect(artifactPaths.map((path) => statSync(path).mtimeMs)).toEqual(beforeMtimes);
    expect(artifactPaths.map((path) => readFileSync(path, "utf8"))).toEqual(beforeContents);
    expect(await countTasks()).toBe(3);
  });

  it("degrades with 2 successful models and fails with only 1", async () => {
    const cwd = makeTempProject("minutes-transcribe-degraded-");
    const audio = join(cwd, "curto.wav");
    generateTone(audio, 4);
    const config = configFor(cwd);
    const ingested = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });

    const fixturesOneMissing = join(cwd, "fixtures-one-missing");
    copyFixturesExcept(fixturesOneMissing, ["microsoft__mai-transcribe-2.json"]);
    const degraded = await transcribeMeeting(config, ingested.meetingId, {
      fake: true,
      fixturesDir: fixturesOneMissing,
    });
    expect(degraded.status).toBe("aligning");
    expect(degraded.degraded).toBe(true);
    expect(degraded.models["microsoft/mai-transcribe-2"]?.status).toBe("failed");
    expect(degraded.models["openai/whisper-large-v3-turbo"]?.status).toBe("done");
    expect(degraded.models["elevenlabs/scribe-v2"]?.status).toBe("done");
    expect(degraded.warnings[0]).toContain("microsoft/mai-transcribe-2");

    const doc = (await getMeeting(config, ingested.meetingId))?.doc;
    expect(doc?.status).toBe("aligning");
    expect(doc?.warnings).toHaveLength(1);
    expect(existsSync(join(cwd, "meetings", ingested.meetingId, "transcriptions", "openai__whisper-large-v3-turbo.json"))).toBe(true);
    expect(existsSync(join(cwd, "meetings", ingested.meetingId, "transcriptions", "microsoft__mai-transcribe-2.json"))).toBe(false);

    const cwd2 = makeTempProject("minutes-transcribe-failed-");
    const audio2 = join(cwd2, "curto.wav");
    generateTone(audio2, 4);
    const config2 = configFor(cwd2);
    const ingested2 = await ingestAudio(config2, { audioPath: audio2, date: "2026-12-30" });
    const fixturesTwoMissing = join(cwd2, "fixtures-two-missing");
    copyFixturesExcept(fixturesTwoMissing, [
      "microsoft__mai-transcribe-2.json",
      "elevenlabs__scribe-v2.json",
    ]);
    const failed = await transcribeMeeting(config2, ingested2.meetingId, {
      fake: true,
      fixturesDir: fixturesTwoMissing,
    });
    expect(failed.status).toBe("failed");
    expect(failed.warnings).toHaveLength(2);
    const failedDoc = (await getMeeting(config2, ingested2.meetingId))?.doc;
    expect(failedDoc?.status).toBe("failed");
    expect(failedDoc?.error?.phase).toBe("transcribe");
    expect(failedDoc?.models["openai/whisper-large-v3-turbo"]?.status).toBe("done");
  });

  it("supports the CLI with --fake and exits non-zero on failure", async () => {
    const cwd = makeTempProject("minutes-transcribe-cli-");
    const audio = join(cwd, "curto.wav");
    generateTone(audio, 4);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      cwd,
      env: { OPENROUTER_API_KEY: "sk-or-test" },
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    };

    expect(await runCli(["ingest", audio, "--date", "2026-12-30"], io)).toBe(0);
    const meetingId = stdout.pop()!.trim();
    expect(await runCli(["transcribe", meetingId, "--fake"], io)).toBe(0);
    const output = stdout.join("\n");
    expect(output).toContain("aligning");
    expect(output).toContain("microsoft/mai-transcribe-2: done");
    expect(output).toContain("Custo total:");

    const cwdBad = makeTempProject("minutes-transcribe-cli-fail-");
    const audioBad = join(cwdBad, "curto.wav");
    generateTone(audioBad, 4);
    const emptyFixtures = join(cwdBad, "empty-fixtures");
    mkdirSync(emptyFixtures, { recursive: true });
    const stdoutBad: string[] = [];
    const stderrBad: string[] = [];
    const ioBad = {
      cwd: cwdBad,
      env: {
        OPENROUTER_API_KEY: "sk-or-test",
        MINUTES_STT_FIXTURES_DIR: emptyFixtures,
      },
      stdout: (line: string) => stdoutBad.push(line),
      stderr: (line: string) => stderrBad.push(line),
    };
    expect(await runCli(["ingest", audioBad, "--date", "2026-12-30"], ioBad)).toBe(0);
    const meetingIdBad = stdoutBad.pop()!.trim();
    expect(await runCli(["transcribe", meetingIdBad, "--fake"], ioBad)).toBe(1);
    expect(stdoutBad.join("\n")).toContain("failed");
    expect(stderrBad.join("\n")).toContain("[aviso]");
  });
});

describe("transcribe cache and split", () => {
  it("splits a chunk on timeout/413, caches every result and reuses cache", async () => {
    const meetingDir = makeTempProject("minutes-transcribe-split-");
    mkdirSync(join(meetingDir, "derived", "chunks"), { recursive: true });
    const normalizedPath = join(meetingDir, "derived", "audio.mp3");
    generateTone(normalizedPath, 4);
    const normalizedProbe = probeAudio(normalizedPath);
    const chunkPath = join(meetingDir, "derived", "chunks", "chunk_000.mp3");
    copyFileSync(normalizedPath, chunkPath);

    const manifest: PrepareManifest = {
      version: 1,
      meetingId: "2026_12_30_test0001",
      audioSha256: "a".repeat(64),
      createdAt: "2026-12-30T12:00:00.000Z",
      source: {
        path: "meetings/2026_12_30_test0001/audio.mp3",
        format: "mp3",
        sizeBytes: normalizedProbe.sizeBytes,
        probe: { ...normalizedProbe, path: "meetings/2026_12_30_test0001/audio.mp3" },
      },
      normalized: {
        path: "derived/audio.mp3",
        sha256: "b".repeat(64),
        sizeBytes: normalizedProbe.sizeBytes,
        probe: { ...normalizedProbe, path: "derived/audio.mp3" },
        format: "mp3",
        codec: "mp3",
        sampleRate: 16000,
        channels: 1,
        bitrateBps: 64000,
      },
      params: {
        chunkMaxS: 90,
        chunkMinS: 60,
        chunkOverlapS: 6,
        normalize: { sampleRate: 16000, channels: 1, format: "mp3", bitrate: "64k" },
        maxBase64PayloadBytes: 5 * 1024 * 1024,
        silence: { noiseDb: -35, minDurationS: 0.5 },
      },
      chunks: [
        {
          index: 0,
          startS: 0,
          endS: normalizedProbe.durationS,
          durationS: normalizedProbe.durationS,
          overlapS: 6,
          path: "derived/chunks/chunk_000.mp3",
          sha256: "c".repeat(64),
          sizeBytes: normalizedProbe.sizeBytes,
          estimatedBase64Bytes: Math.ceil(normalizedProbe.sizeBytes / 3) * 4,
          cutoff: "end",
          probedDurationS: normalizedProbe.durationS,
        },
      ],
    };

    let call = 0;
    const requests: Array<{ auth?: string; body: Record<string, unknown> }> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      call += 1;
      const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      requests.push({ auth: init?.headers?.Authorization, body });
      if (call === 1) {
        return {
          ok: false,
          status: 413,
          headers: { get: () => null },
          text: async () => "payload too large",
        };
      }
      const payload = {
        text: `parte ${call}`,
        language: "pt",
        segments: [
          { start: 0, end: 0.5, text: `parte ${call}`, speaker: 0 },
        ],
        words: [{ word: "parte", start: 0, end: 0.2, speaker: 0 }],
        usage: { seconds: 2.017, cost: 0.01 },
      };
      return {
        ok: true,
        status: 200,
        headers: {
          get(name: string) {
            return name.toLowerCase() === "x-generation-id" ? `gen-${call}` : null;
          },
        },
        text: async () => JSON.stringify(payload),
      };
    };

    const args: TranscribeCoreArgs = {
      modelId: "microsoft/mai-transcribe-2",
      meetingDir,
      audioSha256: manifest.audioSha256,
      manifest,
      language: "pt",
      fake: false,
      apiKey: "sk-test",
      maxRetries: 1,
      fetchImpl,
      minSplitDurationS: 1,
      maxSplitDepth: 4,
    };

    const first = await transcribeChunkWithCache(args, manifest.chunks[0]!);
    expect(first.cacheHit).toBe(false);
    expect(call).toBe(3);
    expect(first.result.text).toBe("parte 2 parte 3");
    const mid = Math.round((manifest.chunks[0]!.endS / 2) * 1000) / 1000;
    expect(first.result.segments.map((s) => s.startS)).toEqual([0, mid]);
    expect(first.result.generationId).toBe("gen-2,gen-3");
    expect(first.result.speakerLabels).toEqual([0]);
    expect(requests[0]!.auth).toBe("Bearer sk-test");
    expect((requests[0]!.body.input_audio as { format: string }).format).toBe("mp3");
    expect((requests[0]!.body.provider as { only: string[] }).only).toEqual(["azure"]);

    const cacheDir = join(
      meetingDir,
      "derived",
      "transcribe-cache",
      "microsoft__mai-transcribe-2",
    );
    expect(readdirSync(cacheDir).filter((name) => name.endsWith(".json"))).toHaveLength(3);

    const second = await transcribeChunkWithCache(args, manifest.chunks[0]!);
    expect(second.cacheHit).toBe(true);
    expect(call).toBe(3);
    expect(second.result).toEqual(first.result);

    const consolidated = await consolidateModelArtifact(args);
    expect(consolidated.artifact.chunks).toHaveLength(1);
    expect(consolidated.artifact.chunks[0]!.text).toBe("parte 2 parte 3");
    expect(consolidated.artifact.usage.costUsd).toBeGreaterThan(0);
    expect(existsSync(join(meetingDir, "transcriptions", "microsoft__mai-transcribe-2.json"))).toBe(
      true,
    );
  });
});
