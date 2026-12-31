import type { TranscriptTurn } from "./types.js";

export type SpeakerMatchedBy = "voiceprint" | "verbal_evidence" | "both" | "none";

export interface SpeakerEvidence {
  type: string;
  [key: string]: unknown;
}

export interface SpeakerMapEntry {
  label: string;
  clusterId: string;
  personFolder: string | null;
  displayName: string | null;
  confidence: "high" | "medium" | "low";
  matchedBy: SpeakerMatchedBy;
  evidence: SpeakerEvidence[];
  voiceprintEnrolled?: { samplesAdded: number; reason: string };
}

export interface SpeakerMap {
  meetingId: string;
  speakers: SpeakerMapEntry[];
  unmatchedNames: string[];
  createdPersons: string[];
  notes: string[];
  inputHash?: string;
  mode?: "fake" | "agent";
  agentModel?: string;
}

export function validateSpeakerMap(value: unknown): { ok: boolean; errors: string[]; map?: SpeakerMap } {
  const errors: string[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, errors: ["speaker_map must be an object"] };
  }
  const record = value as Record<string, unknown>;
  if (typeof record.meetingId !== "string") errors.push("meetingId must be a string");
  if (!Array.isArray(record.speakers)) errors.push("speakers must be an array");
  if (!Array.isArray(record.unmatchedNames)) errors.push("unmatchedNames must be an array");
  if (!Array.isArray(record.createdPersons)) errors.push("createdPersons must be an array");
  if (!Array.isArray(record.notes)) errors.push("notes must be an array");
  const speakers: SpeakerMapEntry[] = [];
  if (Array.isArray(record.speakers)) {
    for (let i = 0; i < record.speakers.length; i += 1) {
      const item = record.speakers[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push(`speakers[${i}] must be an object`);
        continue;
      }
      const entry = item as Record<string, unknown>;
      if (typeof entry.label !== "string") errors.push(`speakers[${i}].label must be a string`);
      if (typeof entry.clusterId !== "string") {
        errors.push(`speakers[${i}].clusterId must be a string`);
      }
      if (entry.personFolder !== null && typeof entry.personFolder !== "string") {
        errors.push(`speakers[${i}].personFolder must be a string or null`);
      }
      if (entry.displayName !== null && typeof entry.displayName !== "string") {
        errors.push(`speakers[${i}].displayName must be a string or null`);
      }
      if (
        entry.confidence !== "high" &&
        entry.confidence !== "medium" &&
        entry.confidence !== "low"
      ) {
        errors.push(`speakers[${i}].confidence must be high|medium|low`);
      }
      if (
        entry.matchedBy !== "voiceprint" &&
        entry.matchedBy !== "verbal_evidence" &&
        entry.matchedBy !== "both" &&
        entry.matchedBy !== "none"
      ) {
        errors.push(`speakers[${i}].matchedBy must be voiceprint|verbal_evidence|both|none`);
      }
      if (!Array.isArray(entry.evidence)) {
        errors.push(`speakers[${i}].evidence must be an array`);
      }
      if (errors.length === 0) {
        speakers.push({
          label: entry.label as string,
          clusterId: entry.clusterId as string,
          personFolder: entry.personFolder as string | null,
          displayName: entry.displayName as string | null,
          confidence: entry.confidence as SpeakerMapEntry["confidence"],
          matchedBy: entry.matchedBy as SpeakerMatchedBy,
          evidence: entry.evidence as SpeakerEvidence[],
          ...(entry.voiceprintEnrolled ? { voiceprintEnrolled: entry.voiceprintEnrolled as SpeakerMapEntry["voiceprintEnrolled"] } : {}),
        });
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    map: {
      meetingId: record.meetingId as string,
      speakers,
      unmatchedNames: (record.unmatchedNames as unknown[]).map(String),
      createdPersons: (record.createdPersons as unknown[]).map(String),
      notes: (record.notes as unknown[]).map(String),
      ...(typeof record.inputHash === "string" ? { inputHash: record.inputHash } : {}),
      ...(record.mode === "fake" || record.mode === "agent" ? { mode: record.mode } : {}),
      ...(typeof record.agentModel === "string" ? { agentModel: record.agentModel } : {}),
    },
  };
}

export function formatTimestampSeconds(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((v) => String(v).padStart(2, "0")).join(":");
}

export function parseMergedTranscriptLines(markdown: string): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  const lines = markdown.split(/\r?\n/);
  for (const line of lines) {
    const match = /^\[(\d{2}):(\d{2}):(\d{2})\]\s+\[(Person\s+\d+)\]:\s*(.*)$/.exec(line);
    if (!match) continue;
    const startS = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    turns.push({
      turnId: `line-${turns.length + 1}`,
      label: match[4]!.replace(/\s+/g, " "),
      clusterId: "",
      startS,
      endS: startS,
      text: match[5]!.trim(),
    });
  }
  return turns;
}
