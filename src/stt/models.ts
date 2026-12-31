export interface SttModelConfig {
  modelId: string;
  vendor: string;
  provider: string;
  diarize: boolean;
  supportsKeyterms: boolean;
  referenceCostPerSecond: number;
}

export const STT_MODEL_CONFIGS: Record<string, SttModelConfig> = {
  "microsoft/mai-transcribe-2": {
    modelId: "microsoft/mai-transcribe-2",
    vendor: "microsoft",
    provider: "azure",
    diarize: true,
    supportsKeyterms: true,
    referenceCostPerSecond: 0.0000278,
  },
  "openai/whisper-large-v3-turbo": {
    modelId: "openai/whisper-large-v3-turbo",
    vendor: "openai",
    provider: "openai",
    diarize: false,
    supportsKeyterms: false,
    referenceCostPerSecond: 0.000003,
  },
  "elevenlabs/scribe-v2": {
    modelId: "elevenlabs/scribe-v2",
    vendor: "elevenlabs",
    provider: "elevenlabs",
    diarize: true,
    supportsKeyterms: true,
    referenceCostPerSecond: 0.000061,
  },
};

export function getSttModelConfig(modelId: string): SttModelConfig {
  const config = STT_MODEL_CONFIGS[modelId];
  if (!config) {
    throw new Error(`Unsupported STT model: ${modelId}`);
  }
  return config;
}

function sanitizeModelPart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function modelArtifactFileName(modelId: string): string {
  const parts = modelId.split("/");
  if (parts.length >= 2) {
    const vendor = sanitizeModelPart(parts[0]!);
    const rest = sanitizeModelPart(parts.slice(1).join("_"));
    return `${vendor}__${rest}.json`;
  }
  return `${sanitizeModelPart(modelId)}.json`;
}

export interface SttRequestParamsInput {
  language: string;
  keyterms?: string[];
}

export function modelRequestParams(
  modelId: string,
  input: SttRequestParamsInput,
): Record<string, unknown> {
  const config = getSttModelConfig(modelId);
  const params: Record<string, unknown> = {
    language: input.language,
    diarize: config.diarize,
  };
  if (config.supportsKeyterms) {
    params.keyterms = input.keyterms ?? [];
  }
  return params;
}

export interface BuildSttRequestBodyInput extends SttRequestParamsInput {
  audioBase64: string;
  audioFormat?: string;
}

export function buildSttRequestBody(
  modelId: string,
  input: BuildSttRequestBodyInput,
): Record<string, unknown> {
  const config = getSttModelConfig(modelId);
  const keyterms = input.keyterms ?? [];
  const body: Record<string, unknown> = {
    model: modelId,
    input_audio: {
      data: input.audioBase64,
      format: input.audioFormat ?? "mp3",
    },
    response_format: "verbose_json",
    timestamp_granularities: ["segment", "word"],
  };
  if (input.language) body.language = input.language;

  if (modelId === "microsoft/mai-transcribe-2") {
    body.provider = {
      only: ["azure"],
      options: { azure: { diarization: { enabled: true } } },
    };
    if (keyterms.length > 0) body.keyterms = keyterms;
  } else if (modelId === "elevenlabs/scribe-v2") {
    body.diarize = true;
    if (keyterms.length > 0) body.keyterms = keyterms;
  } else if (modelId === "openai/whisper-large-v3-turbo") {
    // Whisper does not support diarization or keyterms on OpenRouter.
  } else if (config.supportsKeyterms && keyterms.length > 0) {
    body.keyterms = keyterms;
  }
  return body;
}
