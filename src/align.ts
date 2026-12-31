import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { MinutesConfig } from "./config.js";
import { UserError } from "./errors.js";
import { MeetingDocToken, type MeetingDoc } from "./durable/meeting-doc.js";
import { openMinutesHarness } from "./durable/storage.js";
import { listMeetingRecords } from "./ingest.js";
import { atomicWriteJson } from "./paths.js";
import { alignArtifacts } from "./pipeline/align.js";
import type { AlignmentResult } from "./pipeline/alignment-types.js";
import type { TranscriptionArtifact } from "./transcribe-core.js";
import { readPrepareManifest } from "./transcribe-core.js";

export const ALIGNMENT_ARTIFACT_PATH = "derived/alignment.json";

export interface AlignMeetingResult {
  meetingId: string;
  alignment: AlignmentResult;
  alignmentPath: string;
  updated: boolean;
  doc: Readonly<MeetingDoc>;
}

function isTranscriptionArtifact(value: unknown): value is TranscriptionArtifact {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.model === "string" && Array.isArray(record.chunks);
}

function loadTranscriptionArtifacts(
  meetingDir: string,
  doc: Readonly<MeetingDoc>,
): TranscriptionArtifact[] {
  const paths = new Set<string>();
  for (const entry of Object.values(doc.models)) {
    if (entry.status === "done" && entry.artifact) {
      paths.add(resolve(meetingDir, entry.artifact));
    }
  }
  if (paths.size === 0) {
    const dir = join(meetingDir, "transcriptions");
    if (existsSync(dir)) {
      for (const name of readdirSync(dir).sort()) {
        if (name.endsWith(".json") && !name.startsWith(".")) {
          paths.add(join(dir, name));
        }
      }
    }
  }

  const artifacts = new Map<string, TranscriptionArtifact>();
  for (const path of [...paths].sort()) {
    if (!existsSync(path)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    if (!isTranscriptionArtifact(parsed)) continue;
    if (!artifacts.has(parsed.model)) artifacts.set(parsed.model, parsed);
  }
  const result = [...artifacts.values()].sort((a, b) => a.model.localeCompare(b.model));
  if (result.length < 2) {
    throw new UserError(
      `Alignment requires at least 2 transcription artifacts (found ${result.length}). ` +
        `Run "minutes transcribe ${doc.meetingId}" first.`,
    );
  }
  return result;
}

function safeReadAlignment(path: string): AlignmentResult | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as AlignmentResult;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.turns)) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function docAlignmentMatches(
  doc: Readonly<MeetingDoc>,
  alignment: AlignmentResult,
  mergedWarnings: string[],
): boolean {
  if (doc.status !== "linking") return false;
  if (doc.alignment?.artifact !== ALIGNMENT_ARTIFACT_PATH) return false;
  if (doc.alignment.speakerCount !== alignment.speakerCount) return false;
  if (doc.alignment.confidence !== alignment.confidence) return false;
  if (JSON.stringify(doc.alignment.warnings) !== JSON.stringify(alignment.warnings)) {
    return false;
  }
  if (JSON.stringify(doc.warnings ?? []) !== JSON.stringify(mergedWarnings)) {
    return false;
  }
  return true;
}

async function updateMeetingDoc(
  harness: Awaited<ReturnType<typeof openMinutesHarness>>["harness"],
  conversationId: ConversationId,
  mutate: (doc: MeetingDoc) => void,
): Promise<Readonly<MeetingDoc>> {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(MeetingDocToken, conversationId);
    mutate(doc);
  }, BACKGROUND_CONTEXT);
  const saved = await harness.snapshot(MeetingDocToken, conversationId, BACKGROUND_CONTEXT);
  if (!saved) throw new Error("MeetingDoc was not persisted");
  return saved;
}

export async function alignMeeting(
  config: MinutesConfig,
  meetingId: string,
): Promise<AlignMeetingResult> {
  const opened = await openMinutesHarness(config);
  try {
    const { harness } = opened;
    const records = await listMeetingRecords(harness);
    const record = records.find((item) => item.doc.meetingId === meetingId);
    if (!record) throw new UserError(`Meeting not found: ${meetingId}`);

    const meetingDir = join(config.meetingsDir, record.doc.folder);
    const alignmentPath = join(meetingDir, ALIGNMENT_ARTIFACT_PATH);
    const artifacts = loadTranscriptionArtifacts(meetingDir, record.doc);

    let durationS = record.doc.audio.durationS;
    try {
      const manifest = readPrepareManifest(meetingDir);
      durationS = manifest.normalized.probe.durationS;
    } catch (error) {
      if (!(durationS > 0)) throw error;
    }

    const { alignment } = alignArtifacts(artifacts, {
      meetingId,
      audioSha256: record.doc.audio.sha256,
      durationS,
    });

    const serialized = `${JSON.stringify(alignment, null, 2)}\n`;
    const existingRaw = existsSync(alignmentPath) ? readFileSync(alignmentPath, "utf8") : undefined;
    let fileChanged = false;
    if (existingRaw !== serialized) {
      atomicWriteJson(alignmentPath, alignment);
      fileChanged = true;
    } else {
      const existing = safeReadAlignment(alignmentPath);
      if (!existing || existing.inputHash !== alignment.inputHash) {
        atomicWriteJson(alignmentPath, alignment);
        fileChanged = true;
      }
    }

    const mergedWarnings = Array.from(
      new Set([...(record.doc.warnings ?? []), ...alignment.warnings]),
    );
    let doc = record.doc;
    let docChanged = false;
    if (!docAlignmentMatches(doc, alignment, mergedWarnings)) {
      doc = await updateMeetingDoc(harness, record.conversationId, (draft) => {
        draft.status = "linking";
        delete draft.error;
        draft.alignment = {
          artifact: ALIGNMENT_ARTIFACT_PATH,
          speakerCount: alignment.speakerCount,
          confidence: alignment.confidence,
          warnings: alignment.warnings,
        };
        if (mergedWarnings.length > 0) draft.warnings = mergedWarnings;
        else delete draft.warnings;
      });
      docChanged = true;
    }

    return {
      meetingId,
      alignment,
      alignmentPath,
      updated: fileChanged || docChanged,
      doc,
    };
  } finally {
    await opened.close();
  }
}

export function readAlignment(meetingDir: string): AlignmentResult | undefined {
  return safeReadAlignment(join(meetingDir, ALIGNMENT_ARTIFACT_PATH));
}
