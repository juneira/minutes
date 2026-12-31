import {
  existsSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { ingestAudio, getMeeting } from "../src/ingest.js";
import { prepareMeeting, type PrepareManifest } from "../src/prepare.js";
import { probeAudio } from "../src/audio/ffmpeg.js";
import { sha256File } from "../src/paths.js";
import { makeTempProject, generateTone, generateToneWav, runFfmpegForTest } from "./helpers.js";

function configFor(cwd: string) {
  return loadConfig({ env: { OPENROUTER_API_KEY: "sk-or-test" }, cwd });
}

describe("prepare", () => {
  it("prepares a short audio into manifest + one normalized chunk and updates MeetingDoc", async () => {
    const cwd = makeTempProject("minutes-prepare-");
    const audio = join(cwd, "curto.mp3");
    generateTone(audio, 3);
    const config = configFor(cwd);
    const ingested = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });

    const result = await prepareMeeting(config, ingested.meetingId);
    expect(result.prepared).toBe(true);
    expect(result.manifest.chunks).toHaveLength(1);
    expect(result.manifest.meetingId).toBe(ingested.meetingId);
    expect(result.manifest.audioSha256).toBe(ingested.doc.audio.sha256);
    expect(result.manifest.params).toMatchObject({
      chunkMaxS: 90,
      chunkMinS: 60,
      chunkOverlapS: 6,
      normalize: { sampleRate: 16000, channels: 1, format: "mp3", bitrate: "64k" },
    });

    const meetingDir = join(cwd, "meetings", ingested.meetingId);
    const manifestPath = join(meetingDir, "derived", "manifest.json");
    const normalizedPath = join(meetingDir, "derived", "audio.mp3");
    const chunkPath = join(meetingDir, "derived", "chunks", "chunk_000.mp3");
    expect(existsSync(manifestPath)).toBe(true);
    expect(existsSync(normalizedPath)).toBe(true);
    expect(existsSync(chunkPath)).toBe(true);
    expect(existsSync(join(meetingDir, "transcriptions"))).toBe(false);

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PrepareManifest;
    expect(manifest).toEqual(result.manifest);
    expect(manifest.normalized.sampleRate).toBe(16000);
    expect(manifest.normalized.channels).toBe(1);
    expect(manifest.normalized.codec).toBe("mp3");
    expect(manifest.normalized.probe.durationS).toBeGreaterThan(2.5);
    expect(manifest.source.probe.durationS).toBeGreaterThan(2.5);
    expect(manifest.chunks[0]!.index).toBe(0);
    expect(manifest.chunks[0]!.startS).toBe(0);
    expect(manifest.chunks[0]!.endS).toBeCloseTo(manifest.normalized.probe.durationS, 1);
    expect(manifest.chunks[0]!.estimatedBase64Bytes).toBeLessThan(5 * 1024 * 1024);
    expect(probeAudio(chunkPath).durationS).toBeGreaterThan(2.5);

    const reloaded = await getMeeting(config, ingested.meetingId);
    expect(reloaded?.doc.status).toBe("transcribing");
    expect(reloaded?.doc.preparedAt).toBe(manifest.createdAt);
    expect(reloaded?.doc.audio.sampleRate).toBe(16000);
    expect(reloaded?.doc.audio.channels).toBe(1);
    expect(reloaded?.doc.chunkPlan.overlapS).toBe(6);
    expect(reloaded?.doc.chunkPlan.chunks).toHaveLength(1);
    expect(reloaded?.doc.chunkPlan.chunks[0]).toEqual({
      index: 0,
      startS: 0,
      endS: manifest.chunks[0]!.endS,
      path: "derived/chunks/chunk_000.mp3",
      sha256: manifest.chunks[0]!.sha256,
    });
  });

  it("is idempotent without --force and regenerates with --force", async () => {
    const cwd = makeTempProject("minutes-prepare-");
    const audio = join(cwd, "curto.mp3");
    generateTone(audio, 2);
    const config = configFor(cwd);
    const ingested = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });

    const first = await prepareMeeting(config, ingested.meetingId);
    const meetingDir = join(cwd, "meetings", ingested.meetingId);
    const manifestPath = join(meetingDir, "derived", "manifest.json");
    const normalizedPath = join(meetingDir, "derived", "audio.mp3");
    const chunkPath = join(meetingDir, "derived", "chunks", "chunk_000.mp3");
    const mtimes = [manifestPath, normalizedPath, chunkPath].map((path) => statSync(path).mtimeMs);
    const manifestText = readFileSync(manifestPath, "utf8");

    const second = await prepareMeeting(config, ingested.meetingId);
    expect(second.prepared).toBe(false);
    expect(second.manifest).toEqual(first.manifest);
    expect([manifestPath, normalizedPath, chunkPath].map((path) => statSync(path).mtimeMs)).toEqual(
      mtimes,
    );
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestText);

    const forcedAt = new Date("2026-12-31T10:00:00.000Z");
    const forced = await prepareMeeting(config, ingested.meetingId, {
      force: true,
      now: forcedAt,
    });
    expect(forced.prepared).toBe(true);
    expect(forced.manifest.createdAt).toBe(forcedAt.toISOString());
    expect(existsSync(chunkPath)).toBe(true);
  });

  it("regenerates when manifest/chunks are missing or corrupted", async () => {
    const cwd = makeTempProject("minutes-prepare-");
    const audio = join(cwd, "curto.mp3");
    generateTone(audio, 2);
    const config = configFor(cwd);
    const ingested = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });
    await prepareMeeting(config, ingested.meetingId);

    const chunkPath = join(cwd, "meetings", ingested.meetingId, "derived", "chunks", "chunk_000.mp3");
    writeFileSync(chunkPath, "corrupted");

    const repaired = await prepareMeeting(config, ingested.meetingId);
    expect(repaired.prepared).toBe(true);
    expect(repaired.manifest.chunks[0]!.sha256).toBe(await sha256File(chunkPath));
    expect(probeAudio(chunkPath).durationS).toBeGreaterThan(1.5);
  });

  it("creates multiple chunks with 6 s overlap for audio longer than 100 s", async () => {
    const cwd = makeTempProject("minutes-prepare-long-");
    const audio = join(cwd, "longo.wav");
    generateToneWav(audio, 102);
    const config = configFor(cwd);
    const ingested = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });

    const result = await prepareMeeting(config, ingested.meetingId);
    expect(result.prepared).toBe(true);
    expect(result.manifest.chunks.length).toBeGreaterThanOrEqual(2);
    const chunks = result.manifest.chunks;
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      expect(chunk.durationS).toBeLessThanOrEqual(90);
      expect(chunk.durationS).toBeGreaterThan(0);
      expect(chunk.path).toBe(`derived/chunks/chunk_${String(i).padStart(3, "0")}.mp3`);
      const absolute = join(cwd, "meetings", ingested.meetingId, chunk.path);
      expect(existsSync(absolute)).toBe(true);
      expect(probeAudio(absolute).durationS).toBeGreaterThan(0);
      if (i > 0) {
        expect(chunks[i - 1]!.endS - chunk.startS).toBe(6);
      }
    }
    expect(chunks[chunks.length - 1]!.endS).toBeCloseTo(
      result.manifest.normalized.probe.durationS,
      1,
    );
    const reloaded = await getMeeting(config, ingested.meetingId);
    expect(reloaded?.doc.chunkPlan.chunks).toHaveLength(chunks.length);
  });

  it("fails clearly for an unknown meeting", async () => {
    const cwd = makeTempProject("minutes-prepare-");
    const config = configFor(cwd);
    await expect(prepareMeeting(config, "2026_12_30_deadbeef")).rejects.toThrow(
      /Meeting not found/,
    );
  });

  it("supports prepare and show --format manifest via CLI", async () => {
    const cwd = makeTempProject("minutes-prepare-cli-");
    const audio = join(cwd, "curto.wav");
    generateToneWav(audio, 2);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      cwd,
      env: { OPENROUTER_API_KEY: "sk-or-test" },
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    };

    expect((await runCli(["ingest", audio, "--date", "2026-12-30"], io)).valueOf()).toBe(0);
    const meetingId = stdout.pop()!.trim();

    expect(await runCli(["prepare", meetingId], io)).toBe(0);
    expect(stdout.pop()).toContain("Preparado");

    expect(await runCli(["prepare", meetingId], io)).toBe(0);
    expect(stdout.pop()).toContain("já está preparado");

    expect(await runCli(["show", meetingId, "--format", "manifest"], io)).toBe(0);
    const manifest = JSON.parse(stdout.pop()!) as PrepareManifest;
    expect(manifest.meetingId).toBe(meetingId);
    expect(manifest.chunks.length).toBeGreaterThanOrEqual(1);

    expect(await runCli(["prepare", "2026_12_30_deadbeef"], io)).toBe(1);
    expect(stderr.pop()).toContain("Meeting not found");
  });
});
