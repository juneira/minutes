import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { embeddingModelKey, type MinutesConfig } from "./config.js";
import { UserError } from "./errors.js";
import { alignMeeting, readAlignment } from "./align.js";
import { MeetingDocToken, type MeetingDoc } from "./durable/meeting-doc.js";
import { openMinutesHarness } from "./durable/storage.js";
import { listMeetingRecords } from "./ingest.js";
import { atomicWriteJson } from "./paths.js";
import { alignmentModelAlias, type AlignmentResult } from "./pipeline/alignment-types.js";
import { readPrepareManifest } from "./transcribe-core.js";
import {
  clusterEmbeddings,
  clusterTurnsFallback,
  type ClusterEmbeddingsResult,
  type ClusterInfo,
} from "./voice/cluster.js";
import {
  createOnnxEmbeddingProvider,
  computeTurnEmbeddings,
  EMBEDDINGS_VERSION,
  type EmbeddingProvider,
  type EmbeddingsFile,
} from "./voice/embeddings.js";
import {
  loadGallery,
  matchClusterToGallery,
  type GalleryCandidate,
  type GalleryMatch,
  type GalleryThresholds,
} from "./voice/gallery.js";
import { cosineSimilarity, roundNumber, weightedCentroid } from "./voice/math.js";

export const EMBEDDINGS_PATH = "derived/speakers/embeddings.json";
export const CLUSTERS_PATH = "derived/speakers/clusters.json";
export const GALLERY_MATCH_PATH = "derived/speakers/gallery_match.json";

export interface LinkMeetingOptions {
  force?: boolean;
  embeddingProvider?: EmbeddingProvider;
  now?: Date;
}

export interface LinkMeetingResult {
  meetingId: string;
  mode: "local-onnx" | "fallback" | "off";
  model: string;
  dim: number;
  status: "merging";
  clusters: ClusterInfo[];
  galleryMatches: GalleryMatch[];
  warnings: string[];
  updated: boolean;
  doc: Readonly<MeetingDoc>;
}

interface ClustersFile {
  version: 1;
  meetingId: string;
  audioSha256: string;
  model: string;
  dim: number;
  mode: "local-onnx" | "fallback" | "off";
  threshold: number;
  clusters: Array<Omit<ClusterInfo, "centroid">>;
  warnings: string[];
}

interface GalleryMatchFile {
  version: 1;
  meetingId: string;
  audioSha256: string;
  model: string;
  dim: number;
  mode: "local-onnx" | "fallback" | "off";
  thresholds: GalleryThresholds;
  clusters: Array<{
    clusterId: string;
    label: string;
    personFolder: string | null;
    score: number;
    margin: number;
    decision: "auto" | "gray" | "none";
    candidates: GalleryCandidate[];
  }>;
  warnings: string[];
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

function safeReadEmbeddings(
  path: string,
  expected: {
    meetingId: string;
    audioSha256: string;
    alignmentInputHash: string;
    model: string;
    dim: number;
  },
): EmbeddingsFile | undefined {
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const file = parsed as Partial<EmbeddingsFile>;
  if (file.version !== EMBEDDINGS_VERSION) return undefined;
  if (file.meetingId !== expected.meetingId) return undefined;
  if (file.audioSha256 !== expected.audioSha256) return undefined;
  if (file.alignmentInputHash !== expected.alignmentInputHash) return undefined;
  if (file.model !== expected.model || file.dim !== expected.dim) return undefined;
  if (file.mode !== "local-onnx") return undefined;
  if (!Array.isArray(file.embeddings)) return undefined;
  for (const record of file.embeddings) {
    if (!record || typeof record !== "object") return undefined;
    if (!Array.isArray(record.vector) || record.vector.length !== expected.dim) {
      return undefined;
    }
    if (!Number.isFinite(record.quality) || typeof record.turnId !== "string") {
      return undefined;
    }
  }
  return file as EmbeddingsFile;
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

function stripCentroids(clusters: readonly ClusterInfo[]): Array<Omit<ClusterInfo, "centroid">> {
  return clusters.map((cluster) => ({
    clusterId: cluster.clusterId,
    label: cluster.label,
    startS: cluster.startS,
    endS: cluster.endS,
    durationS: cluster.durationS,
    turnCount: cluster.turnCount,
    turnIds: cluster.turnIds,
    embeddingCount: cluster.embeddingCount,
    confidence: cluster.confidence,
    ...(cluster.match ? { match: cluster.match } : {}),
  }));
}

function updateAlignmentClusters(
  alignment: AlignmentResult,
  turnAssignments: Record<string, string>,
): AlignmentResult {
  const updated: AlignmentResult = {
    ...alignment,
    turns: alignment.turns.map((turn) => {
      const clusterId = turnAssignments[turn.turnId];
      if (clusterId && clusterId !== turn.clusterId) {
        return { ...turn, clusterId };
      }
      if (!clusterId) return turn;
      return turn;
    }),
  };
  return updated;
}

function mergeAutoClusters(
  clusters: ClusterInfo[],
  turnAssignments: Record<string, string>,
  threshold: number,
  warnings: string[],
): { clusters: ClusterInfo[]; detailsByCluster: Map<ClusterInfo, GalleryCandidate[]> } {
  const detailsByCluster = new Map<ClusterInfo, GalleryCandidate[]>();
  const groups = new Map<string, ClusterInfo[]>();
  for (const cluster of clusters) {
    if (cluster.match?.decision === "auto" && cluster.match.personFolder) {
      const list = groups.get(cluster.match.personFolder) ?? [];
      list.push(cluster);
      groups.set(cluster.match.personFolder, list);
    }
  }
  const removed = new Set<ClusterInfo>();
  for (const [personFolder, group] of groups) {
    if (group.length <= 1) continue;
    const first = group[0]!;
    const allSimilar = group
      .slice(1)
      .every(
        (cluster) =>
          cosineSimilarity(first.centroid, cluster.centroid) >= threshold,
      );
    if (!allSimilar) {
      warnings.push(
        `Multiple clusters matched ${personFolder} but are acoustically dissimilar; keeping both.`,
      );
      continue;
    }
    for (const other of group.slice(1)) {
      first.turnIds = [...new Set([...first.turnIds, ...other.turnIds])].sort();
      first.startS = Math.min(first.startS, other.startS);
      first.endS = Math.max(first.endS, other.endS);
      first.durationS = roundNumber(first.durationS + other.durationS);
      first.turnCount = first.turnIds.length;
      const firstWeight = Math.max(1, first.embeddingCount);
      const otherWeight = Math.max(1, other.embeddingCount);
      first.centroid = weightedCentroid(
        [
          { vector: first.centroid, weight: firstWeight },
          { vector: other.centroid, weight: otherWeight },
        ],
        first.centroid.length,
      );
      first.embeddingCount += other.embeddingCount;
      first.confidence = "high";
      for (const turnId of other.turnIds) {
        turnAssignments[turnId] = first.clusterId;
      }
      removed.add(other);
    }
  }
  const remaining = clusters.filter((cluster) => !removed.has(cluster));
  remaining.sort((a, b) => a.startS - b.startS || a.endS - b.endS);
  const oldToNew = new Map<string, string>();
  remaining.forEach((cluster, index) => {
    const newId = `c_${String(index + 1).padStart(2, "0")}`;
    oldToNew.set(cluster.clusterId, newId);
    cluster.clusterId = newId;
    cluster.label = `Person ${index + 1}`;
  });
  for (const [turnId, oldId] of Object.entries(turnAssignments)) {
    const newId = oldToNew.get(oldId);
    if (newId) turnAssignments[turnId] = newId;
  }
  return { clusters: remaining, detailsByCluster };
}

export async function linkMeeting(
  config: MinutesConfig,
  meetingId: string,
  options: LinkMeetingOptions = {},
): Promise<LinkMeetingResult> {
  const opened = await openMinutesHarness(config);
  let provider: EmbeddingProvider | undefined = options.embeddingProvider;
  let ownsProvider = false;
  try {
    const { harness } = opened;
    const records = await listMeetingRecords(harness);
    const record = records.find((item) => item.doc.meetingId === meetingId);
    if (!record) throw new UserError(`Meeting not found: ${meetingId}`);
    const meetingDir = join(config.meetingsDir, record.doc.folder);
    const alignment = readAlignment(meetingDir);
    if (!alignment) {
      throw new UserError(
        `Alignment not found for meeting ${meetingId}; run "minutes align ${meetingId}" first.`,
      );
    }
    const model = embeddingModelKey(config.embeddingModel);
    const dim = config.embeddingDim;
    const embeddingsPath = join(meetingDir, EMBEDDINGS_PATH);
    const clustersPath = join(meetingDir, CLUSTERS_PATH);
    const galleryMatchPath = join(meetingDir, GALLERY_MATCH_PATH);
    let updated = false;
    const warnings: string[] = [];
    let mode: "local-onnx" | "fallback" | "off" = "local-onnx";
    let embeddingsFile: EmbeddingsFile | undefined;
    let clusterResult: ClusterEmbeddingsResult;
    let galleryMatches: GalleryMatch[] = [];
    let detailsByCluster = new Map<ClusterInfo, GalleryCandidate[]>();
    const thresholds: GalleryThresholds = {
      high: config.voiceprintMatchHigh,
      gray: config.voiceprintMatchGray,
      margin: config.voiceprintMatchMargin,
    };

    if (config.voiceprintMode === "off") {
      mode = "off";
      warnings.push("MINUTES_VOICEPRINT_MODE=off; using overlap fallback without voiceprints.");
    } else if (provider) {
      if (provider.model !== model || provider.dim !== dim) {
        throw new UserError(
          `Embedding provider mismatch: expected ${model}/${dim}, got ${provider.model}/${provider.dim}`,
        );
      }
    } else if (!existsSync(config.embeddingModelPath)) {
      mode = "fallback";
      warnings.push(
        `Embedding model not found at ${config.embeddingModelPath}; falling back to voiceprint mode off (gallery preserved).`,
      );
    }

    if (mode === "local-onnx") {
      const turns = alignment.turns.map((turn) => ({
        turnId: turn.turnId,
        startS: turn.startS,
        endS: turn.endS,
        localLabels: turn.localLabels,
      }));
      let cached: EmbeddingsFile | undefined;
      if (!options.force) {
        cached = safeReadEmbeddings(embeddingsPath, {
          meetingId,
          audioSha256: record.doc.audio.sha256,
          alignmentInputHash: alignment.inputHash,
          model,
          dim,
        });
      }
      if (cached) {
        embeddingsFile = cached;
        warnings.push(...(cached.warnings ?? []));
      } else {
        try {
          if (!provider) {
            provider = await createOnnxEmbeddingProvider({
              modelPath: config.embeddingModelPath,
              model,
              dim,
            });
            ownsProvider = true;
          }
          const manifest = readPrepareManifest(meetingDir);
          const audioPath = join(meetingDir, manifest.normalized.path);
          const computeWarnings: string[] = [];
          embeddingsFile = await computeTurnEmbeddings({
            config,
            meetingId,
            audioSha256: record.doc.audio.sha256,
            alignmentInputHash: alignment.inputHash,
            audioPath,
            turns,
            provider,
            warnings: computeWarnings,
          });
          warnings.push(...embeddingsFile.warnings);
        } catch (error) {
          mode = "fallback";
          warnings.push(
            `Could not compute local embeddings (${error instanceof Error ? error.message : String(error)}); falling back to fallback clustering.`,
          );
        }
      }
    }

    if (mode === "local-onnx" && embeddingsFile) {
      updated = writeJsonIfChanged(embeddingsPath, embeddingsFile) || updated;
      clusterResult = clusterEmbeddings(embeddingsFile.embeddings, alignment.turns, {
        threshold: config.clusterCosineThreshold,
        model,
        dim,
      });
      warnings.push(...clusterResult.warnings);
      const gallery = loadGallery(config, model, dim);
      warnings.push(...gallery.warnings);

      const clusters = clusterResult.clusters;
      const turnByCluster = new Map<string, string[]>();
      for (const [turnId, clusterId] of Object.entries(clusterResult.turnAssignments)) {
        const list = turnByCluster.get(clusterId) ?? [];
        list.push(turnId);
        turnByCluster.set(clusterId, list);
      }
      for (const cluster of clusters) {
        const turnIds = new Set(turnByCluster.get(cluster.clusterId) ?? cluster.turnIds);
        const vectors = embeddingsFile.embeddings
          .filter((embedding) => turnIds.has(embedding.turnId))
          .map((embedding) => embedding.vector);
        const match = matchClusterToGallery(
          { centroid: cluster.centroid, vectors },
          gallery.people,
          thresholds,
        );
        cluster.match = {
          personFolder: match.personFolder,
          score: match.score,
          margin: match.margin,
          decision: match.decision,
        };
        detailsByCluster.set(cluster, match.candidates);
      }

      const merged = mergeAutoClusters(
        clusters,
        clusterResult.turnAssignments,
        config.clusterCosineThreshold,
        warnings,
      );
      clusterResult = {
        ...clusterResult,
        clusters: merged.clusters,
      };
      const detailMap = new Map<ClusterInfo, GalleryCandidate[]>();
      for (const cluster of merged.clusters) {
        const existingLookup = detailsByCluster.get(cluster);
        detailMap.set(cluster, existingLookup ?? []);
      }
      detailsByCluster = detailMap;
      galleryMatches = merged.clusters.map((cluster) => ({
        personFolder: cluster.match?.personFolder ?? null,
        score: cluster.match?.score ?? 0,
        margin: cluster.match?.margin ?? 0,
        decision: cluster.match?.decision ?? "none",
        candidates: detailsByCluster.get(cluster) ?? [],
      }));

      const clustersFile: ClustersFile = {
        version: 1,
        meetingId,
        audioSha256: record.doc.audio.sha256,
        model,
        dim,
        mode,
        threshold: config.clusterCosineThreshold,
        clusters: stripCentroids(merged.clusters),
        warnings: [...warnings],
      };
      updated = writeJsonIfChanged(clustersPath, clustersFile) || updated;
      const galleryFile: GalleryMatchFile = {
        version: 1,
        meetingId,
        audioSha256: record.doc.audio.sha256,
        model,
        dim,
        mode,
        thresholds,
        clusters: merged.clusters.map((cluster, index) => ({
          clusterId: cluster.clusterId,
          label: cluster.label,
          personFolder: cluster.match?.personFolder ?? null,
          score: cluster.match?.score ?? 0,
          margin: cluster.match?.margin ?? 0,
          decision: cluster.match?.decision ?? "none",
          candidates: galleryMatches[index]?.candidates ?? [],
        })),
        warnings: [...warnings],
      };
      updated = writeJsonIfChanged(galleryMatchPath, galleryFile) || updated;
    } else {
      if (mode === "local-onnx") {
        mode = "fallback";
        warnings.push("No embeddings available; falling back to overlap clustering.");
      }
      let manifest;
      try {
        manifest = readPrepareManifest(meetingDir);
      } catch {
        manifest = undefined;
      }
      const primaryAlias = alignment.primaryDiarizer
        ? alignmentModelAlias(alignment.primaryDiarizer)
        : undefined;
      clusterResult = clusterTurnsFallback(
        alignment.turns.map((turn) => ({
          turnId: turn.turnId,
          startS: turn.startS,
          endS: turn.endS,
          localLabels: turn.localLabels,
        })),
        (manifest?.chunks ?? []).map((chunk) => ({
          index: chunk.index,
          startS: chunk.startS,
          endS: chunk.endS,
        })),
        { dim, primaryAlias },
      );
      warnings.push(...clusterResult.warnings);
      embeddingsFile = {
        version: EMBEDDINGS_VERSION,
        meetingId,
        audioSha256: record.doc.audio.sha256,
        alignmentInputHash: alignment.inputHash,
        model,
        dim,
        mode,
        warnings: [...warnings],
        embeddings: [],
      };
      updated = writeJsonIfChanged(embeddingsPath, embeddingsFile) || updated;
      const clustersFile: ClustersFile = {
        version: 1,
        meetingId,
        audioSha256: record.doc.audio.sha256,
        model,
        dim,
        mode,
        threshold: config.clusterCosineThreshold,
        clusters: stripCentroids(clusterResult.clusters),
        warnings: [...warnings],
      };
      updated = writeJsonIfChanged(clustersPath, clustersFile) || updated;
      const galleryFile: GalleryMatchFile = {
        version: 1,
        meetingId,
        audioSha256: record.doc.audio.sha256,
        model,
        dim,
        mode,
        thresholds,
        clusters: [],
        warnings: [...warnings],
      };
      updated = writeJsonIfChanged(galleryMatchPath, galleryFile) || updated;
    }

    const updatedAlignment = updateAlignmentClusters(alignment, clusterResult.turnAssignments);
    updated = writeJsonIfChanged(join(meetingDir, "derived", "alignment.json"), updatedAlignment) || updated;

    const mergedWarnings = Array.from(
      new Set([...(record.doc.warnings ?? []), ...warnings]),
    );
    const linkData: NonNullable<MeetingDoc["link"]> = {
      embeddingModel: model,
      embeddingDim: dim,
      embeddingsPath: EMBEDDINGS_PATH,
      clustersPath: CLUSTERS_PATH,
      galleryMatchPath: GALLERY_MATCH_PATH,
      clusters: clusterResult.clusters.map((cluster) => ({
        clusterId: cluster.clusterId,
        label: cluster.label,
        durationS: cluster.durationS,
        turnCount: cluster.turnCount,
        ...(cluster.match ? { match: cluster.match } : {}),
      })),
      warnings: [...warnings],
    };
    const docNeedsUpdate =
      record.doc.status !== "merging" ||
      JSON.stringify(record.doc.link ?? null) !== JSON.stringify(linkData) ||
      JSON.stringify(record.doc.warnings ?? []) !== JSON.stringify(mergedWarnings) ||
      record.doc.error !== undefined;
    let doc = record.doc;
    if (docNeedsUpdate) {
      doc = await updateMeetingDoc(harness, record.conversationId, (draft) => {
        draft.status = "merging";
        delete draft.error;
        draft.link = linkData;
        if (mergedWarnings.length > 0) draft.warnings = mergedWarnings;
        else delete draft.warnings;
      });
      updated = true;
    }

    return {
      meetingId,
      mode,
      model,
      dim,
      status: "merging",
      clusters: clusterResult.clusters,
      galleryMatches,
      warnings,
      updated,
      doc,
    };
  } finally {
    try {
      if (ownsProvider && provider?.close) await provider.close();
    } finally {
      await opened.close();
    }
  }
}

export { alignMeeting };
