import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cutClip,
  detectSilences,
  normalizeAudio,
  probeAudio,
} from "../src/audio/ffmpeg.js";
import {
  generateSilence,
  generateTone,
  makeTempProject,
} from "./helpers.js";

describe("audio ffmpeg helpers", () => {
  it("probes an audio file", () => {
    const dir = makeTempProject();
    const input = join(dir, "tone.mp3");
    generateTone(input, 3);
    const probe = probeAudio(input);
    expect(probe.durationS).toBeGreaterThan(2.5);
    expect(probe.durationS).toBeLessThan(3.6);
    expect(probe.codecName).toBe("mp3");
    expect(probe.channels).toBe(1);
    expect(probe.sampleRate).toBe(16000);
    expect(probe.sizeBytes).toBeGreaterThan(0);
    expect(probe.formatName).toContain("mp3");
  });

  it("normalizes audio to mono 16 kHz MP3 64 kbps atomically", () => {
    const dir = makeTempProject();
    const input = join(dir, "tone.mp3");
    generateTone(input, 3);
    const output = join(dir, "derived", "audio.mp3");
    const probe = normalizeAudio(input, output);

    expect(existsSync(output)).toBe(true);
    expect(probe.channels).toBe(1);
    expect(probe.sampleRate).toBe(16000);
    expect(probe.codecName).toBe("mp3");
    expect(probe.durationS).toBeGreaterThan(2.5);
    expect(probe.durationS).toBeLessThan(3.6);
    expect(readdirSync(join(dir, "derived"))).toEqual(["audio.mp3"]);
  });

  it("detects silences in a silent file and none in a continuous tone", () => {
    const dir = makeTempProject();
    const silence = join(dir, "silence.mp3");
    generateSilence(silence, 2);
    const normalizedSilence = join(dir, "derived", "silence.mp3");
    normalizeAudio(silence, normalizedSilence);
    const intervals = detectSilences(normalizedSilence, {
      noiseDb: -35,
      minDurationS: 0.5,
    });
    expect(intervals.length).toBeGreaterThanOrEqual(1);
    expect(intervals.some((interval) => interval.durationS > 1)).toBe(true);
    for (const interval of intervals) {
      expect(interval.endS).toBeGreaterThan(interval.startS);
    }

    const tone = join(dir, "tone.mp3");
    generateTone(tone, 2);
    const normalizedTone = join(dir, "derived", "tone.mp3");
    normalizeAudio(tone, normalizedTone);
    expect(detectSilences(normalizedTone, { noiseDb: -35, minDurationS: 0.5 })).toEqual([]);
  });

  it("cuts a clip with ffmpeg and validates the range", () => {
    const dir = makeTempProject();
    const input = join(dir, "tone.mp3");
    generateTone(input, 3);
    const normalized = join(dir, "derived", "audio.mp3");
    const normalizedProbe = normalizeAudio(input, normalized);
    const clip = join(dir, "derived", "clips", "clip_test.mp3");
    const probe = cutClip(normalized, clip, 0.5, 1.5, {
      durationS: normalizedProbe.durationS,
      bitrate: "48k",
    });
    expect(existsSync(clip)).toBe(true);
    expect(probe.durationS).toBeGreaterThan(0.7);
    expect(probe.durationS).toBeLessThan(1.6);

    expect(() => cutClip(normalized, clip, 2, 1, { durationS: 3 })).toThrow(/Invalid clip range/);
    expect(() => cutClip(normalized, clip, -1, 1, { durationS: 3 })).toThrow(/Invalid clip range/);
  });
});
