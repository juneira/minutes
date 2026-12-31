import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { arr, bool, num, obj, oneOf, opt, str, nullable } from "@earendil-works/pi-schema";
import type { JsonValue } from "@earendil-works/chord/json";
import type { MinutesConfig } from "../config.js";
import { UserError } from "../errors.js";
import {
  ensurePerson,
  findPersonByNormalizedName,
  getPerson,
  listPersons,
  normalizePersonFolderName,
  normalizePersonMatchKey,
} from "../persons/persons.js";
import { enrollCluster } from "../persons/enroll.js";
import { atomicWriteJson } from "../paths.js";
import {
  cutClipForMeeting,
  transcribeClipForMeeting,
  type ClipInfo,
} from "../speakers/clips.js";
import { parseMergedTranscriptLines } from "../speakers/speaker-map.js";
import type { SpeakerEvidence, SpeakerMap } from "../speakers/speaker-map.js";
import type { FetchLike } from "../stt/openrouter-stt.js";

export const IDENTIFY_PROMPT_VERSION = "identify.v1";
export const SPEAKER_MAP_PATH = "speaker_map.json";

export interface IdentifyClusterInfo {
  clusterId: string;
  label: string;
  startS: number;
  endS: number;
  durationS: number;
  turnCount: number;
  turnIds: string[];
  confidence: string;
  match?: {
    personFolder: string | null;
    score: number;
    margin: number;
    decision: "auto" | "gray" | "none";
  };
}

export interface IdentifyAgentDependencies {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  transcribeTimeoutMs?: number;
  transcribeBackoffBaseMs?: number;
}

export interface IdentifyAgentState {
  config: MinutesConfig;
  meetingId: string;
  meetingDir: string;
  speakerMapPath: string;
  durationS: number;
  normalizedAudioPath: string;
  mergedTranscript: string;
  clusters: IdentifyClusterInfo[];
  galleryMatchFile?: {
    model?: string;
    dim?: number;
    thresholds?: { high?: number; gray?: number; margin?: number };
  };
  createdPersons: string[];
  enrolled: { personFolder: string; clusterId: string; samplesAdded: number }[];
  notes: string[];
  savedMap?: SpeakerMap;
  dependencies?: IdentifyAgentDependencies;
}

export function loadIdentifyPrompt(): string {
  const promptPath = fileURLToPath(new URL("../prompts/identify.v1.md", import.meta.url));
  return readFileSync(promptPath, "utf8");
}

function evidenceSchema() {
  return obj({ type: str() }, { open: true });
}

const speakerEntrySchema = obj({
  label: str(),
  clusterId: str(),
  personFolder: nullable(str()),
  displayName: nullable(str()),
  confidence: oneOf(["high", "medium", "low"]),
  matchedBy: oneOf(["voiceprint", "verbal_evidence", "both", "none"]),
  evidence: arr(evidenceSchema()),
  voiceprintEnrolled: opt(
    obj({
      samplesAdded: num(),
      reason: str(),
    }),
  ),
});

const saveSpeakerMapParameters = obj({
  speakers: arr(speakerEntrySchema, { minItems: 1 }),
  unmatchedNames: opt(arr(str())),
  notes: opt(arr(str())),
});

const searchTranscriptParameters = obj({
  query: opt(str()),
  speaker: opt(str()),
  fromS: opt(num()),
  toS: opt(num()),
});

const cutClipParameters = obj({
  startS: num(),
  endS: num(),
  padS: opt(num()),
});

const transcribeClipParameters = obj({
  clipId: str(),
  model: opt(str()),
  language: opt(str()),
  keyterms: opt(arr(str())),
});

const createPersonParameters = obj({
  displayName: str(),
  aliases: opt(arr(str())),
  evidence: arr(evidenceSchema(), { minItems: 1 }),
});

const enrollVoiceprintParameters = obj({
  personFolder: str(),
  clusterId: str(),
  turnIds: opt(arr(str())),
});

function displayNameWordCount(displayName: string): number {
  const normalized = normalizePersonFolderName(displayName);
  return normalized ? normalized.split("_").filter(Boolean).length : 0;
}

function hasStrongEvidence(evidence: unknown[]): boolean {
  return evidence.some((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    return (
      typeof record.type === "string" &&
      typeof record.quote === "string" &&
      record.quote.trim().length > 0
    );
  });
}

function sanitizeEvidence(value: unknown): SpeakerEvidence[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    .map((item) => ({ ...item } as SpeakerEvidence));
}

export function createIdentifyExtension(state: IdentifyAgentState) {
  const getSpeakerClusters = defineTool({
    name: "get_speaker_clusters",
    description:
      "Return the meeting speaker clusters with gallery match results (no vectors).",
    parameters: obj({}),
    replay: "safe",
    async execute() {
      const payload = state.clusters.map((cluster) => ({
        clusterId: cluster.clusterId,
        label: cluster.label,
        startS: cluster.startS,
        endS: cluster.endS,
        durationS: cluster.durationS,
        turnCount: cluster.turnCount,
        turnIds: cluster.turnIds,
        confidence: cluster.confidence,
        galleryMatch: cluster.match ?? null,
      }));
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({
              meetingId: state.meetingId,
              clusters: payload,
            }),
          },
        ],
      };
    },
  });

  const listPersonsTool = defineTool({
    name: "list_persons",
    description: "List people in persons/ with displayName, aliases and voiceprint status.",
    parameters: obj({ query: opt(str()) }),
    replay: "safe",
    async execute(args) {
      const people = listPersons(state.config);
      const query = args.query ? normalizePersonMatchKey(args.query) : "";
      const filtered = query
        ? people.filter((person) => {
            const keys = [
              normalizePersonMatchKey(person.folder),
              normalizePersonMatchKey(person.displayName),
              ...person.aliases.map((alias) => normalizePersonMatchKey(alias)),
            ];
            return keys.some((key) => key.includes(query));
          })
        : people;
      const payload = filtered.map((person) => ({
        folder: person.folder,
        displayName: person.displayName,
        aliases: person.aliases,
        hasVoiceprints: person.hasVoiceprints,
        voiceprintCount: person.voiceprintCount,
      }));
      return {
        output: [{ type: "text", text: JSON.stringify({ persons: payload }) }],
      };
    },
  });

  const searchTranscript = defineTool({
    name: "search_transcript",
    description: "Search the merged transcript by text, speaker label and time range.",
    parameters: searchTranscriptParameters,
    replay: "safe",
    async execute(args) {
      const lines = parseMergedTranscriptLines(state.mergedTranscript);
      const query = args.query ? normalizePersonMatchKey(args.query) : "";
      const speakerFilter = args.speaker ? normalizePersonMatchKey(args.speaker) : "";
      const matches = lines.filter((line) => {
        if (args.fromS !== undefined && line.startS < args.fromS) return false;
        if (args.toS !== undefined && line.startS > args.toS) return false;
        if (speakerFilter && normalizePersonMatchKey(line.label) !== speakerFilter && normalizePersonMatchKey(line.label) !== normalizePersonMatchKey(speakerFilter.replace("person ", "person"))) {
          return false;
        }
        if (query && !normalizePersonMatchKey(line.text).includes(query)) return false;
        return true;
      });
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({
              matches: matches.map((line) => ({
                startS: line.startS,
                speaker: line.label,
                text: line.text,
              })),
            }),
          },
        ],
      };
    },
  });

  const cutClipTool = defineTool({
    name: "cut_clip",
    description:
      "Cut a deterministic cached audio clip around a turn (max 60 s). Returns clipId/path/startS/endS.",
    parameters: cutClipParameters,
    replay: "safe",
    async execute(args) {
      const clip = cutClipForMeeting({
        meetingId: state.meetingId,
        meetingDir: state.meetingDir,
        durationS: state.durationS,
        normalizedAudioPath: state.normalizedAudioPath,
        startS: args.startS,
        endS: args.endS,
        ...(args.padS !== undefined ? { padS: args.padS } : {}),
      });
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({
              clipId: clip.clipId,
              path: clip.path,
              startS: clip.startS,
              endS: clip.endS,
              padS: clip.padS,
            }),
          },
        ],
      };
    },
  });

  const transcribeClipTool = defineTool({
    name: "transcribe_clip",
    description:
      "Transcribe a cached clip with OpenRouter STT (default Scribe v2) and keyterms.",
    parameters: transcribeClipParameters,
    replay: "safe",
    async execute(args) {
      const result = await transcribeClipForMeeting({
        meetingId: state.meetingId,
        meetingDir: state.meetingDir,
        clipId: args.clipId,
        config: state.config,
        ...(args.model ? { model: args.model } : {}),
        ...(args.language !== undefined ? { language: args.language } : {}),
        ...(args.keyterms ? { keyterms: args.keyterms } : {}),
        ...(state.dependencies?.fetchImpl ? { fetchImpl: state.dependencies.fetchImpl } : {}),
        ...(state.dependencies?.sleep ? { sleep: state.dependencies.sleep } : {}),
        ...(state.dependencies?.transcribeTimeoutMs !== undefined
          ? { timeoutMs: state.dependencies.transcribeTimeoutMs }
          : {}),
        ...(state.dependencies?.transcribeBackoffBaseMs !== undefined
          ? { backoffBaseMs: state.dependencies.transcribeBackoffBaseMs }
          : {}),
      });
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({
              clipId: result.clipId,
              model: result.model,
              text: result.text,
              words: result.words,
              segments: result.segments,
              usage: result.usage,
              generationId: result.generationId,
              cached: result.cached,
            }),
          },
        ],
      };
    },
  });

  const createPersonTool = defineTool({
    name: "create_person",
    description:
      "Create a new person folder under persons/ with person.json (auto) from strong verbal evidence.",
    parameters: createPersonParameters,
    replay: "safe",
    async execute(args) {
      const evidence = sanitizeEvidence(args.evidence);
      if (!hasStrongEvidence(evidence)) {
        throw new Error(
          "Weak evidence: create_person requires explicit verbal evidence with a quote",
        );
      }
      const existing = findPersonByNormalizedName(state.config, args.displayName);
      if (existing) {
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({
                created: false,
                personFolder: existing.folder,
                displayName: existing.displayName,
                warning: "Existing person/alias matched; no duplicate folder created.",
              }),
            },
          ],
        };
      }
      if (displayNameWordCount(args.displayName) < 2) {
        throw new Error(
          "Weak name: automatic person creation requires a full name with at least two words",
        );
      }
      if (!state.config.autoCreatePersons) {
        throw new Error("MINUTES_AUTO_CREATE_PERSONS is disabled");
      }
      const person = ensurePerson(state.config, args.displayName, {
        createdBy: "auto",
        sourceMeetingId: state.meetingId,
        ...(args.aliases ? { aliases: args.aliases } : {}),
      });
      if (person.created && !state.createdPersons.includes(person.folder)) {
        state.createdPersons.push(person.folder);
      }
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({
              created: person.created,
              personFolder: person.folder,
              displayName: person.displayName,
              ...(person.created ? {} : { warning: "Existing person matched; reused folder." }),
            }),
          },
        ],
      };
    },
  });

  const enrollVoiceprintTool = defineTool({
    name: "enroll_voiceprint",
    description:
      "Enroll clean voice samples from a meeting cluster into persons/<personFolder>/voiceprints.json.",
    parameters: enrollVoiceprintParameters,
    replay: "safe",
    structuredOutputSchema: obj({
      personFolder: str(),
      clusterId: str(),
      samplesAdded: num(),
      totalSamples: num(),
    }),
    async execute(args) {
      if (!getPerson(state.config, args.personFolder)) {
        throw new Error(`Person not found: ${args.personFolder}`);
      }
      const result = enrollCluster(state.config, {
        meetingId: state.meetingId,
        clusterId: args.clusterId,
        person: args.personFolder,
        source: "cluster_enrollment",
        ...(args.turnIds ? { turnIds: args.turnIds } : {}),
      });
      const existing = state.enrolled.find(
        (item) =>
          item.personFolder === result.personFolder && item.clusterId === result.clusterId,
      );
      if (existing) {
        existing.samplesAdded += result.samplesAdded;
      } else if (result.samplesAdded > 0 || result.totalSamples > 0) {
        state.enrolled.push({
          personFolder: result.personFolder,
          clusterId: result.clusterId,
          samplesAdded: result.samplesAdded,
        });
      }
      const structured: JsonValue = {
        personFolder: result.personFolder,
        clusterId: result.clusterId,
        samplesAdded: result.samplesAdded,
        totalSamples: result.totalSamples,
      };
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify(structured),
          },
        ],
        structuredOutput: structured,
      };
    },
  });

  const saveSpeakerMapTool = defineTool({
    name: "save_speaker_map",
    description:
      "Validate and save speaker_map.json with speaker identities, evidence, unmatched names and notes.",
    parameters: saveSpeakerMapParameters,
    replay: "safe",
    structuredOutputSchema: obj({ ok: bool(), speakers: num() }),
    async execute(args) {
      const speakers = args.speakers.map((entry) => ({
        label: entry.label,
        clusterId: entry.clusterId,
        personFolder: entry.personFolder ?? null,
        displayName: entry.displayName ?? null,
        confidence: entry.confidence,
        matchedBy: entry.matchedBy,
        evidence: sanitizeEvidence(entry.evidence),
        ...(entry.voiceprintEnrolled
          ? { voiceprintEnrolled: entry.voiceprintEnrolled }
          : {}),
      }));
      const labels = new Set<string>();
      for (const speaker of speakers) {
        if (labels.has(speaker.label)) {
          throw new Error(`Duplicate speaker label in speaker_map: ${speaker.label}`);
        }
        labels.add(speaker.label);
      }
      const map: SpeakerMap = {
        meetingId: state.meetingId,
        speakers,
        unmatchedNames: args.unmatchedNames ?? [],
        createdPersons: [...state.createdPersons],
        notes: [...state.notes, ...(args.notes ?? [])],
      };
      state.savedMap = map;
      atomicWriteJson(state.speakerMapPath, map);
      const structured: JsonValue = { ok: true, speakers: speakers.length };
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify(structured),
          },
        ],
        structuredOutput: structured,
      };
    },
  });

  const prompt = loadIdentifyPrompt();
  return defineExtension({
    name: "minutes.identify",
    sections: [section("identify_prompt", () => prompt)],
    tools: [
      getSpeakerClusters,
      listPersonsTool,
      searchTranscript,
      cutClipTool,
      transcribeClipTool,
      createPersonTool,
      enrollVoiceprintTool,
      saveSpeakerMapTool,
    ],
  });
}

export function clusterLabelToNumber(label: string): number | undefined {
  const match = /^Person\s+(\d+)$/.exec(label.trim());
  return match ? Number(match[1]) : undefined;
}

export function clipIdFromEvidence(evidence: SpeakerEvidence[]): string | undefined {
  for (const item of evidence) {
    if (typeof item.clipId === "string" && item.clipId) return item.clipId;
  }
  return undefined;
}

export function speakerMapFilePath(meetingDir: string): string {
  return join(meetingDir, SPEAKER_MAP_PATH);
}

export function readSpeakerMapFile(meetingDir: string): SpeakerMap | undefined {
  const path = speakerMapFilePath(meetingDir);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SpeakerMap;
  } catch {
    return undefined;
  }
}

export function clipInfoFromPath(meetingDir: string, path: string): string | undefined {
  void meetingDir;
  return path;
}

export type { ClipInfo };
