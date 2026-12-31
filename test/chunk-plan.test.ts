import { describe, expect, it } from "vitest";
import { estimateBase64Bytes, planChunks } from "../src/audio/chunk-plan.js";

const defaults = { maxS: 90, minS: 60, overlapS: 6 };

describe("chunk plan", () => {
  it("produces a single chunk for short audio", () => {
    const chunks = planChunks(10, [], defaults);
    expect(chunks).toEqual([
      { index: 0, startS: 0, endS: 10, durationS: 10, cutoff: "end" },
    ]);
  });

  it("produces multiple chunks with exact overlap for long audio without silences", () => {
    const chunks = planChunks(150, [], defaults);
    expect(chunks).toEqual([
      { index: 0, startS: 0, endS: 90, durationS: 90, cutoff: "max" },
      { index: 1, startS: 84, endS: 150, durationS: 66, cutoff: "end" },
    ]);
    expect(chunks[0]!.endS - chunks[1]!.startS).toBe(6);
  });

  it("covers a three-chunk plan with 6 s overlap and max duration respected", () => {
    const chunks = planChunks(200, [], defaults);
    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => [c.startS, c.endS])).toEqual([
      [0, 90],
      [84, 174],
      [168, 200],
    ]);
    for (let i = 1; i < chunks.length; i += 1) {
      expect(chunks[i - 1]!.endS - chunks[i]!.startS).toBe(6);
    }
    for (const chunk of chunks) {
      expect(chunk.durationS).toBeLessThanOrEqual(90);
      expect(chunk.durationS).toBeGreaterThan(0);
    }
  });

  it("cuts at the silence nearest to the max duration inside [minS, maxS]", () => {
    const silences = [
      { startS: 62, endS: 66 },
      { startS: 82, endS: 85 },
      { startS: 95, endS: 100 },
    ];
    const chunks = planChunks(150, silences, defaults);
    expect(chunks[0]).toMatchObject({ startS: 0, endS: 83.5, cutoff: "silence" });
    expect(chunks[1]).toMatchObject({ startS: 77.5, endS: 150, cutoff: "end" });
    expect(chunks[0]!.endS - chunks[1]!.startS).toBe(6);
  });

  it("ignores silences outside the allowed window and clips silences crossing it", () => {
    const chunks = planChunks(
      150,
      [
        { startS: 10, endS: 20 },
        { startS: 55, endS: 61 },
        { startS: 88, endS: 100 },
      ],
      defaults,
    );
    expect(chunks[0]!.cutoff).toBe("silence");
    expect(chunks[0]!.endS).toBe(89);
    expect(chunks[0]!.endS).toBeLessThanOrEqual(90);
    expect(chunks[0]!.endS).toBeGreaterThanOrEqual(60);
    expect(chunks[1]!.startS).toBe(83);
  });

  it("respects the base64 payload limit by shrinking the effective max duration", () => {
    const maxBase64Bytes = 800_000;
    const bitrateBps = 64_000;
    const chunks = planChunks(160, [], {
      maxS: 90,
      minS: 60,
      overlapS: 6,
      maxBase64Bytes,
      bitrateBps,
    });
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of chunks) {
      expect(chunk.durationS).toBeLessThanOrEqual(75);
      const estimatedCompressed = (bitrateBps / 8) * chunk.durationS;
      expect(estimateBase64Bytes(estimatedCompressed)).toBeLessThanOrEqual(maxBase64Bytes);
    }
  });

  it("handles small audio exactly at the max boundary as one chunk", () => {
    expect(planChunks(90, [], defaults)).toHaveLength(1);
  });

  it("rejects invalid inputs and parameters", () => {
    expect(() => planChunks(0, [], defaults)).toThrow(/Invalid audio duration/);
    expect(() => planChunks(10, [], { maxS: 60, minS: 90, overlapS: 6 })).toThrow(
      /Invalid chunk limits/,
    );
    expect(() => planChunks(10, [], { maxS: 90, minS: 60, overlapS: 90 })).toThrow(
      /Invalid overlap/,
    );
    expect(() =>
      planChunks(200, [], {
        maxS: 90,
        minS: 60,
        overlapS: 6,
        maxBase64Bytes: 1000,
        bitrateBps: 64_000,
      }),
    ).toThrow(/payload limit/);
  });
});
