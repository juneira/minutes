import { describe, expect, it } from "vitest";
import {
  buildSttRequestBody,
  getSttModelConfig,
  modelArtifactFileName,
  modelRequestParams,
} from "../src/stt/models.js";
import { mergeNormalizedChunks, normalizeSttResponse } from "../src/stt/normalize.js";
import {
  requestTranscription,
  SttRequestError,
  type FetchLike,
} from "../src/stt/openrouter-stt.js";

describe("stt model configs", () => {
  it("builds model artifact names following the spec", () => {
    expect(modelArtifactFileName("microsoft/mai-transcribe-2")).toBe(
      "microsoft__mai-transcribe-2.json",
    );
    expect(modelArtifactFileName("openai/whisper-large-v3-turbo")).toBe(
      "openai__whisper-large-v3-turbo.json",
    );
    expect(modelArtifactFileName("elevenlabs/scribe-v2")).toBe(
      "elevenlabs__scribe-v2.json",
    );
  });

  it("builds request bodies per provider capabilities", () => {
    const mai = buildSttRequestBody("microsoft/mai-transcribe-2", {
      audioBase64: "AAA",
      language: "pt",
      keyterms: ["Marcelo"],
    });
    expect(mai).toMatchObject({
      model: "microsoft/mai-transcribe-2",
      input_audio: { data: "AAA", format: "mp3" },
      response_format: "verbose_json",
      timestamp_granularities: ["segment", "word"],
      language: "pt",
      keyterms: ["Marcelo"],
      provider: {
        only: ["azure"],
        options: { azure: { diarization: { enabled: true } } },
      },
    });

    const scribe = buildSttRequestBody("elevenlabs/scribe-v2", {
      audioBase64: "BBB",
      language: "pt",
      keyterms: ["Marcelo"],
    });
    expect(scribe).toMatchObject({
      model: "elevenlabs/scribe-v2",
      diarize: true,
      keyterms: ["Marcelo"],
    });

    const whisper = buildSttRequestBody("openai/whisper-large-v3-turbo", {
      audioBase64: "CCC",
      language: "pt",
      keyterms: ["Marcelo"],
    });
    expect(whisper).not.toHaveProperty("diarize");
    expect(whisper).not.toHaveProperty("keyterms");
    expect(whisper).not.toHaveProperty("provider");

    expect(modelRequestParams("microsoft/mai-transcribe-2", { language: "pt" })).toEqual({
      language: "pt",
      diarize: true,
      keyterms: [],
    });
    expect(getSttModelConfig("openai/whisper-large-v3-turbo").diarize).toBe(false);
  });
});

describe("stt normalization", () => {
  it("converts local timestamps to global times and preserves speakers/usage", () => {
    const raw = {
      text: "Bom dia.",
      language: "pt",
      duration: 2,
      segments: [
        { start: 0.1, end: 1.2, text: "Bom", speaker: "S0" },
        { start: 1.3, end: 2.0, text: "dia.", speaker: 1 },
      ],
      words: [
        { word: "Bom", start: 0.1, end: 0.5, speaker: 0 },
        { word: "dia.", start: 0.6, end: 1.2, speaker: 1 },
      ],
      usage: { seconds: 2, cost: 0.0005 },
    };
    const normalized = normalizeSttResponse(raw, {
      chunkStartS: 84,
      chunkEndS: 86,
      generationId: "gen-123",
    });
    expect(normalized.text).toBe("Bom dia.");
    expect(normalized.language).toBe("pt");
    expect(normalized.generationId).toBe("gen-123");
    expect(normalized.segments).toEqual([
      { startS: 84.1, endS: 85.2, text: "Bom", speaker: 0 },
      { startS: 85.3, endS: 86, text: "dia.", speaker: 1 },
    ]);
    expect(normalized.words[0]).toEqual({ word: "Bom", startS: 84.1, endS: 84.5, speaker: 0 });
    expect(normalized.speakerLabels).toEqual([0, 1]);
    expect(normalized.usage).toEqual({ seconds: 2, costUsd: 0.0005 });
  });

  it("falls back to segments/words text and chunk duration when fields are missing", () => {
    const normalized = normalizeSttResponse(
      {
        segments: [{ start: 0, end: 1, text: "Oi" }],
        words: [{ word: "Oi", start: 0, end: 1 }],
      },
      { chunkStartS: 10, chunkEndS: 13, generationId: "gen-x" },
    );
    expect(normalized.text).toBe("Oi");
    expect(normalized.usage).toEqual({ seconds: 3, costUsd: 0 });
    expect(normalized.segments[0]).toEqual({ startS: 10, endS: 11, text: "Oi" });
    expect(normalized.speakerLabels).toEqual([]);
  });

  it("merges split results preserving order, labels and summed usage", () => {
    const left = normalizeSttResponse(
      {
        text: "Primeira parte.",
        segments: [{ start: 0, end: 1, text: "Primeira parte.", speaker: 0 }],
        words: [{ word: "Primeira", start: 0, end: 0.5, speaker: 0 }],
        usage: { seconds: 1, cost: 0.1 },
      },
      { chunkStartS: 0, chunkEndS: 1, generationId: "g1" },
    );
    const right = normalizeSttResponse(
      {
        text: "Segunda parte.",
        segments: [{ start: 0, end: 1, text: "Segunda parte.", speaker: 1 }],
        words: [{ word: "Segunda", start: 0, end: 0.5, speaker: 1 }],
        usage: { seconds: 1, cost: 0.2 },
      },
      { chunkStartS: 1, chunkEndS: 2, generationId: "g2" },
    );
    const merged = mergeNormalizedChunks(left, right);
    expect(merged.text).toBe("Primeira parte. Segunda parte.");
    expect(merged.segments.map((segment) => segment.startS)).toEqual([0, 1]);
    expect(merged.speakerLabels).toEqual([0, 1]);
    expect(merged.usage).toEqual({ seconds: 2, costUsd: 0.30000000000000004 });
    expect(merged.generationId).toBe("g1,g2");
  });
});

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  const headersMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name: string) {
        return headersMap.get(name.toLowerCase()) ?? null;
      },
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

describe("openrouter STT client", () => {
  it("sends the request and reads X-Generation-Id", async () => {
    const calls: Array<{ url: string; body: unknown; headers: Record<string, string> }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({
        url,
        body: init?.body ? JSON.parse(init.body) : undefined,
        headers: init?.headers ?? {},
      });
      return jsonResponse(200, { text: "ok" }, { "X-Generation-Id": "gen-abc" });
    };
    const result = await requestTranscription({
      apiKey: "sk-test",
      body: { model: "microsoft/mai-transcribe-2" },
      fetchImpl,
      maxRetries: 1,
    });
    expect(result.generationId).toBe("gen-abc");
    expect(result.raw).toEqual({ text: "ok" });
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(calls[0]!.headers.Authorization).toBe("Bearer sk-test");
    expect(calls[0]!.body).toEqual({ model: "microsoft/mai-transcribe-2" });
  });

  it("retries 429/5xx with backoff and succeeds", async () => {
    let call = 0;
    const sleeps: number[] = [];
    const fetchImpl: FetchLike = async () => {
      call += 1;
      if (call === 1) return jsonResponse(429, { error: "rate limit" });
      if (call === 2) return jsonResponse(500, { error: "server" });
      return jsonResponse(200, { text: "ok" });
    };
    const result = await requestTranscription({
      apiKey: "sk-test",
      body: {},
      fetchImpl,
      maxRetries: 3,
      backoffBaseMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(call).toBe(3);
    expect(sleeps).toEqual([10, 20]);
    expect(result.raw).toEqual({ text: "ok" });
  });

  it("throws after exhausting retries on server errors", async () => {
    let call = 0;
    const fetchImpl: FetchLike = async () => {
      call += 1;
      return jsonResponse(503, { error: "unavailable" });
    };
    await expect(
      requestTranscription({
        apiKey: "sk-test",
        body: {},
        fetchImpl,
        maxRetries: 3,
        backoffBaseMs: 0,
        sleep: async () => {},
      }),
    ).rejects.toMatchObject({ status: 503, kind: "http", retryable: true });
    expect(call).toBe(3);
  });

  it("marks timeout errors as split-eligible", async () => {
    const fetchImpl: FetchLike = () => new Promise(() => {});
    await expect(
      requestTranscription({
        apiKey: "sk-test",
        body: {},
        fetchImpl,
        maxRetries: 1,
        timeoutMs: 20,
      }),
    ).rejects.toMatchObject({ kind: "timeout", splitEligible: true });
  });

  it("marks 413 as split-eligible and does not retry it", async () => {
    let call = 0;
    const fetchImpl: FetchLike = async () => {
      call += 1;
      return jsonResponse(413, { error: "payload too large" });
    };
    await expect(
      requestTranscription({
        apiKey: "sk-test",
        body: {},
        fetchImpl,
        maxRetries: 3,
        backoffBaseMs: 0,
      }),
    ).rejects.toBeInstanceOf(SttRequestError);
    expect(call).toBe(1);
  });
});
