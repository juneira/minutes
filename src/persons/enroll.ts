import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { embeddingModelKey, type MinutesConfig } from "../config.js";
import { UserError } from "../errors.js";
import { ensurePerson, isValidPersonFolder, personDirFor } from "./persons.js";
import {
  addVoiceSamples,
  buildVoiceSamples,
  readVoiceprintsFile,
  voiceprintsCompatible,
  voiceprintsPath,
  writeVoiceprintsFile,
  type EmbeddingRecordForSample,
  type VoiceSampleSource,
} from "./voiceprints.js";
import { CLUSTERS_PATH } from "../link.js";
import { EMBEDDINGS_PATH } from "../link.js";

export interface EnrollClusterOptions {
  meetingId: string;
  clusterId: string;
  person: string;
  source?: VoiceSampleSource;
  turnIds?: string[];
  now?: Date;
}

export interface EnrollClusterResult {
  personFolder: string;
  displayName: string;
  createdPerson: boolean;
  clusterId: string;
  samplesAdded: number;
  totalSamples: number;
  model: string;
  dim: number;
}

interface EmbeddingsArtifact {
  mode?: string;
  model?: string;
  dim?: number;
  embeddings?: EmbeddingRecordForSample[];
}

interface ClustersArtifact {
  clusters?: Array<{ clusterId: string; turnIds?: string[] }>;
}

function safeReadJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function enrollCluster(
  config: MinutesConfig,
  options: EnrollClusterOptions,
): EnrollClusterResult {
  if (!isValidPersonFolder(options.meetingId) || options.meetingId.includes("..")) {
    throw new UserError(`Invalid meeting id: ${options.meetingId}`);
  }
  const meetingDir = join(config.meetingsDir, options.meetingId);
  if (!existsSync(meetingDir)) {
    throw new UserError(`Meeting not found: ${options.meetingId}`);
  }
  const model = embeddingModelKey(config.embeddingModel);
  const dim = config.embeddingDim;

  const embeddings = safeReadJson(join(meetingDir, EMBEDDINGS_PATH)) as
    | EmbeddingsArtifact
    | undefined;
  if (!embeddings || embeddings.mode !== "local-onnx") {
    throw new UserError(
      `No local embeddings available for meeting ${options.meetingId}; run "minutes link ${options.meetingId}" with voiceprint mode on first.`,
    );
  }
  if (embeddings.model !== model || embeddings.dim !== dim) {
    throw new UserError(
      `Embedding model mismatch: meeting has ${embeddings.model}/${embeddings.dim}, configured ${model}/${dim}.`,
    );
  }
  const clusters = safeReadJson(join(meetingDir, CLUSTERS_PATH)) as
    | ClustersArtifact
    | undefined;
  const cluster = (clusters?.clusters ?? []).find(
    (item) => item.clusterId === options.clusterId,
  );
  if (!cluster) {
    throw new UserError(
      `Cluster not found in meeting ${options.meetingId}: ${options.clusterId}`,
    );
  }
  const clusterTurnIds = new Set(cluster.turnIds ?? []);
  const allowedTurnIds = options.turnIds ? new Set(options.turnIds) : undefined;
  const records = (embeddings.embeddings ?? []).filter(
    (record) =>
      clusterTurnIds.has(record.turnId) &&
      (allowedTurnIds === undefined || allowedTurnIds.has(record.turnId)),
  );
  if (records.length === 0) {
    throw new UserError(
      `Cluster ${options.clusterId} has no usable embeddings to enroll.`,
    );
  }

  const person = ensurePerson(config, options.person, {
    createdBy: "manual",
    now: options.now,
  });
  const personDir = personDirFor(config, person.folder);
  const existing = readVoiceprintsFile(voiceprintsPath(personDir));
  if (existing && !voiceprintsCompatible(existing, model, dim)) {
    throw new UserError(
      `Incompatible voiceprints for ${person.folder}: existing ${existing.model}/${existing.dim}, configured ${model}/${dim}.`,
    );
  }
  const samples = buildVoiceSamples(
    options.meetingId,
    records,
    options.source ?? "manual",
  );
  const updated = addVoiceSamples(existing, {
    model,
    dim,
    samples,
    maxSamples: config.maxVoiceprintsPerPerson,
    now: options.now,
  });
  if (updated.samplesAdded > 0 || !existing) {
    writeVoiceprintsFile(personDir, updated.file);
  }
  return {
    personFolder: person.folder,
    displayName: person.displayName,
    createdPerson: person.created,
    clusterId: options.clusterId,
    samplesAdded: updated.samplesAdded,
    totalSamples: updated.file.samples.length,
    model,
    dim,
  };
}
