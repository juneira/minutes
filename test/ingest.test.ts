import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { MeetingDocToken } from "../src/durable/meeting-doc.js";
import { openMinutesHarness } from "../src/durable/storage.js";
import { getMeeting, ingestAudio, listMeetings } from "../src/ingest.js";
import { sha256Buffer, sha256File } from "../src/paths.js";

const tempDirs: string[] = [];

function makeProject() {
  const dir = mkdtempSync(join(tmpdir(), "minutes-ingest-"));
  tempDirs.push(dir);
  return dir;
}

function makeAudio(dir: string, name = "reuniao.mp3", contents: Buffer = Buffer.from("fake-audio-bytes")) {
  const path = join(dir, name);
  writeFileSync(path, contents);
  return path;
}

function configFor(cwd: string) {
  return loadConfig({ env: { OPENROUTER_API_KEY: "sk-or-test" }, cwd });
}

describe("ingest", () => {
  it("creates meetings/YYYY_MM_DD_hash/audio.ext as a byte-for-byte copy", async () => {
    const cwd = makeProject();
    const bytes = Buffer.from("conteudo do audio original");
    const audio = makeAudio(cwd, "reuniao.mp3", bytes);
    const config = configFor(cwd);

    const result = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });

    const sha = sha256Buffer(bytes);
    expect(result.created).toBe(true);
    expect(result.meetingId).toBe(`2026_12_30_${sha.slice(0, 8)}`);
    expect(result.doc.status).toBe("ingested");
    expect(result.doc.meetingId).toBe(result.meetingId);
    expect(result.doc.folder).toBe(result.meetingId);
    expect(result.doc.date).toBe("2026-12-30");
    expect(result.doc.audio.sha256).toBe(sha);
    expect(result.doc.audio.format).toBe("mp3");
    expect(result.doc.audio.sizeBytes).toBe(bytes.length);
    expect(result.doc.audio.path).toBe(`meetings/${result.meetingId}/audio.mp3`);
    expect(result.doc.costUsd).toBe(0);
    expect(result.taskId).toBeDefined();
    expect(result.doc.pipelineTaskId).toBe(result.taskId);

    const copied = join(cwd, "meetings", result.meetingId, "audio.mp3");
    expect(existsSync(copied)).toBe(true);
    expect(readFileSync(copied).equals(bytes)).toBe(true);
    expect(await sha256File(copied)).toBe(sha);
  });

  it("is idempotent for the same SHA-256 (same meeting, folder and records)", async () => {
    const cwd = makeProject();
    const audio = makeAudio(cwd);
    const config = configFor(cwd);

    const first = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });
    const second = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });

    expect(second.created).toBe(false);
    expect(second.meetingId).toBe(first.meetingId);
    expect(second.conversationId).toBe(first.conversationId);
    expect(second.taskId).toBe(first.taskId);

    const meetingFolders = readdirSync(join(cwd, "meetings"));
    expect(meetingFolders).toEqual([first.meetingId]);

    const meetings = await listMeetings(config);
    expect(meetings).toHaveLength(1);
    expect(meetings[0]!.doc.audio.sha256).toBe(first.doc.audio.sha256);

    const opened = await openMinutesHarness(config, { readOnly: true });
    try {
      const conversations = await opened.harness.commit(
        async (tx) => (await tx.scanConversations({ order: "ascending" }, 100, undefined)).items,
        BACKGROUND_CONTEXT,
      );
      expect(conversations).toHaveLength(1);
      const tasks = await opened.harness.commit(
        async (tx) => (await tx.scanTasks({ kind: "minutes.pipeline" }, 100, undefined)).items,
        BACKGROUND_CONTEXT,
      );
      expect(tasks).toHaveLength(1);
    } finally {
      await opened.close();
    }
  });

  it("returns the existing meeting when the same audio is reingested with another date", async () => {
    const cwd = makeProject();
    const audio = makeAudio(cwd);
    const config = configFor(cwd);

    const first = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });
    const second = await ingestAudio(config, { audioPath: audio, date: "2027-01-01" });

    expect(second.created).toBe(false);
    expect(second.meetingId).toBe(first.meetingId);
    expect(readdirSync(join(cwd, "meetings"))).toEqual([first.meetingId]);
  });

  it("persists MeetingDoc in SQLite and reads it after reopening the Harness", async () => {
    const cwd = makeProject();
    const audio = makeAudio(cwd);
    const config = configFor(cwd);

    const result = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });

    const opened = await openMinutesHarness(config, { readOnly: true });
    try {
      const doc = await opened.harness.snapshot(
        MeetingDocToken,
        result.conversationId,
        BACKGROUND_CONTEXT,
      );
      expect(doc?.meetingId).toBe(result.meetingId);
      expect(doc?.audio.sha256).toBe(result.doc.audio.sha256);
      expect(doc?.audio.path).toBe(`meetings/${result.meetingId}/audio.mp3`);
      expect(doc?.status).toBe("ingested");
      expect(doc?.pipelineTaskId).toBe(result.taskId);

      const task = await opened.harness.getTask(result.taskId!, BACKGROUND_CONTEXT);
      expect(task?.kind).toBe("minutes.pipeline");
      expect(task?.state.status).toBe("pending");
    } finally {
      await opened.close();
    }

    const reloaded = await getMeeting(config, result.meetingId);
    expect(reloaded?.doc.meetingId).toBe(result.meetingId);
    expect(reloaded?.doc.audio.sha256).toBe(result.doc.audio.sha256);
  });

  it("rejects missing files and unsupported formats with clear errors", async () => {
    const cwd = makeProject();
    const config = configFor(cwd);

    await expect(
      ingestAudio(config, { audioPath: join(cwd, "nao-existe.mp3"), date: "2026-12-30" }),
    ).rejects.toThrow(/Arquivo de áudio não encontrado/);

    const txt = makeAudio(cwd, "notas.txt", Buffer.from("hello"));
    await expect(ingestAudio(config, { audioPath: txt, date: "2026-12-30" })).rejects.toThrow(
      /Formato de áudio não suportado/,
    );

    const audio = makeAudio(cwd);
    await expect(ingestAudio(config, { audioPath: audio, date: "2026-99-99" })).rejects.toThrow(
      /Data inválida/,
    );
  });

  it("uses an injectable default clock for the meeting date", async () => {
    const cwd = makeProject();
    const audio = makeAudio(cwd);
    const config = configFor(cwd);
    const result = await ingestAudio(config, {
      audioPath: audio,
      now: new Date(2026, 0, 5, 10, 0, 0),
    });
    expect(result.meetingId.startsWith("2026_01_05_")).toBe(true);
  });

  it("prevents a second writer through the lockfile", async () => {
    const cwd = makeProject();
    const audio = makeAudio(cwd);
    const config = configFor(cwd);

    const first = await openMinutesHarness(config);
    try {
      expect(existsSync(join(cwd, "data", "minutes.lock"))).toBe(true);
      await expect(openMinutesHarness(config)).rejects.toThrow(/Outra instância do minutes/);
    } finally {
      await first.close();
    }
    expect(existsSync(join(cwd, "data", "minutes.lock"))).toBe(false);

    const afterRelease = await openMinutesHarness(config);
    await afterRelease.close();

    const result = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });
    expect(result.created).toBe(true);
  });

  it("reuses an orphan meeting directory with the same audio after a failed commit", async () => {
    const cwd = makeProject();
    const bytes = Buffer.from("orphan-audio");
    const audio = makeAudio(cwd, "reuniao.mp3", bytes);
    const config = configFor(cwd);
    const sha = sha256Buffer(bytes);
    const meetingId = `2026_12_30_${sha.slice(0, 8)}`;
    mkdirSync(join(cwd, "meetings", meetingId), { recursive: true });
    writeFileSync(join(cwd, "meetings", meetingId, "audio.mp3"), bytes);

    const result = await ingestAudio(config, { audioPath: audio, date: "2026-12-30" });
    expect(result.created).toBe(true);
    expect(result.meetingId).toBe(meetingId);
  });
});

describe("ingest/status/show CLI", () => {
  async function run(args: string[], cwd: string) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(args, {
      cwd,
      env: { OPENROUTER_API_KEY: "sk-or-test" },
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });
    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  }

  it("ingests twice with the same id and supports status/show in human and JSON formats", async () => {
    const cwd = makeProject();
    const audio = makeAudio(cwd);

    const first = await run(["ingest", audio, "--date", "2026-12-30"], cwd);
    expect(first.code).toBe(0);
    const meetingId = first.stdout.trim();
    expect(meetingId).toMatch(/^2026_12_30_[0-9a-f]{8}$/);

    const second = await run(["ingest", audio, "--date", "2026-12-30"], cwd);
    expect(second.code).toBe(0);
    expect(second.stdout.trim()).toBe(meetingId);

    const statusOne = await run(["status", meetingId], cwd);
    expect(statusOne.code).toBe(0);
    expect(statusOne.stdout).toContain(`meetingId: ${meetingId}`);
    expect(statusOne.stdout).toContain("status: ingested");

    const statusList = await run(["status"], cwd);
    expect(statusList.code).toBe(0);
    expect(statusList.stdout).toContain(meetingId);

    const statusJson = await run(["status", meetingId, "--json"], cwd);
    expect(statusJson.code).toBe(0);
    const summary = JSON.parse(statusJson.stdout) as { meetingId: string; status: string };
    expect(summary.meetingId).toBe(meetingId);
    expect(summary.status).toBe("ingested");

    const statusListJson = await run(["status", "--json"], cwd);
    expect(statusListJson.code).toBe(0);
    const all = JSON.parse(statusListJson.stdout) as { meetings: { meetingId: string }[] };
    expect(all.meetings.map((m) => m.meetingId)).toEqual([meetingId]);

    const showJson = await run(["show", meetingId, "--format", "json"], cwd);
    expect(showJson.code).toBe(0);
    const doc = JSON.parse(showJson.stdout) as {
      meetingId: string;
      status: string;
      audio: { sha256: string; path: string };
    };
    expect(doc.meetingId).toBe(meetingId);
    expect(doc.audio.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.audio.path).toBe(`meetings/${meetingId}/audio.mp3`);
    expect(doc.status).toBe("ingested");

    const showHuman = await run(["show", meetingId], cwd);
    expect(showHuman.code).toBe(0);
    expect(showHuman.stdout).toContain("audio.exists: sim");

    const missing = await run(["ingest", join(cwd, "nao-existe.mp3")], cwd);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Arquivo de áudio não encontrado");

    const notFound = await run(["show", "2026_12_30_deadbeef", "--format", "json"], cwd);
    expect(notFound.code).toBe(1);
    expect(notFound.stderr).toContain("Reunião não encontrada");
  });
});
