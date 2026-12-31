export interface WeightedVector {
  vector: readonly number[];
  weight?: number;
}

export function vectorNorm(vector: readonly number[]): number {
  let sum = 0;
  for (const value of vector) sum += value * value;
  return Math.sqrt(sum);
}

export function l2Normalize(vector: readonly number[]): number[] {
  const norm = vectorNorm(vector);
  if (!(norm > 0) || !Number.isFinite(norm)) {
    return vector.map(() => 0);
  }
  return vector.map((value) => value / norm);
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (!(normA > 0) || !(normB > 0)) return 0;
  return dot / Math.sqrt(normA * normB);
}

export function weightedCentroid(
  items: readonly WeightedVector[],
  dim: number,
): number[] {
  if (items.length === 0) return new Array<number>(dim).fill(0);
  const sum = new Array<number>(dim).fill(0);
  for (const item of items) {
    const weight = Math.max(0, item.weight ?? 1);
    if (weight === 0) continue;
    for (let i = 0; i < dim; i += 1) {
      sum[i] = sum[i]! + (item.vector[i] ?? 0) * weight;
    }
  }
  return l2Normalize(sum);
}

export function roundNumber(value: number, decimals = 6): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
