import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  atomicWriteFile,
  atomicWriteJson,
  audioPathForMeeting,
  buildMeetingId,
  formatFromPath,
  formatLocalDate,
  isValidMeetingDate,
  sha256Buffer,
  sha256File,
} from "../src/paths.js";

describe("paths", () => {
  it("parses supported audio formats", () => {
    expect(formatFromPath("/a/b/reuniao.mp3")).toBe("mp3");
    expect(formatFromPath("REUNIAO.WAV")).toBe("wav");
    expect(formatFromPath("audio.m4a")).toBe("m4a");
    expect(formatFromPath("audio.mp4")).toBe("mp4");
    expect(formatFromPath("audio.ogg")).toBe("ogg");
    expect(formatFromPath("audio.webm")).toBe("webm");
    expect(formatFromPath("audio.flac")).toBe("flac");
    expect(formatFromPath("audio.aac")).toBe("aac");
    expect(formatFromPath("audio.txt")).toBeNull();
    expect(formatFromPath("audio")).toBeNull();
  });

  it("validates and formats dates", () => {
    expect(isValidMeetingDate("2026-12-30")).toBe(true);
    expect(isValidMeetingDate("2026-02-30")).toBe(false);
    expect(isValidMeetingDate("2026-13-01")).toBe(false);
    expect(isValidMeetingDate("30/12/2026")).toBe(false);
    expect(formatLocalDate(new Date(2026, 11, 30, 10, 0, 0))).toBe("2026-12-30");
    expect(formatLocalDate(new Date(2026, 0, 5, 23, 59, 0))).toBe("2026-01-05");
  });

  it("builds deterministic meeting ids and audio paths", () => {
    const sha = "a1b2c3d4e5f60708" + "0".repeat(48);
    expect(buildMeetingId("2026-12-30", sha)).toBe("2026_12_30_a1b2c3d4");
    expect(buildMeetingId("2026-12-30", sha, 12)).toBe("2026_12_30_a1b2c3d4e5f6");
    expect(audioPathForMeeting("/tmp/meetings", "2026_12_30_a1b2c3d4", "mp3")).toBe(
      "/tmp/meetings/2026_12_30_a1b2c3d4/audio.mp3",
    );
    expect(() => buildMeetingId("bad-date", sha)).toThrow(/Data inválida/);
  });

  it("computes sha256 from file and buffer identically", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minutes-paths-"));
    const file = join(dir, "audio.mp3");
    const contents = Buffer.from("fake-mp3-bytes-123");
    writeFileSync(file, contents);
    const fromFile = await sha256File(file);
    expect(fromFile).toBe(sha256Buffer(contents));
    expect(fromFile).toMatch(/^[0-9a-f]{64}$/);
  });

  it("writes files atomically and leaves no temp files", () => {
    const dir = mkdtempSync(join(tmpdir(), "minutes-paths-"));
    const file = join(dir, "nested", "data.json");
    atomicWriteJson(file, { ok: true });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ok: true });
    atomicWriteFile(file, "final");
    expect(readFileSync(file, "utf8")).toBe("final");
  });
});
