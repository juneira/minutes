export interface ChunkPlanOptions {
  maxS: number;
  minS: number;
  overlapS: number;
  maxBase64Bytes?: number;
  bitrateBps?: number;
}

export interface PlannedChunk {
  index: number;
  startS: number;
  endS: number;
  durationS: number;
  cutoff: "end" | "silence" | "max";
}

export interface SilenceRange {
  startS: number;
  endS: number;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function floorMs(value: number): number {
  return Math.floor(value * 1000) / 1000;
}

export function estimateBase64Bytes(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}

/**
 * Plan a single chunk sequence shared by all STT models.
 * Cuts prefer the nearest silence in [minS, maxS] from the current chunk start;
 * consecutive chunks overlap by `overlapS`.
 */
export function planChunks(
  durationS: number,
  silences: readonly SilenceRange[],
  options: ChunkPlanOptions,
): PlannedChunk[] {
  const { maxS, minS, overlapS } = options;
  if (!Number.isFinite(durationS) || durationS <= 0) {
    throw new Error(`Invalid audio duration: ${durationS}`);
  }
  if (!(maxS > 0) || !(minS > 0) || minS > maxS) {
    throw new Error(`Invalid chunk limits: minS=${minS}, maxS=${maxS}`);
  }
  if (!(overlapS >= 0) || overlapS >= maxS) {
    throw new Error(`Invalid overlap: overlapS=${overlapS}, maxS=${maxS}`);
  }

  let effectiveMaxS = maxS;
  if (options.maxBase64Bytes !== undefined && options.bitrateBps !== undefined) {
    // base64 bytes <= 4/3 * compressedBytes = 4/3 * (bitrateBps / 8) * durationS
    const payloadLimitS = (options.maxBase64Bytes * 6) / options.bitrateBps;
    if (payloadLimitS < minS) {
      throw new Error(
        `Chunk payload limit allows only ${roundMs(payloadLimitS)}s, below minS=${minS}s`,
      );
    }
    effectiveMaxS = Math.min(maxS, payloadLimitS);
  }

  const total = floorMs(durationS);
  if (total <= effectiveMaxS) {
    return [
      {
        index: 0,
        startS: 0,
        endS: total,
        durationS: total,
        cutoff: "end",
      },
    ];
  }

  const chunks: PlannedChunk[] = [];
  let start = 0;
  while (start < total - 1e-6) {
    if (chunks.length > 10000) {
      throw new Error("Chunk planner did not converge");
    }
    const remaining = total - start;
    if (remaining <= effectiveMaxS + 1e-6) {
      const end = total;
      chunks.push({
        index: chunks.length,
        startS: roundMs(start),
        endS: end,
        durationS: roundMs(end - start),
        cutoff: "end",
      });
      break;
    }

    const windowStart = start + minS;
    const windowEnd = start + effectiveMaxS;
    let bestCandidate: number | undefined;
    let bestDistance = Number.POSITIVE_INFINITY;

    for (const silence of silences) {
      const clippedStart = Math.max(silence.startS, windowStart);
      const clippedEnd = Math.min(silence.endS, windowEnd);
      if (clippedEnd <= clippedStart) continue;
      const candidate = (clippedStart + clippedEnd) / 2;
      const distance = Math.abs(windowEnd - candidate);
      if (distance < bestDistance - 1e-9) {
        bestDistance = distance;
        bestCandidate = candidate;
      }
    }

    const end = roundMs(bestCandidate ?? windowEnd);
    chunks.push({
      index: chunks.length,
      startS: roundMs(start),
      endS: end,
      durationS: roundMs(end - start),
      cutoff: bestCandidate !== undefined ? "silence" : "max",
    });
    const nextStart = roundMs(end - overlapS);
    if (nextStart <= start + 1e-6) {
      throw new Error(`Chunk planner made no progress at ${start}s`);
    }
    start = nextStart;
  }
  return chunks;
}
