import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { UserError } from "../errors.js";

export interface AudioProbe {
  path: string;
  durationS: number;
  formatName: string;
  codecName: string;
  sampleRate: number;
  channels: number;
  bitrateBps?: number;
  sizeBytes: number;
}

export interface SilenceInterval {
  startS: number;
  endS: number;
  durationS: number;
}

export interface NormalizeAudioOptions {
  sampleRate?: number;
  channels?: number;
  bitrate?: string;
}

export interface DetectSilencesOptions {
  noiseDb?: number;
  minDurationS?: number;
}

export interface CutClipOptions {
  bitrate?: string;
  padS?: number;
  durationS?: number;
}

interface CommandResult {
  stdout: string;
  stderr: string;
}

function runCommand(command: string, args: string[]): CommandResult {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) {
    const message = result.error.message || String(result.error);
    throw new UserError(`Failed to execute ${command}: ${message}`);
  }
  if (result.status !== 0) {
    const output = (result.stderr || result.stdout || "").trim();
    throw new UserError(
      `${command} exited with code ${result.status}${output ? `: ${output}` : ""}`,
    );
  }
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function tempOutputPath(outputPath: string): string {
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const dir = dirname(outputPath);
  const base = outputPath.slice(dir.length + 1);
  return `${dir}/.${base}.tmp-${suffix}.mp3`;
}

function cleanupTemp(path: string | undefined): void {
  if (!path) return;
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // Best-effort cleanup of temporary files.
  }
}

export function probeAudio(path: string): AudioProbe {
  if (!existsSync(path)) {
    throw new UserError(`Audio file not found: ${path}`);
  }
  const { stdout } = runCommand("ffprobe", [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    path,
  ]);
  let parsed: {
    format?: { duration?: string; format_name?: string; bit_rate?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      sample_rate?: string;
      channels?: number;
      bit_rate?: string;
      duration?: string;
    }>;
  };
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch (error) {
    throw new UserError(
      `Could not parse ffprobe output for ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const streams = parsed.streams ?? [];
  const audioStream = streams.find((stream) => stream.codec_type === "audio");
  if (!audioStream) {
    throw new UserError(`No audio stream found in ${path}`);
  }
  const durationS = Number(parsed.format?.duration ?? audioStream.duration);
  if (!Number.isFinite(durationS) || durationS <= 0) {
    throw new UserError(`Could not determine audio duration for ${path}`);
  }
  const sampleRate = Number(audioStream.sample_rate);
  const channels = Number(audioStream.channels);
  const bitrate = Number(parsed.format?.bit_rate ?? audioStream.bit_rate);
  return {
    path,
    durationS,
    formatName: parsed.format?.format_name ?? "",
    codecName: audioStream.codec_name ?? "",
    sampleRate: Number.isFinite(sampleRate) ? sampleRate : 0,
    channels: Number.isFinite(channels) ? channels : 0,
    ...(Number.isFinite(bitrate) && bitrate > 0 ? { bitrateBps: bitrate } : {}),
    sizeBytes: statSync(path).size,
  };
}

export function normalizeAudio(
  inputPath: string,
  outputPath: string,
  options: NormalizeAudioOptions = {},
): AudioProbe {
  const sampleRate = options.sampleRate ?? 16000;
  const channels = options.channels ?? 1;
  const bitrate = options.bitrate ?? "64k";
  mkdirSync(dirname(outputPath), { recursive: true });
  const tmp = tempOutputPath(outputPath);
  try {
    runCommand("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      inputPath,
      "-vn",
      "-map_metadata",
      "-1",
      "-ac",
      String(channels),
      "-ar",
      String(sampleRate),
      "-c:a",
      "libmp3lame",
      "-b:a",
      bitrate,
      tmp,
    ]);
    renameSync(tmp, outputPath);
  } catch (error) {
    cleanupTemp(tmp);
    throw error;
  }
  return probeAudio(outputPath);
}

export function detectSilences(
  inputPath: string,
  options: DetectSilencesOptions = {},
): SilenceInterval[] {
  const noiseDb = options.noiseDb ?? -35;
  const minDurationS = options.minDurationS ?? 0.5;
  const result = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-nostats",
      "-i",
      inputPath,
      "-af",
      `silencedetect=noise=${noiseDb}dB:d=${minDurationS}`,
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  if (result.error) {
    throw new UserError(`Failed to execute ffmpeg: ${result.error.message || String(result.error)}`);
  }
  if (result.status !== 0) {
    const output = (result.stderr || result.stdout || "").trim();
    throw new UserError(
      `ffmpeg silencedetect exited with code ${result.status}${output ? `: ${output}` : ""}`,
    );
  }
  const intervals: SilenceInterval[] = [];
  let pendingStart: number | undefined;
  for (const line of (result.stderr ?? "").split(/\r?\n/)) {
    const startMatch = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (startMatch) {
      const value = Number(startMatch[1]);
      if (Number.isFinite(value)) pendingStart = Math.max(0, value);
      continue;
    }
    const endMatch = /silence_end:\s*(-?[\d.]+)/.exec(line);
    if (endMatch && pendingStart !== undefined) {
      const end = Number(endMatch[1]);
      if (Number.isFinite(end) && end > pendingStart) {
        intervals.push({
          startS: pendingStart,
          endS: end,
          durationS: end - pendingStart,
        });
      }
      pendingStart = undefined;
    }
  }
  return intervals;
}

export function cutClip(
  inputPath: string,
  outputPath: string,
  startS: number,
  endS: number,
  options: CutClipOptions = {},
): AudioProbe {
  const bitrate = options.bitrate ?? "48k";
  const durationS = options.durationS ?? probeAudio(inputPath).durationS;
  if (!(startS >= 0) || !(endS > startS) || endS > durationS + 0.002) {
    throw new UserError(
      `Invalid clip range: start=${startS}, end=${endS}, duration=${durationS}`,
    );
  }
  const start = Math.max(0, startS - (options.padS ?? 0));
  const end = Math.min(durationS, endS + (options.padS ?? 0));
  if (!(end > start)) {
    throw new UserError(
      `Invalid clip range: start=${startS}, end=${endS}, duration=${durationS}`,
    );
  }
  mkdirSync(dirname(outputPath), { recursive: true });
  const tmp = tempOutputPath(outputPath);
  try {
    runCommand("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      start.toFixed(3),
      "-i",
      inputPath,
      "-t",
      (end - start).toFixed(3),
      "-vn",
      "-map_metadata",
      "-1",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "libmp3lame",
      "-b:a",
      bitrate,
      tmp,
    ]);
    renameSync(tmp, outputPath);
  } catch (error) {
    cleanupTemp(tmp);
    throw error;
  }
  return probeAudio(outputPath);
}

/** Extract a mono 16 kHz float32 PCM segment from an audio file. */
export function extractPcmFloat32(
  inputPath: string,
  startS: number,
  endS: number,
  sampleRate = 16000,
): Float32Array {
  const durationS = endS - startS;
  if (!(durationS > 0)) {
    throw new UserError(`Invalid audio segment: start=${startS}, end=${endS}`);
  }
  const result = spawnSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-ss",
      startS.toFixed(3),
      "-t",
      durationS.toFixed(3),
      "-i",
      inputPath,
      "-vn",
      "-f",
      "f32le",
      "-ac",
      "1",
      "-ar",
      String(sampleRate),
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 128 * 1024 * 1024 },
  );
  if (result.error) {
    throw new UserError(`Failed to execute ffmpeg: ${result.error.message || String(result.error)}`);
  }
  if (result.status !== 0) {
    const output = (result.stderr?.toString() ?? "").trim();
    throw new UserError(
      `ffmpeg PCM extraction exited with code ${result.status}${output ? `: ${output}` : ""}`,
    );
  }
  const buffer = result.stdout as Buffer;
  const copy = buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength,
  );
  return new Float32Array(copy);
}
