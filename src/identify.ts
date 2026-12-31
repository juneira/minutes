import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { UsageDoc, type ConversationId, type TaskId } from "@earendil-works/pi-durable";
import {
  createIdentifyExtension,
  IDENTIFY_PROMPT_VERSION,
  readSpeakerMapFile,
  SPEAKER_MAP_PATH,
  speakerMapFilePath,
  type IdentifyAgentState,
  type IdentifyClusterInfo,
} from "./agents/identify.js";
import { createOpenRouterModels, validateOpenRouterChatModel } from "./agents/models.js";
import { embeddingModelKey, type MinutesConfig } from "./config.js";
import { UserError } from "./errors.js";
import { MeetingDocToken, type MeetingDoc } from "./durable/meeting-doc.js";
import { openMinutesHarness } from "./durable/storage.js";
import { listMeetingRecords } from "./ingest.js";
import { readAlignment } from "./align.js";
import { atomicWriteJson } from "./paths.js";
import { enrollCluster } from "./persons/enroll.js";
import {
  ensurePerson,
  findPersonByNormalizedName,
  getPerson,
} from "./persons/persons.js";
import {
  readVoiceprintsFile,
  voiceprintsPath,
} from "./persons/voiceprints.js";
import { deterministicClipId, cutClipForMeeting } from "./speakers/clips.js";
import {
  parseMergedTranscriptLines,
  validateSpeakerMap,
  type SpeakerEvidence,
  type SpeakerMap,
  type SpeakerMapEntry,
  type SpeakerMatchedBy,
} from "./speakers/speaker-map.js";
import { readPrepareManifest } from "./transcribe-core.js";
import { clusterEmbeddings } from "./voice/cluster.js";
import {
  loadGallery,
  matchClusterToGallery,
  type GalleryPerson,
} from "./voice/gallery.js";
import { cosineSimilarity, l2Normalize, weightedCentroid } from "./voice/math.js";

export const MERGED_TRANSCRIPT_PATH = "transcript.merged.md";
export const MERGE_REPORT_PATH = "merge_report.json";

export interface IdentifyMeetingOptions {
  fake?: boolean;
  now?: Date;
  sttFetchImpl?: import("./stt/openrouter-stt.js").FetchLike;
  sttSleep?: (ms: number) => Promise<void>;
}

export interface IdentifyMeetingResult {
  meetingId: string;
  status: "replacing" | "needs_review";
  mode: "fake" | "agent";
  speakerMap: SpeakerMap;
  speakerMapPath: string;
  updated: boolean;
  warnings: string[];
  doc: Readonly<MeetingDoc>;
}

interface EmbeddingsFileShape {
  model?: string;
  dim?: number;
  mode?: string;
  embeddings?: Array<{
    turnId: string;
    startS: number;
    endS: number;
    vector: number[];
    quality: number;
    model: string;
    dim: number;
  }>;
}

interface GalleryMatchFileShape {
  model?: string;
  dim?: number;
  thresholds?: { high?: number; gray?: number; margin?: number };
  clusters?: Array<{
    clusterId: string;
    personFolder: string | null;
    score: number;
    margin: number;
    decision: "auto" | "gray" | "none";
  }>;
}

interface ClustersFileShape {
  clusters?: IdentifyClusterInfo[];
}

interface AlignmentFileShape {
  inputHash: string;
  turns: Array<{
    turnId: string;
    startS: number;
    endS: number;
    clusterId?: string;
    localLabels: Record<string, string>;
  }>;
}

interface LoadedContext {
  meetingDir: string;
  durationS: number;
  normalizedAudioPath: string;
  alignment: AlignmentFileShape;
  clusters: IdentifyClusterInfo[];
  galleryMatch?: GalleryMatchFileShape;
  mergedTranscript: string;
  embeddings: NonNullable<EmbeddingsFileShape["embeddings"]>;
  embeddingsModel: string;
  embeddingsDim: number;
}

function safeReadJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeJsonIfChanged(path: string, value: unknown): boolean {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  let existing: string | undefined;
  try {
    existing = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  } catch {
    existing = undefined;
  }
  if (existing === serialized) return false;
  atomicWriteJson(path, value);
  return true;
}

function loadMeetingContext(
  config: MinutesConfig,
  meetingId: string,
  meetingDir: string,
): LoadedContext {
  const alignment = safeReadJson<AlignmentFileShape>(
    join(meetingDir, "derived", "alignment.json"),
  );
  if (!alignment) {
    throw new UserError(
      `Alignment not found for meeting ${meetingId}; run "minutes align ${meetingId}" first.`,
    );
  }
  const clustersFile = safeReadJson<ClustersFileShape>(
    join(meetingDir, "derived", "speakers", "clusters.json"),
  );
  if (!clustersFile || !Array.isArray(clustersFile.clusters) || clustersFile.clusters.length === 0) {
    throw new UserError(
      `Clusters not found for meeting ${meetingId}; run "minutes link ${meetingId}" first.`,
    );
  }
  const galleryMatch = safeReadJson<GalleryMatchFileShape>(
    join(meetingDir, "derived", "speakers", "gallery_match.json"),
  );
  const mergedPath = join(meetingDir, MERGED_TRANSCRIPT_PATH);
  if (!existsSync(mergedPath)) {
    throw new UserError(
      `Merged transcript not found for meeting ${meetingId}; run "minutes merge ${meetingId}" first.`,
    );
  }
  const mergedTranscript = readFileSync(mergedPath, "utf8");
  const embeddingsFile = safeReadJson<EmbeddingsFileShape>(
    join(meetingDir, "derived", "speakers", "embeddings.json"),
  );
  let durationS = 0;
  let normalizedAudioPath = join(meetingDir, "derived", "audio.mp3");
  try {
    const manifest = readPrepareManifest(meetingDir);
    durationS = manifest.normalized.probe.durationS;
    normalizedAudioPath = join(meetingDir, manifest.normalized.path);
  } catch {
    // Keep defaults; clips will fail clearly if audio is missing.
  }
  const clusters = clustersFile.clusters.map((cluster) => {
    const matchFromFile = galleryMatch?.clusters?.find(
      (item) => item.clusterId === cluster.clusterId,
    );
    return {
      ...cluster,
      ...(cluster.match
        ? { match: cluster.match }
        : matchFromFile
          ? {
              match: {
                personFolder: matchFromFile.personFolder,
                score: matchFromFile.score,
                margin: matchFromFile.margin,
                decision: matchFromFile.decision,
              },
            }
          : {}),
    };
  });
  return {
    meetingDir,
    durationS,
    normalizedAudioPath,
    alignment,
    clusters,
    galleryMatch,
    mergedTranscript,
    embeddings: embeddingsFile?.embeddings ?? [],
    embeddingsModel: embeddingsFile?.model ?? embeddingModelKey(config.embeddingModel),
    embeddingsDim: embeddingsFile?.dim ?? config.embeddingDim,
  };
}

function clusterRecords(context: LoadedContext, clusterId: string) {
  const cluster = context.clusters.find((item) => item.clusterId === clusterId);
  if (!cluster) return [];
  const turnIds = new Set(cluster.turnIds);
  return context.embeddings.filter((record) => turnIds.has(record.turnId));
}

function galleryPersonFromVoiceprints(
  config: MinutesConfig,
  folder: string,
): GalleryPerson | undefined {
  const person = getPerson(config, folder);
  if (!person) return undefined;
  const file = readVoiceprintsFile(voiceprintsPath(person.path));
  if (!file) return undefined;
  const samples = file.samples.map((sample) => l2Normalize(sample.vector));
  const centroid = file.centroid
    ? l2Normalize(file.centroid)
    : weightedCentroid(
        file.samples.map((sample) => ({
          vector: sample.vector,
          weight: sample.durationS * sample.quality,
        })),
        file.dim,
      );
  return {
    personFolder: person.folder,
    displayName: person.displayName,
    model: file.model,
    dim: file.dim,
    samples,
    centroid,
  };
}

function clusterMatchVectors(context: LoadedContext, clusterId: string) {
  const records = clusterRecords(context, clusterId);
  if (records.length === 0) return undefined;
  const vectors = records.map((record) => l2Normalize(record.vector));
  const centroid = weightedCentroid(
    records.map((record) => ({
      vector: record.vector,
      weight: Math.max(0.01, record.endS - record.startS) * Math.max(0.01, record.quality),
    })),
    context.embeddingsDim,
  );
  return { centroid, vectors, records };
}

function baseAutoEntries(
  config: MinutesConfig,
  context: LoadedContext,
): Map<string, SpeakerMapEntry> {
  const entries = new Map<string, SpeakerMapEntry>();
  const model = context.galleryMatch?.model ?? embeddingModelKey(config.embeddingModel);
  const high = context.galleryMatch?.thresholds?.high ?? config.voiceprintMatchHigh;
  for (const cluster of context.clusters) {
    const match = cluster.match;
    if (match?.decision === "auto" && match.personFolder) {
      const person = getPerson(config, match.personFolder);
      if (!person) {
        entries.set(cluster.clusterId, {
          label: cluster.label,
          clusterId: cluster.clusterId,
          personFolder: null,
          displayName: null,
          confidence: "low",
          matchedBy: "none",
          evidence: [],
        });
        continue;
      }
      entries.set(cluster.clusterId, {
        label: cluster.label,
        clusterId: cluster.clusterId,
        personFolder: person.folder,
        displayName: person.displayName,
        confidence: "high",
        matchedBy: "voiceprint",
        evidence: [
          {
            type: "voiceprint_gallery",
            score: match.score,
            margin: match.margin,
            model,
            threshold: high,
            method: "gallery_match",
          },
        ],
        voiceprintEnrolled: { samplesAdded: 0, reason: "already_in_gallery" },
      });
    } else {
      entries.set(cluster.clusterId, {
        label: cluster.label,
        clusterId: cluster.clusterId,
        personFolder: null,
        displayName: null,
        confidence: "low",
        matchedBy: "none",
        evidence: [],
      });
    }
  }
  return entries;
}

function extractNamesFromText(text: string): string[] {
  const patterns = [
    /(?:meu\s+nome\s+(?:é|e)|me\s+chamo|eu\s+sou|aqui\s+(?:é|e)|quem\s+fala\s+(?:é|e))\s+([A-ZÀ-Ý][\p{L}'-]*(?:\s+(?:d[aeo]s?\s+)?[A-ZÀ-Ý][\p{L}'-]*){0,4})/giu,
    /(?:o|a)\s+([A-ZÀ-Ý][\p{L}'-]*(?:\s+[A-ZÀ-Ý][\p{L}'-]*){0,4})\s+vai\s+(?:apresentar|falar)/giu,
  ];
  const names: string[] = [];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1]?.trim().replace(/[.,;:!?]+$/g, "");
      if (name) names.push(name);
    }
  }
  return names;
}

interface FakeEvidenceCandidate {
  name: string;
  evidence: SpeakerEvidence;
}

function findTurnForLine(
  context: LoadedContext,
  clusterId: string,
  startS: number,
): { turnId: string; startS: number; endS: number } | undefined {
  const cluster = context.clusters.find((item) => item.clusterId === clusterId);
  if (!cluster) return undefined;
  const candidates = context.alignment.turns.filter(
    (turn) => cluster.turnIds.includes(turn.turnId),
  );
  return (
    candidates.find((turn) => Math.floor(turn.startS) === Math.floor(startS)) ??
    candidates.sort(
      (a, b) => Math.abs(a.startS - startS) - Math.abs(b.startS - startS),
    )[0]
  );
}

function ensureEvidenceClip(
  context: LoadedContext,
  meetingId: string,
  startS: number,
  endS: number,
): string {
  if (existsSync(context.normalizedAudioPath) && context.durationS > 0) {
    try {
      const clip = cutClipForMeeting({
        meetingId,
        meetingDir: context.meetingDir,
        durationS: context.durationS,
        normalizedAudioPath: context.normalizedAudioPath,
        startS,
        endS,
        padS: 1.5,
      });
      return clip.clipId;
    } catch {
      // Fall through to deterministic id if audio cannot be cut.
    }
  }
  return deterministicClipId(meetingId, startS, endS, 1.5);
}

function collectFakeEvidence(
  meetingId: string,
  context: LoadedContext,
): Map<string, FakeEvidenceCandidate[]> {
  const result = new Map<string, FakeEvidenceCandidate[]>();
  const clusterByLabel = new Map(context.clusters.map((c) => [c.label, c]));
  const lines = parseMergedTranscriptLines(context.mergedTranscript);
  for (const line of lines) {
    const cluster = clusterByLabel.get(line.label);
    if (!cluster) continue;
    const names = extractNamesFromText(line.text);
    if (names.length === 0) continue;
    const turn = findTurnForLine(context, cluster.clusterId, line.startS);
    const startS = turn?.startS ?? line.startS;
    const endS = turn?.endS ?? line.startS + 2;
    const clipId = ensureEvidenceClip(context, meetingId, startS, endS);
    for (const name of names) {
      const list = result.get(cluster.clusterId) ?? [];
      list.push({
        name,
        evidence: {
          type: "self_introduction",
          startS,
          endS,
          quote: line.text,
          clipId,
          method: "fake_lexical_evidence",
        },
      });
      result.set(cluster.clusterId, list);
    }
  }
  return result;
}

function rematchUnresolvedClusters(
  config: MinutesConfig,
  context: LoadedContext,
  entries: Map<string, SpeakerMapEntry>,
): string[] {
  const warnings: string[] = [];
  const model = embeddingModelKey(config.embeddingModel);
  const dim = config.embeddingDim;
  const gallery = loadGallery(config, model, dim);
  warnings.push(...gallery.warnings);
  const thresholds = {
    high: config.voiceprintMatchHigh,
    gray: config.voiceprintMatchGray,
    margin: config.voiceprintMatchMargin,
  };
  for (const cluster of context.clusters) {
    const entry = entries.get(cluster.clusterId);
    if (!entry || entry.personFolder) continue;
    const matchVectors = clusterMatchVectors(context, cluster.clusterId);
    if (!matchVectors) continue;
    const match = matchClusterToGallery(
      { centroid: matchVectors.centroid, vectors: matchVectors.vectors },
      gallery.people,
      thresholds,
    );
    if (match.decision === "auto" && match.personFolder) {
      const person = getPerson(config, match.personFolder);
      if (!person) continue;
      entry.personFolder = person.folder;
      entry.displayName = person.displayName;
      entry.confidence = "high";
      entry.matchedBy = "voiceprint";
      entry.evidence.push({
        type: "voiceprint_gallery",
        score: match.score,
        margin: match.margin,
        model,
        threshold: thresholds.high,
        method: "gallery_match_after_identify",
      });
      entry.voiceprintEnrolled = { samplesAdded: 0, reason: "already_in_gallery" };
    }
  }
  return warnings;
}

function applyIdentificationForCluster(
  config: MinutesConfig,
  meetingId: string,
  context: LoadedContext,
  cluster: IdentifyClusterInfo,
  entry: SpeakerMapEntry,
  candidates: FakeEvidenceCandidate[],
  createdPersons: string[],
  enrolled: { personFolder: string; clusterId: string; samplesAdded: number }[],
  notes: string[],
  unmatchedNames: Set<string>,
): boolean {
  if (entry.personFolder) return false; // auto voiceprint already resolved; don't touch.
  if (candidates.length === 0) return false;
  const uniqueNames = new Map<string, FakeEvidenceCandidate>();
  for (const candidate of candidates) {
    const key = candidate.name
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
    if (!uniqueNames.has(key)) uniqueNames.set(key, candidate);
  }
  if (uniqueNames.size > 1) {
    notes.push(
      `Cluster ${cluster.label}: conflicting verbal names: ${[
        ...uniqueNames.values(),
      ].map((item) => item.name).join(", ")}`,
    );
    for (const candidate of uniqueNames.values()) unmatchedNames.add(candidate.name);
    return false;
  }
  const candidate = [...uniqueNames.values()][0]!;
  const name = candidate.name;
  const normalizedWords = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  const existing = findPersonByNormalizedName(config, name);
  const matchVectors = clusterMatchVectors(context, cluster.clusterId);

  if (existing) {
    if (existing.hasVoiceprints) {
      const galleryPerson = galleryPersonFromVoiceprints(config, existing.folder);
      if (
        !galleryPerson ||
        galleryPerson.model !== embeddingModelKey(config.embeddingModel) ||
        galleryPerson.dim !== config.embeddingDim
      ) {
        notes.push(
          `Cluster ${cluster.label}: existing voiceprints for ${existing.folder} are incompatible; conflict recorded.`,
        );
        unmatchedNames.add(name);
        entry.evidence.push(candidate.evidence);
        return true;
      }
      if (!matchVectors) {
        notes.push(
          `Cluster ${cluster.label}: cannot verify homonym for ${existing.folder} (no cluster embedding).`,
        );
        unmatchedNames.add(name);
        entry.evidence.push(candidate.evidence);
        return true;
      }
      const compatibility = matchClusterToGallery(
        { centroid: matchVectors.centroid, vectors: matchVectors.vectors },
        [galleryPerson],
        {
          high: config.voiceprintMatchHigh,
          gray: config.voiceprintMatchGray,
          margin: config.voiceprintMatchMargin,
        },
      );
      if (compatibility.score < config.voiceprintMatchGray) {
        notes.push(
          `Cluster ${cluster.label}: probable homonym for ${existing.folder} ` +
            `(voice score ${compatibility.score.toFixed(3)} < ${config.voiceprintMatchGray}); sample not enrolled.`,
        );
        unmatchedNames.add(name);
        entry.evidence.push(candidate.evidence);
        return true;
      }
      const enrollment = enrollCluster(config, {
        meetingId,
        clusterId: cluster.clusterId,
        person: existing.folder,
        source: "cluster_enrollment",
      });
      if (enrollment.samplesAdded > 0) {
        enrolled.push({
          personFolder: existing.folder,
          clusterId: cluster.clusterId,
          samplesAdded: enrollment.samplesAdded,
        });
      }
      entry.personFolder = existing.folder;
      entry.displayName = existing.displayName;
      entry.confidence = "high";
      entry.matchedBy = "both";
      entry.evidence.push(candidate.evidence, {
        type: "voiceprint_gallery",
        score: compatibility.score,
        margin: compatibility.margin,
        model: embeddingModelKey(config.embeddingModel),
        threshold: config.voiceprintMatchGray,
        method: "verbal_confirmed_voiceprint",
      });
      entry.voiceprintEnrolled = {
        samplesAdded: enrollment.samplesAdded,
        reason: enrollment.samplesAdded > 0 ? "sample_added" : "already_covered",
      };
      return false;
    }
    if (!matchVectors) {
      notes.push(
        `Cluster ${cluster.label}: cannot enroll ${existing.folder} without a cluster embedding.`,
      );
      unmatchedNames.add(name);
      entry.evidence.push(candidate.evidence);
      return true;
    }
    const enrollment = enrollCluster(config, {
      meetingId,
      clusterId: cluster.clusterId,
      person: existing.folder,
      source: "cluster_enrollment",
    });
    if (enrollment.samplesAdded > 0) {
      enrolled.push({
        personFolder: existing.folder,
        clusterId: cluster.clusterId,
        samplesAdded: enrollment.samplesAdded,
      });
    }
    entry.personFolder = existing.folder;
    entry.displayName = existing.displayName;
    entry.confidence = "high";
    entry.matchedBy = "verbal_evidence";
    entry.evidence.push(candidate.evidence);
    entry.voiceprintEnrolled = {
      samplesAdded: enrollment.samplesAdded,
      reason: "existing_without_voiceprint",
    };
    return false;
  }

  if (normalizedWords.length < 2) {
    notes.push(
      `Cluster ${cluster.label}: weak verbal evidence (single name "${name}"); person not created.`,
    );
    unmatchedNames.add(name);
    entry.evidence.push(candidate.evidence);
    return true;
  }
  if (!config.autoCreatePersons) {
    notes.push(
      `Cluster ${cluster.label}: auto person creation disabled; "${name}" not created.`,
    );
    unmatchedNames.add(name);
    entry.evidence.push(candidate.evidence);
    return false;
  }
  if (!matchVectors) {
    notes.push(
      `Cluster ${cluster.label}: cannot enroll new person "${name}" without a cluster embedding.`,
    );
    unmatchedNames.add(name);
    entry.evidence.push(candidate.evidence);
    return true;
  }
  const person = ensurePerson(config, name, {
    createdBy: "auto",
    sourceMeetingId: meetingId,
  });
  if (person.created && !createdPersons.includes(person.folder)) {
    createdPersons.push(person.folder);
  }
  const enrollment = enrollCluster(config, {
    meetingId,
    clusterId: cluster.clusterId,
    person: person.folder,
    source: "cluster_enrollment",
  });
  if (enrollment.samplesAdded > 0) {
    enrolled.push({
      personFolder: person.folder,
      clusterId: cluster.clusterId,
      samplesAdded: enrollment.samplesAdded,
    });
  }
  entry.personFolder = person.folder;
  entry.displayName = person.displayName;
  entry.confidence = "high";
  entry.matchedBy = "verbal_evidence";
  entry.evidence.push(candidate.evidence);
  entry.voiceprintEnrolled = {
    samplesAdded: enrollment.samplesAdded,
    reason: "new_person",
  };
  return false;
}

function computeIdentifyInputHash(input: {
  alignmentInputHash: string;
  clusters: IdentifyClusterInfo[];
  mergedTranscript: string;
  mode: "fake" | "agent";
  agentModel: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        alignmentInputHash: input.alignmentInputHash,
        clusters: input.clusters.map((cluster) => ({
          clusterId: cluster.clusterId,
          label: cluster.label,
          turnIds: cluster.turnIds,
        })),
        mergedTranscript: input.mergedTranscript,
        mode: input.mode,
        agentModel: input.agentModel,
        promptVersion: IDENTIFY_PROMPT_VERSION,
      }),
    )
    .digest("hex");
}

function mergeSttAndAgentCosts(
  config: MinutesConfig,
  doc: Readonly<MeetingDoc>,
  meetingDir: string,
  identifyAgentCost: number,
): number {
  const sttCost = Object.values(doc.models).reduce(
    (sum, entry) => sum + (entry.usage?.costUsd ?? 0),
    0,
  );
  const mergeReport = safeReadJson<{ agentUsage?: { costUsd?: number } }>(
    join(meetingDir, MERGE_REPORT_PATH),
  );
  const mergeCost = mergeReport?.agentUsage?.costUsd ?? 0;
  void config;
  return sttCost + mergeCost + identifyAgentCost;
}

export async function identifyMeeting(
  config: MinutesConfig,
  meetingId: string,
  options: IdentifyMeetingOptions = {},
): Promise<IdentifyMeetingResult> {
  const fake = options.fake ?? false;
  const warnings: string[] = [];
  const agentState: IdentifyAgentState = {
    config,
    meetingId,
    meetingDir: "",
    speakerMapPath: "",
    durationS: 0,
    normalizedAudioPath: "",
    mergedTranscript: "",
    clusters: [],
    createdPersons: [],
    enrolled: [],
    notes: [],
    ...(options.sttFetchImpl || options.sttSleep
      ? {
          dependencies: {
            ...(options.sttFetchImpl ? { fetchImpl: options.sttFetchImpl } : {}),
            ...(options.sttSleep ? { sleep: options.sttSleep } : {}),
          },
        }
      : {}),
  };
  const models = !fake ? createOpenRouterModels(config.openrouterApiKey) : undefined;
  const opened = await openMinutesHarness(config, {
    extensions: [createIdentifyExtension(agentState)],
    ...(models ? { models } : {}),
  });
  try {
    const { harness } = opened;
    const records = await listMeetingRecords(harness);
    const record = records.find((item) => item.doc.meetingId === meetingId);
    if (!record) throw new UserError(`Meeting not found: ${meetingId}`);
    const meetingDir = join(config.meetingsDir, record.doc.folder);
    const context = loadMeetingContext(config, meetingId, meetingDir);
    const agentModel = !fake ? config.chatModelIdentify.trim() : "";
    const mode: "fake" | "agent" = fake ? "fake" : "agent";
    const inputHash = computeIdentifyInputHash({
      alignmentInputHash: context.alignment.inputHash,
      clusters: context.clusters,
      mergedTranscript: context.mergedTranscript,
      mode,
      agentModel,
    });
    const speakerMapPath = join(meetingDir, SPEAKER_MAP_PATH);

    // Populate state for tools.
    agentState.meetingDir = meetingDir;
    agentState.speakerMapPath = speakerMapPath;
    agentState.durationS = context.durationS;
    agentState.normalizedAudioPath = context.normalizedAudioPath;
    agentState.mergedTranscript = context.mergedTranscript;
    agentState.clusters = context.clusters;
    agentState.galleryMatchFile = context.galleryMatch;

    const existingMapRaw = readSpeakerMapFile(meetingDir);
    const existingValidation = existingMapRaw ? validateSpeakerMap(existingMapRaw) : undefined;
    if (
      existingValidation?.ok &&
      existingValidation.map &&
      existingValidation.map.inputHash === inputHash
    ) {
      const map = existingValidation.map;
      const entries = map.speakers;
      const identified = entries.filter((entry) => entry.personFolder !== null).length;
      const speakerMapData: NonNullable<MeetingDoc["speakerMap"]> = {
        path: SPEAKER_MAP_PATH,
        identified,
        unmatchedNames: map.unmatchedNames,
        enrolled: record.doc.speakerMap?.enrolled ?? [],
        createdPersons: map.createdPersons,
        unidentified: entries.length - identified,
      };
      let doc = record.doc;
      const docNeedsUpdate =
        JSON.stringify(record.doc.speakerMap ?? null) !== JSON.stringify(speakerMapData);
      if (docNeedsUpdate) {
        await harness.commit(async (tx) => {
          const draft = await tx.doc(MeetingDocToken, record.conversationId);
          draft.speakerMap = speakerMapData;
        }, BACKGROUND_CONTEXT);
        const saved = await harness.snapshot(
          MeetingDocToken,
          record.conversationId,
          BACKGROUND_CONTEXT,
        );
        if (saved) doc = saved;
      }
      return {
        meetingId,
        status: record.doc.status === "needs_review" ? "needs_review" : "replacing",
        mode: map.mode ?? mode,
        speakerMap: map,
        speakerMapPath,
        updated: docNeedsUpdate,
        warnings: [],
        doc,
      };
    }

    const entries = baseAutoEntries(config, context);
    const createdPersons: string[] = [];
    const enrolled: { personFolder: string; clusterId: string; samplesAdded: number }[] = [];
    const notes: string[] = [];
    const unmatchedNames = new Set<string>();
    let conflicts = 0;
    let agentConversationId: number | undefined;
    let identifyAgentCost = 0;

    if (fake) {
      const evidenceByCluster = collectFakeEvidence(meetingId, context);
      for (const cluster of context.clusters) {
        const entry = entries.get(cluster.clusterId)!;
        const candidates = evidenceByCluster.get(cluster.clusterId) ?? [];
        if (
          applyIdentificationForCluster(
            config,
            meetingId,
            context,
            cluster,
            entry,
            candidates,
            createdPersons,
            enrolled,
            notes,
            unmatchedNames,
          )
        ) {
          conflicts += 1;
        }
      }
    } else {
      if (!agentModel) {
        throw new UserError(
          "MINUTES_CHAT_MODEL_IDENTIFY is not set; configure it in .env or environment (or use --fake).",
        );
      }
      const validation = validateOpenRouterChatModel(agentModel);
      if (!validation.ok) {
        throw new UserError(`Invalid MINUTES_CHAT_MODEL_IDENTIFY: ${validation.reason}`);
      }
      if (!config.openrouterApiKey) {
        throw new UserError(
          "OPENROUTER_API_KEY is not set; configure it in .env or environment (or use --fake).",
        );
      }
      const unresolved = context.clusters.filter(
        (cluster) => entries.get(cluster.clusterId)?.personFolder === null,
      );
      if (unresolved.length > 0) {
        const ownership =
          record.doc.pipelineTaskId !== undefined
            ? ({ kind: "task", taskId: record.doc.pipelineTaskId as TaskId } as const)
            : ({ kind: "ownerless" } as const);
        const conversation = await harness.createConversation(
          {
            ownership,
            agent: {
              model: { provider: "openrouter", modelId: agentModel },
              maxTurns: 16,
            },
          },
          BACKGROUND_CONTEXT,
        );
        agentConversationId = conversation.id;
        const prompt = [
          `Reunião: ${meetingId}`,
          `Clusters: ${context.clusters
            .map((cluster) => `${cluster.label} (${cluster.clusterId}) match=${cluster.match?.decision ?? "none"}`)
            .join("; ")}`,
          "Identifique apenas clusters gray/none usando evidência verbal explícita e as ferramentas; salve o speaker_map no final.",
        ].join("\n");
        const submission = await conversation.submit(
          {
            type: "input",
            content: prompt,
            requestId: `identify:${meetingId}`,
          },
          BACKGROUND_CONTEXT,
        );
        await submission.wait(BACKGROUND_CONTEXT);
        const usage = await harness.snapshot(
          UsageDoc,
          conversation.id as ConversationId,
          BACKGROUND_CONTEXT,
        );
        if (usage) {
          let total = 0;
          for (const value of Object.values(usage.models)) {
            if (!value || typeof value !== "object") continue;
            const cost = (value as { cost?: { total?: unknown } }).cost;
            if (cost && typeof cost.total === "number") total += cost.total;
          }
          identifyAgentCost = Math.round(total * 1e8) / 1e8;
        }
      }
      const savedRaw = agentState.savedMap ?? readSpeakerMapFile(meetingDir);
      const savedValidation = savedRaw ? validateSpeakerMap(savedRaw) : undefined;
      if (savedValidation?.ok && savedValidation.map) {
        for (const entry of savedValidation.map.speakers) {
          const existingEntry = entries.get(entry.clusterId);
          if (!existingEntry) continue;
          if (existingEntry.personFolder) continue; // preserve auto voiceprint entries.
          existingEntry.personFolder = entry.personFolder;
          existingEntry.displayName = entry.displayName;
          existingEntry.confidence = entry.confidence;
          existingEntry.matchedBy = entry.matchedBy;
          existingEntry.evidence = entry.evidence;
          if (entry.voiceprintEnrolled) existingEntry.voiceprintEnrolled = entry.voiceprintEnrolled;
        }
        for (const name of savedValidation.map.unmatchedNames) unmatchedNames.add(name);
        for (const person of savedValidation.map.createdPersons) {
          if (!createdPersons.includes(person)) createdPersons.push(person);
        }
        for (const note of savedValidation.map.notes) notes.push(note);
      } else if (unresolved.length > 0) {
        warnings.push(
          "Identify agent did not save a valid speaker_map; unresolved clusters kept without names.",
        );
      }
      for (const person of agentState.createdPersons) {
        if (!createdPersons.includes(person)) createdPersons.push(person);
      }
      for (const item of agentState.enrolled) {
        if (
          !enrolled.some(
            (existing) =>
              existing.personFolder === item.personFolder &&
              existing.clusterId === item.clusterId,
          )
        ) {
          enrolled.push(item);
        } else if (item.samplesAdded > 0) {
          const existing = enrolled.find(
            (entry) =>
              entry.personFolder === item.personFolder &&
              entry.clusterId === item.clusterId,
          )!;
          existing.samplesAdded += item.samplesAdded;
        }
      }
      // Apply agent creation/enrollment results to the map entries if agent saved entries without
      // updating fields directly (e.g., save_speaker_map called before/after tools).
      for (const entry of entries.values()) {
        if (entry.personFolder && !getPerson(config, entry.personFolder)) {
          entry.personFolder = null;
          entry.displayName = null;
          entry.confidence = "low";
          entry.matchedBy = "none";
        }
      }
    }

    const rematchWarnings = rematchUnresolvedClusters(config, context, entries);
    warnings.push(...rematchWarnings);

    const orderedSpeakers: SpeakerMapEntry[] = context.clusters.map(
      (cluster) => entries.get(cluster.clusterId)!,
    );
    const enr = agentState.enrolled.length > 0 ? agentState.enrolled : enrolled;
    for (const item of enr) {
      const entry = orderedSpeakers.find((speaker) => speaker.clusterId === item.clusterId);
      if (entry && entry.personFolder === item.personFolder) {
        entry.voiceprintEnrolled = {
          samplesAdded: item.samplesAdded,
          reason:
            createdPersons.includes(item.personFolder) ? "new_person" : "sample_added",
        };
      }
    }
    const map: SpeakerMap = {
      meetingId,
      speakers: orderedSpeakers,
      unmatchedNames: [...unmatchedNames].sort(),
      createdPersons: [...new Set(createdPersons)],
      notes: [...notes, ...warnings],
      inputHash,
      mode,
      ...(agentModel ? { agentModel } : {}),
    };
    const validation = validateSpeakerMap(map);
    if (!validation.ok) {
      throw new Error(`Generated invalid speaker_map: ${validation.errors.join("; ")}`);
    }
    const mapChanged = writeJsonIfChanged(speakerMapPath, map);

    const identified = orderedSpeakers.filter((entry) => entry.personFolder !== null).length;
    const unresolvedCount = orderedSpeakers.length - identified;
    const status: "replacing" | "needs_review" =
      conflicts > 0 ? "needs_review" : "replacing";
    const speakerMapData: NonNullable<MeetingDoc["speakerMap"]> = {
      path: SPEAKER_MAP_PATH,
      ...(agentConversationId !== undefined ? { agentConversationId } : {}),
      identified,
      unmatchedNames: map.unmatchedNames,
      enrolled: enr,
      createdPersons: map.createdPersons,
      unidentified: unresolvedCount,
    };
    const totalCost = mergeSttAndAgentCosts(config, record.doc, meetingDir, identifyAgentCost);
    const docNeedsUpdate =
      record.doc.status !== status ||
      JSON.stringify(record.doc.speakerMap ?? null) !== JSON.stringify(speakerMapData) ||
      Math.abs(record.doc.costUsd - totalCost) > 1e-9 ||
      record.doc.error !== undefined;
    let doc = record.doc;
    if (docNeedsUpdate) {
      await harness.commit(async (tx) => {
        const draft = await tx.doc(MeetingDocToken, record.conversationId);
        draft.status = status;
        delete draft.error;
        draft.speakerMap = speakerMapData;
        draft.costUsd = totalCost;
      }, BACKGROUND_CONTEXT);
      const saved = await harness.snapshot(
        MeetingDocToken,
        record.conversationId,
        BACKGROUND_CONTEXT,
      );
      if (saved) doc = saved;
    }

    return {
      meetingId,
      status,
      mode,
      speakerMap: map,
      speakerMapPath,
      updated: mapChanged || docNeedsUpdate,
      warnings,
      doc,
    };
  } finally {
    await opened.close();
  }
}

export interface SetSpeakerOptions {
  noEnroll?: boolean;
}

export interface SetSpeakerResult {
  meetingId: string;
  label: string;
  clusterId: string;
  personFolder: string;
  displayName: string;
  samplesAdded: number;
  totalSamples: number;
  speakerMap: SpeakerMap;
}

export async function setSpeakerInMeeting(
  config: MinutesConfig,
  meetingId: string,
  labelOrCluster: string,
  personInput: string,
  options: SetSpeakerOptions = {},
): Promise<SetSpeakerResult> {
  const opened = await openMinutesHarness(config);
  try {
    const records = await listMeetingRecords(opened.harness);
    const record = records.find((item) => item.doc.meetingId === meetingId);
    if (!record) throw new UserError(`Meeting not found: ${meetingId}`);
    const meetingDir = join(config.meetingsDir, record.doc.folder);
    const raw = readSpeakerMapFile(meetingDir);
    if (!raw) {
      throw new UserError(
        `Speaker map not found for meeting ${meetingId}; run "minutes identify ${meetingId}" first.`,
      );
    }
    const validation = validateSpeakerMap(raw);
    if (!validation.ok || !validation.map) {
      throw new UserError(`Invalid speaker_map.json: ${validation.errors.join("; ")}`);
    }
    const map = validation.map;
    const normalizedLabel = labelOrCluster.trim().replace(/\s+/g, " ");
    const entry = map.speakers.find(
      (speaker) =>
        speaker.label.replace(/\s+/g, " ") === normalizedLabel ||
        speaker.clusterId === normalizedLabel,
    );
    if (!entry) {
      throw new UserError(`Speaker not found in speaker_map: ${labelOrCluster}`);
    }
    const person = ensurePerson(config, personInput, { createdBy: "manual" });
    let samplesAdded = 0;
    let totalSamples = 0;
    if (!options.noEnroll) {
      const enrollment = enrollCluster(config, {
        meetingId,
        clusterId: entry.clusterId,
        person: person.folder,
        source: "manual",
      });
      samplesAdded = enrollment.samplesAdded;
      totalSamples = enrollment.totalSamples;
    } else {
      const vp = readVoiceprintsFile(voiceprintsPath(person.path));
      totalSamples = vp?.samples.length ?? 0;
    }
    entry.personFolder = person.folder;
    entry.displayName = person.displayName;
    entry.confidence = "high";
    entry.matchedBy = "verbal_evidence";
    entry.evidence.push({
      type: "human_review",
      method: "speakers_set",
      quote: `Revisão humana: ${normalizedLabel} -> ${person.folder}`,
    });
    if (!options.noEnroll) {
      entry.voiceprintEnrolled = {
        samplesAdded,
        reason: samplesAdded > 0 ? "manual_enrollment" : "already_covered",
      };
    }
    const notes = [
      ...map.notes,
      `Human review set ${entry.label} (${entry.clusterId}) -> ${person.folder}.`,
    ];
    const updatedMap: SpeakerMap = {
      ...map,
      speakers: map.speakers,
      notes,
      // Invalidate inputHash so a later identify run can re-evaluate if needed.
      inputHash: undefined,
    };
    if (updatedMap.inputHash === undefined) delete updatedMap.inputHash;
    atomicWriteJson(speakerMapFilePath(meetingDir), updatedMap);

    const identified = updatedMap.speakers.filter((item) => item.personFolder !== null).length;
    const speakerMapData: NonNullable<MeetingDoc["speakerMap"]> = {
      ...(record.doc.speakerMap ?? {
        path: SPEAKER_MAP_PATH,
        identified: 0,
        unmatchedNames: updatedMap.unmatchedNames,
        enrolled: [],
        createdPersons: updatedMap.createdPersons,
        unidentified: 0,
      }),
      path: SPEAKER_MAP_PATH,
      identified,
      unidentified: updatedMap.speakers.length - identified,
      unmatchedNames: updatedMap.unmatchedNames,
      createdPersons: updatedMap.createdPersons,
      enrolled: [
        ...(record.doc.speakerMap?.enrolled ?? []),
        ...(samplesAdded > 0
          ? [{ personFolder: person.folder, clusterId: entry.clusterId, samplesAdded }]
          : []),
      ],
    };
    await opened.harness.commit(async (tx) => {
      const draft = await tx.doc(MeetingDocToken, record.conversationId);
      draft.status = "replacing";
      draft.speakerMap = speakerMapData;
    }, BACKGROUND_CONTEXT);
    return {
      meetingId,
      label: entry.label,
      clusterId: entry.clusterId,
      personFolder: person.folder,
      displayName: person.displayName,
      samplesAdded,
      totalSamples,
      speakerMap: updatedMap,
    };
  } finally {
    await opened.close();
  }
}
