import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { UserError } from "./errors.js";

export const SUPPORTED_AUDIO_FORMATS = ["mp3", "wav", "m4a", "mp4", "ogg", "webm", "flac", "aac"] as const;
export type AudioFormat = (typeof SUPPORTED_AUDIO_FORMATS)[number];

export function formatFromPath(path: string): AudioFormat | null {
  const ext = extname(path).slice(1).toLowerCase();
  return (SUPPORTED_AUDIO_FORMATS as readonly string[]).includes(ext) ? (ext as AudioFormat) : null;
}

export async function sha256File(path: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export function sha256Buffer(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function formatLocalDate(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function isValidMeetingDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function buildMeetingId(date: string, sha256: string, hashLength = 8): string {
  if (!isValidMeetingDate(date)) {
    throw new UserError(`Data inválida: "${date}". Use o formato YYYY-MM-DD.`);
  }
  const compactDate = date.replaceAll("-", "_");
  return `${compactDate}_${sha256.slice(0, hashLength)}`;
}

export function meetingFolderName(meetingId: string): string {
  return meetingId;
}

export function meetingDir(meetingsDir: string, meetingId: string): string {
  return join(meetingsDir, meetingFolderName(meetingId));
}

export function audioPathForMeeting(
  meetingsDir: string,
  meetingId: string,
  format: string,
): string {
  return join(meetingDir(meetingsDir, meetingId), `audio.${format}`);
}

export function relativePathFromCwd(cwd: string, absolutePath: string): string {
  return relative(cwd, absolutePath).split("\\").join("/");
}

export function atomicWriteFile(path: string, data: string | Buffer, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    writeFileSync(tmp, data, mode !== undefined ? { mode } : undefined);
    renameSync(tmp, path);
  } catch (error) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // ignore cleanup failures
    }
    throw error;
  }
}

export function atomicWriteJson(path: string, value: unknown, mode?: number): void {
  atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`, mode);
}
