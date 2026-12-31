import type { MinutesConfig } from "../config.js";
import { listPersons } from "../persons/persons.js";
import {
  computeVoiceprintsCentroid,
  voiceprintsCompatible,
  voiceprintsPath,
  readVoiceprintsFile,
} from "../persons/voiceprints.js";
import { cosineSimilarity, l2Normalize, roundNumber } from "./math.js";

export interface GalleryPerson {
  personFolder: string;
  displayName: string;
  model: string;
  dim: number;
  samples: number[][];
  centroid: number[];
}

export interface GalleryThresholds {
  high: number;
  gray: number;
  margin: number;
}

export interface GalleryCandidate {
  personFolder: string;
  score: number;
}

export interface GalleryMatch {
  personFolder: string | null;
  score: number;
  margin: number;
  decision: "auto" | "gray" | "none";
  candidates: GalleryCandidate[];
}

export function loadGallery(
  config: MinutesConfig,
  model: string,
  dim: number,
): { people: GalleryPerson[]; warnings: string[] } {
  const people: GalleryPerson[] = [];
  const warnings: string[] = [];
  for (const person of listPersons(config)) {
    if (!person.hasVoiceprints) continue;
    const path = voiceprintsPath(person.path);
    const file = readVoiceprintsFile(path);
    if (!file) {
      warnings.push(`Ignoring unreadable voiceprints for ${person.folder}.`);
      continue;
    }
    if (!voiceprintsCompatible(file, model, dim)) {
      warnings.push(
        `Ignoring voiceprints for ${person.folder}: incompatible model/dim ` +
          `${file.model}/${file.dim} (configured ${model}/${dim}).`,
      );
      continue;
    }
    const samples: number[][] = [];
    for (const sample of file.samples) {
      if (sample.vector.length !== dim) continue;
      samples.push(l2Normalize(sample.vector));
    }
    if (samples.length === 0) {
      warnings.push(`Ignoring voiceprints for ${person.folder}: no valid samples.`);
      continue;
    }
    const centroid = file.centroid
      ? l2Normalize(file.centroid)
      : computeVoiceprintsCentroid(file.samples, dim);
    people.push({
      personFolder: person.folder,
      displayName: person.displayName,
      model: file.model,
      dim: file.dim,
      samples,
      centroid,
    });
  }
  people.sort((a, b) => a.personFolder.localeCompare(b.personFolder));
  return { people, warnings };
}

export function matchClusterToGallery(
  cluster: { centroid: number[]; vectors: readonly number[][] },
  gallery: readonly GalleryPerson[],
  thresholds: GalleryThresholds,
): GalleryMatch {
  if (gallery.length === 0) {
    return {
      personFolder: null,
      score: 0,
      margin: 0,
      decision: "none",
      candidates: [],
    };
  }
  const scores: GalleryCandidate[] = gallery.map((person) => {
    const centroidScore = cosineSimilarity(cluster.centroid, person.centroid);
    let bestSampleScore = Number.NEGATIVE_INFINITY;
    for (const clusterVector of cluster.vectors) {
      for (const sample of person.samples) {
        const similarity = cosineSimilarity(clusterVector, sample);
        if (similarity > bestSampleScore) bestSampleScore = similarity;
      }
    }
    const score = Math.max(
      centroidScore,
      Number.isFinite(bestSampleScore) ? bestSampleScore : Number.NEGATIVE_INFINITY,
    );
    return {
      personFolder: person.personFolder,
      score: roundNumber(score),
    };
  });
  scores.sort(
    (a, b) => b.score - a.score || a.personFolder.localeCompare(b.personFolder),
  );
  const best = scores[0]!;
  const second = scores[1];
  const margin = second ? roundNumber(best.score - second.score) : 1;
  let decision: GalleryMatch["decision"];
  if (best.score >= thresholds.high && margin >= thresholds.margin) {
    decision = "auto";
  } else if (best.score >= thresholds.gray) {
    decision = "gray";
  } else {
    decision = "none";
  }
  return {
    personFolder: decision === "none" ? null : best.personFolder,
    score: best.score,
    margin,
    decision,
    candidates: scores,
  };
}
