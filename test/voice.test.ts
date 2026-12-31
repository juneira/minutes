import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  clusterEmbeddings,
  clusterTurnsFallback,
  type ClusterEmbeddingRecord,
} from "../src/voice/cluster.js";
import { loadGallery, matchClusterToGallery } from "../src/voice/gallery.js";
import { cosineSimilarity, l2Normalize } from "../src/voice/math.js";
import { writeVoiceprintsFile } from "../src/persons/voiceprints.js";
import { makeTempProject } from "./helpers.js";

interface VoiceFixture {
  model: string;
  dim: number;
  vectors: Record<string, number[]>;
}

const fixture = JSON.parse(
  readFileSync(join(process.cwd(), "test", "fixtures", "voice", "synthetic-embeddings.json"), "utf8"),
) as VoiceFixture;
const V = fixture.vectors;
const MODEL = fixture.model;
const DIM = fixture.dim;

function record(
  turnId: string,
  startS: number,
  endS: number,
  vector: number[],
  quality = 0.9,
): ClusterEmbeddingRecord {
  return { turnId, startS, endS, vector, quality, model: MODEL, dim: DIM };
}

describe("voice math and clustering", () => {
  it("computes cosine similarity and normalizes vectors", () => {
    expect(cosineSimilarity(V.A!, V.A!)).toBeCloseTo(1, 6);
    expect(cosineSimilarity(V.A!, V.B!)).toBeCloseTo(0, 6);
    expect(cosineSimilarity(V.A!, V.A_close!)).toBeCloseTo(0.99, 5);
    const normalized = l2Normalize([3, 4, 0, 0]);
    expect(normalized[0]).toBeCloseTo(0.6, 6);
    expect(normalized[1]).toBeCloseTo(0.8, 6);
  });

  it("clusters two speakers across turns and orders clusters by first appearance", () => {
    const turns = [
      { turnId: "t0001", startS: 0, endS: 2 },
      { turnId: "t0002", startS: 2, endS: 4 },
      { turnId: "t0003", startS: 4, endS: 6 },
    ];
    const records = [
      record("t0001", 0, 2, V.A!),
      record("t0002", 2, 4, V.B!),
      record("t0003", 4, 6, V.A_close!),
    ];
    const result = clusterEmbeddings(records, turns, {
      threshold: 0.7,
      model: MODEL,
      dim: DIM,
    });
    expect(result.clusters).toHaveLength(2);
    expect(result.clusters[0]).toMatchObject({
      clusterId: "c_01",
      label: "Person 1",
      turnIds: ["t0001", "t0003"],
      turnCount: 2,
      durationS: 4,
      embeddingCount: 2,
      confidence: "high",
    });
    expect(result.clusters[1]).toMatchObject({
      clusterId: "c_02",
      label: "Person 2",
      turnIds: ["t0002"],
      turnCount: 1,
      durationS: 2,
    });
    expect(result.turnAssignments).toEqual({
      t0001: "c_01",
      t0002: "c_02",
      t0003: "c_01",
    });
    expect(result.warnings).toEqual([]);
  });

  it("supports three speakers and deterministic results", () => {
    const turns = [
      { turnId: "t1", startS: 0, endS: 2 },
      { turnId: "t2", startS: 2, endS: 4 },
      { turnId: "t3", startS: 4, endS: 6 },
      { turnId: "t4", startS: 6, endS: 8 },
    ];
    const records = [
      record("t1", 0, 2, V.C!),
      record("t2", 2, 4, V.A!),
      record("t3", 4, 6, V.B!),
      record("t4", 6, 8, V.C!),
    ];
    const first = clusterEmbeddings(records, turns, {
      threshold: 0.7,
      model: MODEL,
      dim: DIM,
    });
    const second = clusterEmbeddings([...records].reverse(), turns, {
      threshold: 0.7,
      model: MODEL,
      dim: DIM,
    });
    expect(first.clusters).toHaveLength(3);
    expect(first.clusters.map((cluster) => cluster.turnIds)).toEqual([
      ["t1", "t4"],
      ["t2"],
      ["t3"],
    ]);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("assigns turns without embeddings to the nearest cluster and warns", () => {
    const turns = [
      { turnId: "t1", startS: 0, endS: 2 },
      { turnId: "t2", startS: 2, endS: 4 },
      { turnId: "t3", startS: 4, endS: 5 },
    ];
    const records = [record("t1", 0, 2, V.A!), record("t2", 2, 4, V.B!)];
    const result = clusterEmbeddings(records, turns, {
      threshold: 0.7,
      model: MODEL,
      dim: DIM,
    });
    expect(result.turnAssignments.t3).toBe("c_02");
    expect(result.warnings.some((warning) => /no embedding/.test(warning))).toBe(true);
    expect(result.clusters.find((cluster) => cluster.clusterId === "c_02")?.confidence).toBe(
      "low",
    );
  });

  it("ignores embeddings with incompatible model or dimension", () => {
    const turns = [{ turnId: "t1", startS: 0, endS: 2 }];
    const records = [
      { ...record("t1", 0, 2, V.A!), model: "other:1" },
      { ...record("t1", 0, 2, V.A!), dim: 8, vector: [1, 0, 0, 0] },
    ];
    const result = clusterEmbeddings(records, turns, {
      threshold: 0.7,
      model: MODEL,
      dim: DIM,
    });
    expect(result.clusters).toHaveLength(1);
    expect(result.clusters[0]!.embeddingCount).toBe(0);
    expect(result.clusters[0]!.confidence).toBe("low");
    expect(result.warnings.filter((warning) => /does not match/.test(warning))).toHaveLength(2);
  });

  it("stitches diarization labels across chunks by overlap in fallback mode", () => {
    const turns = [
      { turnId: "t1", startS: 0, endS: 8, localLabels: { mai: "chunk0:S0" } },
      { turnId: "t2", startS: 8, endS: 10, localLabels: { mai: "chunk0:S1" } },
      { turnId: "t3", startS: 4, endS: 8, localLabels: { mai: "chunk1:S1" } },
      { turnId: "t4", startS: 8, endS: 14, localLabels: { mai: "chunk1:S0" } },
    ];
    const chunks = [
      { index: 0, startS: 0, endS: 10 },
      { index: 1, startS: 4, endS: 20 },
    ];
    const result = clusterTurnsFallback(turns, chunks, { dim: DIM, primaryAlias: "mai" });
    expect(result.clusters).toHaveLength(2);
    expect(result.turnAssignments.t1).toBe(result.turnAssignments.t3);
    expect(result.turnAssignments.t2).toBe(result.turnAssignments.t4);
    expect(result.turnAssignments.t1).not.toBe(result.turnAssignments.t2);
    expect(result.clusters.every((cluster) => cluster.embeddingCount === 0)).toBe(true);
  });

  it("groups all turns into one cluster with warning when no diarization labels exist", () => {
    const turns = [
      { turnId: "t1", startS: 0, endS: 2, localLabels: {} },
      { turnId: "t2", startS: 2, endS: 4, localLabels: {} },
    ];
    const result = clusterTurnsFallback(turns, [], { dim: DIM });
    expect(result.clusters).toHaveLength(1);
    expect(result.clusters[0]!.turnIds).toEqual(["t1", "t2"]);
    expect(result.warnings.some((warning) => /No diarization labels/.test(warning))).toBe(true);
  });
});

describe("gallery matching", () => {
  const thresholds = { high: 0.75, gray: 0.6, margin: 0.08 };

  it("returns none for an empty gallery", () => {
    const match = matchClusterToGallery({ centroid: V.A!, vectors: [V.A!] }, [], thresholds);
    expect(match).toMatchObject({
      personFolder: null,
      score: 0,
      margin: 0,
      decision: "none",
    });
  });

  it("matches auto, gray and none according to thresholds and margin", () => {
    const gallery = [
      {
        personFolder: "Pessoa_A",
        displayName: "Pessoa A",
        model: MODEL,
        dim: DIM,
        samples: [V.A!],
        centroid: V.A!,
      },
      {
        personFolder: "Pessoa_B",
        displayName: "Pessoa B",
        model: MODEL,
        dim: DIM,
        samples: [V.B!],
        centroid: V.B!,
      },
    ];
    const auto = matchClusterToGallery(
      { centroid: V.A!, vectors: [V.A!] },
      gallery,
      thresholds,
    );
    expect(auto).toMatchObject({ personFolder: "Pessoa_A", decision: "auto", score: 1 });
    expect(auto.margin).toBeCloseTo(1, 6);

    const gray = matchClusterToGallery(
      { centroid: V.A_mid!, vectors: [V.A_mid!] },
      gallery,
      thresholds,
    );
    expect(gray.decision).toBe("gray");
    expect(gray.personFolder).toBe("Pessoa_B");

    const none = matchClusterToGallery(
      { centroid: V.C!, vectors: [V.C!] },
      gallery,
      thresholds,
    );
    expect(none.decision).toBe("none");
    expect(none.personFolder).toBeNull();
  });

  it("keeps a close margin out of auto", () => {
    const gallery = [
      {
        personFolder: "Pessoa_A",
        displayName: "Pessoa A",
        model: MODEL,
        dim: DIM,
        samples: [V.A!],
        centroid: V.A!,
      },
      {
        personFolder: "Pessoa_B",
        displayName: "Pessoa B",
        model: MODEL,
        dim: DIM,
        samples: [V.B_close!],
        centroid: V.B_close!,
      },
    ];
    const match = matchClusterToGallery(
      { centroid: V.A!, vectors: [V.A!] },
      gallery,
      thresholds,
    );
    expect(match.score).toBeCloseTo(1, 6);
    expect(match.margin).toBeLessThan(0.08);
    expect(match.decision).toBe("gray");
  });

  it("ignores incompatible voiceprints with a warning", () => {
    const cwd = makeTempProject("minutes-gallery-");
    const config = loadConfig({
      env: {
        OPENROUTER_API_KEY: "sk-or-test",
        MINUTES_EMBEDDING_DIM: String(DIM),
      },
      cwd,
    });
    mkdirSync(join(cwd, "persons", "Incompativel"), { recursive: true });
    writeVoiceprintsFile(join(cwd, "persons", "Incompativel"), {
      model: "other-model:1",
      dim: DIM,
      updatedAt: "2026-12-30T12:00:00Z",
      samples: [
        {
          id: "vp_abc",
          vector: V.A!,
          meetingId: "m1",
          turnId: "t1",
          startS: 0,
          endS: 2,
          durationS: 2,
          quality: 0.9,
          source: "manual",
        },
      ],
    });
    const loaded = loadGallery(config, MODEL, DIM);
    expect(loaded.people).toEqual([]);
    expect(loaded.warnings.some((warning) => /incompatible model\/dim/.test(warning))).toBe(
      true,
    );
  });
});
