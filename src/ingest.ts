import {
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import type { MinutesConfig } from "./config.js";
import { UserError } from "./errors.js";
import {
  MeetingDocToken,
  type MeetingDoc,
} from "./durable/meeting-doc.js";
import { PipelineTask } from "./durable/pipeline-task.js";
import { openMinutesHarness } from "./durable/storage.js";
import {
  audioPathForMeeting,
  buildMeetingId,
  formatFromPath,
  formatLocalDate,
  isValidMeetingDate,
  meetingDir,
  relativePathFromCwd,
  sha256File,
  SUPPORTED_AUDIO_FORMATS,
} from "./paths.js";

export interface MeetingRecord {
  conversationId: ConversationId;
  doc: Readonly<MeetingDoc>;
}

export interface IngestOptions {
  audioPath: string;
  date?: string;
  now?: Date;
}

export interface MeetingSummary {
  meetingId: string;
  date: string;
  status: MeetingDoc["status"];
  folder: string;
  costUsd: number;
  audioPath: string;
  audioSha256: string;
  format: string;
  sizeBytes: number;
  pipelineTaskId?: number;
  merge?: MeetingDoc["merge"];
}

export function summarizeMeeting(doc: Readonly<MeetingDoc>): MeetingSummary {
  return {
    meetingId: doc.meetingId,
    date: doc.date,
    status: doc.status,
    folder: doc.folder,
    costUsd: doc.costUsd,
    audioPath: doc.audio.path,
    audioSha256: doc.audio.sha256,
    format: doc.audio.format,
    sizeBytes: doc.audio.sizeBytes,
    ...(doc.pipelineTaskId !== undefined ? { pipelineTaskId: doc.pipelineTaskId } : {}),
    ...(doc.merge ? { merge: doc.merge } : {}),
  };
}

export interface IngestResult {
  meetingId: string;
  conversationId: ConversationId;
  taskId?: TaskId;
  created: boolean;
  doc: Readonly<MeetingDoc>;
  audioPath: string;
}

async function findMeetingBySha(
  harness: Awaited<ReturnType<typeof openMinutesHarness>>["harness"],
  sha256: string,
): Promise<MeetingRecord | undefined> {
  const meetings = await listMeetingRecords(harness);
  return meetings.find((meeting) => meeting.doc.audio.sha256 === sha256);
}

async function scanConversationIds(
  harness: Awaited<ReturnType<typeof openMinutesHarness>>["harness"],
): Promise<ConversationId[]> {
  return await harness.commit(async (tx) => {
    const ids: ConversationId[] = [];
    let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
    while (true) {
      const page = await tx.scanConversations({ order: "ascending" }, 100, cursor);
      for (const conversation of page.items) ids.push(conversation.id);
      if (!page.next) break;
      cursor = page.next;
    }
    return ids;
  }, BACKGROUND_CONTEXT);
}

export async function listMeetingRecords(
  harness: Awaited<ReturnType<typeof openMinutesHarness>>["harness"],
): Promise<MeetingRecord[]> {
  const conversationIds = await scanConversationIds(harness);
  const records: MeetingRecord[] = [];
  for (const conversationId of conversationIds) {
    const doc = await harness.snapshot(MeetingDocToken, conversationId, BACKGROUND_CONTEXT);
    if (doc && doc.meetingId) {
      records.push({ conversationId, doc });
    }
  }
  records.sort((a, b) => a.doc.createdAt.localeCompare(b.doc.createdAt) || a.doc.meetingId.localeCompare(b.doc.meetingId));
  return records;
}

export async function ingestAudio(config: MinutesConfig, options: IngestOptions): Promise<IngestResult> {
  const sourcePath = resolve(config.cwd, options.audioPath);
  if (!existsSync(sourcePath)) {
    throw new UserError(`Arquivo de áudio não encontrado: ${sourcePath}`);
  }
  let stats;
  try {
    stats = statSync(sourcePath);
  } catch (error) {
    throw new UserError(
      `Não foi possível acessar o arquivo de áudio ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!stats.isFile()) {
    throw new UserError(`O caminho informado não é um arquivo: ${sourcePath}`);
  }
  if (stats.size === 0) {
    throw new UserError(`Arquivo de áudio vazio: ${sourcePath}`);
  }
  const format = formatFromPath(sourcePath);
  if (!format) {
    throw new UserError(
      `Formato de áudio não suportado: "${sourcePath}". Formatos aceitos: ${SUPPORTED_AUDIO_FORMATS.join(", ")}.`,
    );
  }

  const date = options.date ?? formatLocalDate(options.now ?? new Date());
  if (!isValidMeetingDate(date)) {
    throw new UserError(`Data inválida: "${date}". Use o formato YYYY-MM-DD.`);
  }

  const sha256 = await sha256File(sourcePath);

  const opened = await openMinutesHarness(config);
  try {
    const { harness } = opened;

    const existing = await findMeetingBySha(harness, sha256);
    if (existing) {
      const formatExisting = existing.doc.audio.format;
      return {
        meetingId: existing.doc.meetingId,
        conversationId: existing.conversationId,
        taskId: existing.doc.pipelineTaskId as TaskId | undefined,
        created: false,
        doc: existing.doc,
        audioPath: audioPathForMeeting(config.meetingsDir, existing.doc.meetingId, formatExisting),
      };
    }

    const existingMeetings = await listMeetingRecords(harness);
    const usedMeetingIds = new Set(existingMeetings.map((m) => m.doc.meetingId));
    let meetingId = buildMeetingId(date, sha256, 8);
    for (const length of [8, 12, 16, 64]) {
      const candidate = buildMeetingId(date, sha256, length);
      const dir = meetingDir(config.meetingsDir, candidate);
      if (usedMeetingIds.has(candidate)) continue;
      if (existsSync(dir)) {
        const candidateAudio = audioPathForMeeting(config.meetingsDir, candidate, format);
        if (existsSync(candidateAudio) && (await sha256File(candidateAudio)) !== sha256) {
          continue;
        }
      }
      meetingId = candidate;
      break;
    }

    const dir = meetingDir(config.meetingsDir, meetingId);
    mkdirSync(dir, { recursive: true });
    const destinationAudio = audioPathForMeeting(config.meetingsDir, meetingId, format);
    if (existsSync(destinationAudio)) {
      const existingSha = await sha256File(destinationAudio);
      if (existingSha !== sha256) {
        throw new UserError(
          `A pasta ${dir} já existe com um áudio diferente. Remova-a ou reingira com outra data.`,
        );
      }
    } else {
      const tmp = `${destinationAudio}.tmp-${process.pid}-${Date.now()}`;
      try {
        copyFileSync(sourcePath, tmp);
        renameSync(tmp, destinationAudio);
      } catch (error) {
        try {
          if (existsSync(tmp)) unlinkSync(tmp);
        } catch {
          // ignore cleanup failure
        }
        throw error;
      }
    }

    const relativeAudioPath = relativePathFromCwd(config.cwd, destinationAudio);
    const createdAt = (options.now ?? new Date()).toISOString();
    const initialDoc: MeetingDoc = {
      meetingId,
      folder: meetingId,
      date,
      createdAt,
      audio: {
        path: relativeAudioPath,
        sha256,
        format,
        durationS: 0,
        sizeBytes: stats.size,
      },
      status: "ingested",
      chunkPlan: { overlapS: config.chunkOverlapS, chunks: [] },
      models: {},
      final: {},
      costUsd: 0,
    };

    const created = await harness.commit(async (tx) => {
      const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const doc = await tx.doc(MeetingDocToken, conversation.id);
      Object.assign(doc, initialDoc);
      const taskId = await tx.createTask(
        PipelineTask,
        { meetingId },
        { ownership: { kind: "conversation" }, conversationId: conversation.id },
      );
      doc.pipelineTaskId = taskId;
      return { conversationId: conversation.id, taskId };
    }, BACKGROUND_CONTEXT);

    const saved = await harness.snapshot(MeetingDocToken, created.conversationId, BACKGROUND_CONTEXT);
    if (!saved) {
      throw new Error(`MeetingDoc não foi persistido para ${meetingId}.`);
    }

    return {
      meetingId,
      conversationId: created.conversationId,
      taskId: created.taskId,
      created: true,
      doc: saved,
      audioPath: destinationAudio,
    };
  } finally {
    await opened.close();
  }
}

export async function listMeetings(config: MinutesConfig): Promise<MeetingRecord[]> {
  if (!existsSync(config.dbPath)) return [];
  const opened = await openMinutesHarness(config, { readOnly: true });
  try {
    return await listMeetingRecords(opened.harness);
  } finally {
    await opened.close();
  }
}

export async function getMeeting(config: MinutesConfig, meetingId: string): Promise<MeetingRecord | undefined> {
  const meetings = await listMeetings(config);
  return meetings.find((meeting) => meeting.doc.meetingId === meetingId);
}
