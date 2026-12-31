import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function runFfmpegForTest(args: string[]): void {
  const result = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed (${result.status}): ${result.stderr || result.stdout}`);
  }
}

export function generateTone(path: string, durationS: number, frequency = 440): void {
  runFfmpegForTest([
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${frequency}:duration=${durationS}`,
    "-ac",
    "1",
    "-ar",
    "16000",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "64k",
    path,
  ]);
}

export function generateToneWav(path: string, durationS: number, frequency = 440): void {
  runFfmpegForTest([
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${frequency}:duration=${durationS}`,
    "-ac",
    "1",
    "-ar",
    "16000",
    path,
  ]);
}

export function generateSilence(path: string, durationS: number): void {
  runFfmpegForTest([
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=16000:cl=mono",
    "-t",
    String(durationS),
    "-c:a",
    "libmp3lame",
    "-b:a",
    "64k",
    path,
  ]);
}

export function makeTempProject(prefix = "minutes-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function makeAudioFile(dir: string, name = "reuniao.mp3", contents = "fake-audio"): string {
  const path = join(dir, name);
  writeFileSync(path, Buffer.from(contents));
  return path;
}
