import {
  cosineSimilarity,
  l2Normalize,
  roundNumber,
  weightedCentroid,
} from "./math.js";

export interface ClusterEmbeddingRecord {
  turnId: string;
  startS: number;
  endS: number;
  vector: number[];
  quality: number;
  model: string;
  dim: number;
}

export interface ClusterTurnInput {
  turnId: string;
  startS: number;
  endS: number;
  localLabels?: Record<string, string>;
}

export interface ClusterInfo {
  clusterId: string;
  label: string;
  startS: number;
  endS: number;
  durationS: number;
  turnCount: number;
  turnIds: string[];
  embeddingCount: number;
  confidence: "high" | "medium" | "low";
  centroid: number[];
  match?: {
    personFolder: string | null;
    score: number;
    margin: number;
    decision: "auto" | "gray" | "none";
  };
}

export interface ClusterEmbeddingsResult {
  clusters: ClusterInfo[];
  turnAssignments: Record<string, string>;
  warnings: string[];
}

interface WorkingCluster {
  id: number;
  firstOrder: number;
  records: ClusterEmbeddingRecord[];
  centroid: number[];
}

function recordWeight(record: ClusterEmbeddingRecord): number {
  const durationS = Math.max(0.01, record.endS - record.startS);
  return durationS * Math.max(0.01, record.quality);
}

function clusterCentroid(records: readonly ClusterEmbeddingRecord[], dim: number): number[] {
  return weightedCentroid(
    records.map((record) => ({
      vector: record.vector,
      weight: recordWeight(record),
    })),
    dim,
  );
}

function roundTime(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export function agglomerativeCluster(
  records: readonly ClusterEmbeddingRecord[],
  threshold: number,
  dim: number,
): ClusterEmbeddingRecord[][] {
  let nextId = 0;
  let working: WorkingCluster[] = [];
  for (const record of records) {
    working.push({
      id: nextId,
      firstOrder: nextId,
      records: [record],
      centroid: l2Normalize(record.vector),
    });
    nextId += 1;
  }

  while (working.length > 1) {
    let bestI = -1;
    let bestJ = -1;
    let bestSimilarity = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < working.length; i += 1) {
      for (let j = i + 1; j < working.length; j += 1) {
        const similarity = cosineSimilarity(working[i]!.centroid, working[j]!.centroid);
        if (
          bestI < 0 ||
          similarity > bestSimilarity + 1e-12 ||
          (Math.abs(similarity - bestSimilarity) <= 1e-12 &&
            working[i]!.firstOrder < working[bestI]!.firstOrder)
        ) {
          bestSimilarity = similarity;
          bestI = i;
          bestJ = j;
        }
      }
    }
    if (bestSimilarity < threshold || bestI < 0 || bestJ < 0) break;
    const left = working[bestI]!;
    const right = working[bestJ]!;
    const mergedRecords = [...left.records, ...right.records];
    const merged: WorkingCluster = {
      id: left.id,
      firstOrder: Math.min(left.firstOrder, right.firstOrder),
      records: mergedRecords,
      centroid: clusterCentroid(mergedRecords, dim),
    };
    working = working.filter((_, index) => index !== bestI && index !== bestJ);
    working.push(merged);
  }

  working.sort((a, b) => a.firstOrder - b.firstOrder);
  return working.map((cluster) =>
    [...cluster.records].sort(
      (a, b) => a.startS - b.startS || a.endS - b.endS || a.turnId.localeCompare(b.turnId),
    ),
  );
}

export function clusterEmbeddings(
  records: readonly ClusterEmbeddingRecord[],
  turns: readonly ClusterTurnInput[],
  options: { threshold: number; model: string; dim: number },
): ClusterEmbeddingsResult {
  const warnings: string[] = [];
  const sortedTurns = [...turns].sort(
    (a, b) => a.startS - b.startS || a.endS - b.endS || a.turnId.localeCompare(b.turnId),
  );
  const turnById = new Map(sortedTurns.map((turn) => [turn.turnId, turn]));
  const validRecords = records
    .filter((record) => {
      if (record.vector.length !== options.dim || record.dim !== options.dim) {
        warnings.push(
          `Turn ${record.turnId}: embedding dimension ${record.vector.length}/${record.dim} does not match ${options.dim}; ignored.`,
        );
        return false;
      }
      if (record.model !== options.model) {
        warnings.push(
          `Turn ${record.turnId}: embedding model ${record.model} does not match ${options.model}; ignored.`,
        );
        return false;
      }
      if (!turnById.has(record.turnId)) return false;
      return true;
    })
    .sort(
      (a, b) =>
        (turnById.get(a.turnId)?.startS ?? a.startS) -
          (turnById.get(b.turnId)?.startS ?? b.startS) ||
        a.startS - b.startS ||
        a.endS - b.endS,
    );

  const groups = agglomerativeCluster(validRecords, options.threshold, options.dim);

  interface FinalCluster {
    records: ClusterEmbeddingRecord[];
    turnIds: Set<string>;
    centroid: number[];
    embeddingCount: number;
  }
  const finalClusters: FinalCluster[] = groups.map((group) => ({
    records: group,
    turnIds: new Set(group.map((record) => record.turnId)),
    centroid: clusterCentroid(group, options.dim),
    embeddingCount: group.length,
  }));

  // Assign each turn to one cluster using its highest-weight embedding.
  const turnToCluster = new Map<string, number>();
  for (const turn of sortedTurns) {
    const candidates = validRecords
      .map((record, index) => ({ record, index }))
      .filter((item) => item.record.turnId === turn.turnId);
    if (candidates.length === 0) continue;
    let bestClusterIndex = -1;
    let bestWeight = Number.NEGATIVE_INFINITY;
    for (let clusterIndex = 0; clusterIndex < finalClusters.length; clusterIndex += 1) {
      const cluster = finalClusters[clusterIndex]!;
      const weight = cluster.records
        .filter((record) => record.turnId === turn.turnId)
        .reduce((sum, record) => sum + recordWeight(record), 0);
      if (weight > bestWeight + 1e-12) {
        bestWeight = weight;
        bestClusterIndex = clusterIndex;
      }
    }
    if (bestClusterIndex >= 0 && bestWeight > 0) {
      turnToCluster.set(turn.turnId, bestClusterIndex);
    }
  }

  // Fallback for turns without embeddings: nearest assigned turn, or a new low cluster.
  const assignedTurns = sortedTurns.filter((turn) => turnToCluster.has(turn.turnId));
  for (const turn of sortedTurns) {
    if (turnToCluster.has(turn.turnId)) continue;
    if (assignedTurns.length === 0) {
      const newIndex = finalClusters.length;
      finalClusters.push({
        records: [],
        turnIds: new Set([turn.turnId]),
        centroid: new Array<number>(options.dim).fill(0),
        embeddingCount: 0,
      });
      turnToCluster.set(turn.turnId, newIndex);
      warnings.push(
        `Turn ${turn.turnId}: no embedding available; created own cluster with low confidence.`,
      );
      continue;
    }
    // Prefer diarization labels shared with an already-assigned turn.
    const labelMatches = new Map<number, number>();
    if (turn.localLabels) {
      for (const candidate of assignedTurns) {
        if (!candidate.localLabels) continue;
        for (const [alias, label] of Object.entries(turn.localLabels)) {
          if (candidate.localLabels[alias] === label) {
            const clusterIndex = turnToCluster.get(candidate.turnId)!;
            labelMatches.set(clusterIndex, (labelMatches.get(clusterIndex) ?? 0) + 1);
          }
        }
      }
    }
    if (labelMatches.size > 0) {
      const clusterIndex = [...labelMatches.entries()].sort(
        (a, b) => b[1] - a[1] || a[0] - b[0],
      )[0]![0];
      turnToCluster.set(turn.turnId, clusterIndex);
      warnings.push(
        `Turn ${turn.turnId}: no embedding available; assigned to cluster by diarization label.`,
      );
      continue;
    }
    let nearest = assignedTurns[0]!;
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (const candidate of assignedTurns) {
      const overlap = Math.min(turn.endS, candidate.endS) - Math.max(turn.startS, candidate.startS);
      const distance =
        overlap > 0
          ? -overlap
          : Math.min(
              Math.abs(turn.startS - candidate.endS),
              Math.abs(candidate.startS - turn.endS),
            );
      if (distance < nearestDistance - 1e-9) {
        nearestDistance = distance;
        nearest = candidate;
      }
    }
    const clusterIndex = turnToCluster.get(nearest.turnId)!;
    turnToCluster.set(turn.turnId, clusterIndex);
    warnings.push(
      `Turn ${turn.turnId}: no embedding available; assigned to nearest cluster.`,
    );
  }

  // Build cluster turn sets from final turn assignments and sort by first appearance.
  const clusterTurns = new Map<number, string[]>();
  for (const turn of sortedTurns) {
    const clusterIndex = turnToCluster.get(turn.turnId);
    if (clusterIndex === undefined) continue;
    const list = clusterTurns.get(clusterIndex) ?? [];
    list.push(turn.turnId);
    clusterTurns.set(clusterIndex, list);
  }

  const rawClusters = [...clusterTurns.entries()].map(([clusterIndex, turnIds]) => {
    const cluster = finalClusters[clusterIndex]!;
    let startS = Number.POSITIVE_INFINITY;
    let endS = Number.NEGATIVE_INFINITY;
    let durationS = 0;
    for (const turnId of turnIds) {
      const turn = turnById.get(turnId)!;
      startS = Math.min(startS, turn.startS);
      endS = Math.max(endS, turn.endS);
      durationS += Math.max(0, turn.endS - turn.startS);
    }
    const hadUnembeddedTurn = turnIds.some((turnId) => {
      return !validRecords.some((record) => record.turnId === turnId);
    });
    let confidence: ClusterInfo["confidence"];
    if (cluster.embeddingCount === 0 || hadUnembeddedTurn) confidence = "low";
    else if (cluster.embeddingCount >= 2) confidence = "high";
    else confidence = "medium";
    return {
      startS: roundNumber(startS === Number.POSITIVE_INFINITY ? 0 : startS),
      endS: roundNumber(endS === Number.NEGATIVE_INFINITY ? 0 : endS),
      durationS: roundNumber(durationS),
      turnIds: [...turnIds].sort(
        (a, b) =>
          (turnById.get(a)?.startS ?? 0) - (turnById.get(b)?.startS ?? 0) ||
          a.localeCompare(b),
      ),
      embeddingCount: cluster.embeddingCount,
      confidence,
      centroid: cluster.centroid,
    };
  });

  rawClusters.sort(
    (a, b) =>
      a.startS - b.startS ||
      a.endS - b.endS ||
      a.turnIds[0]!.localeCompare(b.turnIds[0]!),
  );

  const clusters: ClusterInfo[] = [];
  const turnAssignments: Record<string, string> = {};
  rawClusters.forEach((cluster, index) => {
    const clusterId = `c_${String(index + 1).padStart(2, "0")}`;
    const label = `Person ${index + 1}`;
    clusters.push({
      clusterId,
      label,
      startS: cluster.startS,
      endS: cluster.endS,
      durationS: cluster.durationS,
      turnCount: cluster.turnIds.length,
      turnIds: cluster.turnIds,
      embeddingCount: cluster.embeddingCount,
      confidence: cluster.confidence,
      centroid: cluster.centroid,
    });
    for (const turnId of cluster.turnIds) {
      turnAssignments[turnId] = clusterId;
    }
  });

  return { clusters, turnAssignments, warnings };
}

export interface FallbackTurnInput {
  turnId: string;
  startS: number;
  endS: number;
  localLabels: Record<string, string>;
}

export interface FallbackChunkInput {
  index: number;
  startS: number;
  endS: number;
}

function parseLocalLabel(label: string): { chunkIndex: number; speaker: number } | undefined {
  const match = /^chunk(\d+):S(\d+)$/.exec(label);
  if (!match) return undefined;
  return { chunkIndex: Number(match[1]), speaker: Number(match[2]) };
}

/**
 * Deterministic fallback clustering when voiceprints are off:
 * groups turns by local diarization labels and stitches speaker labels across
 * adjacent chunks by maximum speech-duration overlap in the overlap window.
 */
export function clusterTurnsFallback(
  turns: readonly FallbackTurnInput[],
  chunks: readonly FallbackChunkInput[],
  options: { dim: number; primaryAlias?: string },
): ClusterEmbeddingsResult {
  const warnings: string[] = [];
  const sortedTurns = [...turns].sort(
    (a, b) => a.startS - b.startS || a.endS - b.endS || a.turnId.localeCompare(b.turnId),
  );
  const turnLabels = new Map<string, { chunkIndex: number; speaker: number; key: string }>();
  for (const turn of sortedTurns) {
    const candidates = options.primaryAlias && turn.localLabels[options.primaryAlias]
      ? [turn.localLabels[options.primaryAlias]!]
      : Object.values(turn.localLabels);
    for (const label of candidates) {
      const parsed = parseLocalLabel(label);
      if (parsed) {
        turnLabels.set(turn.turnId, {
          ...parsed,
          key: `chunk${parsed.chunkIndex}:S${parsed.speaker}`,
        });
        break;
      }
    }
  }

  const parent = new Map<string, string>();
  const ensure = (key: string) => {
    if (!parent.has(key)) parent.set(key, key);
    return key;
  };
  const find = (key: string): string => {
    let root = parent.get(key) ?? key;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let current = key;
    while (parent.get(current) !== root) {
      const next = parent.get(current)!;
      parent.set(current, root);
      current = next;
    }
    return root;
  };
  const union = (a: string, b: string) => {
    const ra = find(ensure(a));
    const rb = find(ensure(b));
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const label of turnLabels.values()) ensure(label.key);

  const sortedChunks = [...chunks].sort((a, b) => a.startS - b.startS || a.index - b.index);
  for (let i = 0; i < sortedChunks.length - 1; i += 1) {
    const prev = sortedChunks[i]!;
    const next = sortedChunks[i + 1]!;
    const windowStart = Math.max(prev.startS, next.startS);
    const windowEnd = Math.min(prev.endS, next.endS);
    if (!(windowEnd > windowStart)) continue;
    const durationByKey = new Map<string, number>();
    for (const turn of sortedTurns) {
      const label = turnLabels.get(turn.turnId);
      if (!label) continue;
      const chunkIndex = label.chunkIndex;
      if (chunkIndex !== prev.index && chunkIndex !== next.index) continue;
      const overlap = Math.min(turn.endS, windowEnd) - Math.max(turn.startS, windowStart);
      if (overlap <= 0) continue;
      const key = `chunk${chunkIndex}:S${label.speaker}`;
      durationByKey.set(key, (durationByKey.get(key) ?? 0) + overlap);
    }
    const prevKeys = [...durationByKey.keys()].filter((key) =>
      key.startsWith(`chunk${prev.index}:`),
    );
    const nextKeys = [...durationByKey.keys()].filter((key) =>
      key.startsWith(`chunk${next.index}:`),
    );
    const pairs: Array<{ a: string; b: string; score: number }> = [];
    for (const a of prevKeys) {
      for (const b of nextKeys) {
        const durA = durationByKey.get(a)!;
        const durB = durationByKey.get(b)!;
        const score = Math.min(durA, durB);
        const dominance = score / Math.max(durA, durB);
        if (score >= 1.0 && dominance >= 0.5) {
          pairs.push({ a, b, score });
        }
      }
    }
    pairs.sort((x, y) => y.score - x.score || x.a.localeCompare(y.a) || x.b.localeCompare(y.b));
    const usedA = new Set<string>();
    const usedB = new Set<string>();
    for (const pair of pairs) {
      if (usedA.has(pair.a) || usedB.has(pair.b)) continue;
      usedA.add(pair.a);
      usedB.add(pair.b);
      union(pair.a, pair.b);
    }
  }

  const hasAnyLabel = turnLabels.size > 0;
  interface RawCluster {
    root: string;
    turnIds: string[];
    firstStartS: number;
  }
  let rawClusters: RawCluster[] = [];
  if (!hasAnyLabel) {
    if (sortedTurns.length > 0) {
      rawClusters.push({
        root: "all",
        turnIds: sortedTurns.map((turn) => turn.turnId),
        firstStartS: sortedTurns[0]!.startS,
      });
      warnings.push("No diarization labels available; grouped all turns into one cluster.");
    }
  } else {
    const byRoot = new Map<string, RawCluster>();
    for (const turn of sortedTurns) {
      const label = turnLabels.get(turn.turnId);
      if (!label) continue;
      const root = find(label.key);
      let cluster = byRoot.get(root);
      if (!cluster) {
        cluster = { root, turnIds: [], firstStartS: turn.startS };
        byRoot.set(root, cluster);
      }
      cluster.turnIds.push(turn.turnId);
      cluster.firstStartS = Math.min(cluster.firstStartS, turn.startS);
    }
    rawClusters = [...byRoot.values()];
    const labeledTurns = sortedTurns.filter((turn) => turnLabels.has(turn.turnId));
    for (const turn of sortedTurns) {
      if (turnLabels.has(turn.turnId)) continue;
      let nearest = labeledTurns[0]!;
      let nearestDistance = Number.POSITIVE_INFINITY;
      for (const candidate of labeledTurns) {
        const overlap = Math.min(turn.endS, candidate.endS) - Math.max(turn.startS, candidate.startS);
        const distance =
          overlap > 0
            ? -overlap
            : Math.min(
                Math.abs(turn.startS - candidate.endS),
                Math.abs(candidate.startS - turn.endS),
              );
        if (distance < nearestDistance - 1e-9) {
          nearestDistance = distance;
          nearest = candidate;
        }
      }
      const root = find(turnLabels.get(nearest.turnId)!.key);
      const cluster = rawClusters.find((item) => item.root === root)!;
      cluster.turnIds.push(turn.turnId);
      warnings.push(
        `Turn ${turn.turnId}: no diarization label; assigned to nearest cluster.`,
      );
    }
  }

  rawClusters.sort((a, b) => a.firstStartS - b.firstStartS || a.root.localeCompare(b.root));
  const turnById = new Map(sortedTurns.map((turn) => [turn.turnId, turn]));
  const turnsByCluster = new Map<number, string[]>();
  rawClusters.forEach((cluster, index) => {
    turnsByCluster.set(
      index,
      cluster.turnIds.sort(
        (a, b) =>
          (turnById.get(a)?.startS ?? 0) - (turnById.get(b)?.startS ?? 0) ||
          a.localeCompare(b),
      ),
    );
  });

  const clusters: ClusterInfo[] = [];
  const turnAssignments: Record<string, string> = {};
  rawClusters.forEach((cluster, index) => {
    const clusterId = `c_${String(index + 1).padStart(2, "0")}`;
    const label = `Person ${index + 1}`;
    const turnIds = turnsByCluster.get(index) ?? [];
    let startS = Number.POSITIVE_INFINITY;
    let endS = Number.NEGATIVE_INFINITY;
    let durationS = 0;
    for (const turnId of turnIds) {
      const turn = turnById.get(turnId)!;
      startS = Math.min(startS, turn.startS);
      endS = Math.max(endS, turn.endS);
      durationS += Math.max(0, turn.endS - turn.startS);
    }
    clusters.push({
      clusterId,
      label,
      startS: roundNumber(startS === Number.POSITIVE_INFINITY ? 0 : startS),
      endS: roundNumber(endS === Number.NEGATIVE_INFINITY ? 0 : endS),
      durationS: roundNumber(durationS),
      turnCount: turnIds.length,
      turnIds,
      embeddingCount: 0,
      confidence: hasAnyLabel ? "medium" : "low",
      centroid: new Array<number>(options.dim).fill(0),
    });
    for (const turnId of turnIds) turnAssignments[turnId] = clusterId;
  });

  return { clusters, turnAssignments, warnings };
}
