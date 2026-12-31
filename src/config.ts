import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export type ConsensusMode = "majority" | "unanimous";
export type VoiceprintMode = "on" | "off";

export interface MinutesConfig {
  cwd: string;
  openrouterApiKey: string;
  dbPath: string;
  meetingsDir: string;
  personsDir: string;
  language: string;
  sttModels: string[];
  chatModelMerge: string;
  chatModelIdentify: string;
  chatModelReplace: string;
  chunkMaxS: number;
  chunkMinS: number;
  chunkOverlapS: number;
  consensus: ConsensusMode;
  enableListenClip: boolean;
  maxRetries: number;
  voiceprintMode: VoiceprintMode;
  embeddingModel: string;
  embeddingModelPath: string;
  embeddingDim: number;
  embeddingMinTurnS: number;
  voiceprintMatchHigh: number;
  voiceprintMatchGray: number;
  voiceprintMatchMargin: number;
  clusterCosineThreshold: number;
  maxVoiceprintsPerPerson: number;
  autoCreatePersons: boolean;
}

export interface LoadConfigOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  requireApiKey?: boolean;
}

export function parseEnvFile(path: string): Record<string, string> {
  const content = readFileSync(path, "utf8");
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const withoutExport = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = withoutExport.indexOf("=");
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = withoutExport.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/** Merge `.env` from `cwd` with the process environment (process env wins, including empty values). */
export function loadEnv(cwd = process.cwd(), baseEnv: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const envPath = resolve(cwd, ".env");
  const fileEnv = existsSync(envPath) ? parseEnvFile(envPath) : {};
  return { ...fileEnv, ...baseEnv };
}

export function loadConfig(options: LoadConfigOptions = {}): MinutesConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const requireApiKey = options.requireApiKey ?? true;

  const get = (name: string, fallback = ""): string => env[name] ?? fallback;

  const readInt = (name: string, fallback: number, min = 0): number => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    if (!/^-?\d+$/.test(raw.trim())) {
      throw new ConfigError(`${name} deve ser um número inteiro (recebido: "${raw}").`);
    }
    const value = Number.parseInt(raw.trim(), 10);
    if (value < min) {
      throw new ConfigError(`${name} deve ser >= ${min} (recebido: ${value}).`);
    }
    return value;
  };

  const readNumber = (name: string, fallback: number, min?: number, max?: number): number => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const value = Number(raw.trim());
    if (!Number.isFinite(value)) {
      throw new ConfigError(`${name} deve ser um número (recebido: "${raw}").`);
    }
    if (min !== undefined && value < min) {
      throw new ConfigError(`${name} deve ser >= ${min} (recebido: ${value}).`);
    }
    if (max !== undefined && value > max) {
      throw new ConfigError(`${name} deve ser <= ${max} (recebido: ${value}).`);
    }
    return value;
  };

  const readBool = (name: string, fallback: boolean): boolean => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const normalized = raw.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "off"].includes(normalized)) return false;
    throw new ConfigError(`${name} deve ser true ou false (recebido: "${raw}").`);
  };

  const consensusRaw = get("MINUTES_CONSENSUS", "majority").trim() || "majority";
  if (consensusRaw !== "majority" && consensusRaw !== "unanimous") {
    throw new ConfigError(
      `MINUTES_CONSENSUS deve ser "majority" ou "unanimous" (recebido: "${consensusRaw}").`,
    );
  }

  const voiceprintModeRaw = get("MINUTES_VOICEPRINT_MODE", "on").trim() || "on";
  if (voiceprintModeRaw !== "on" && voiceprintModeRaw !== "off") {
    throw new ConfigError(
      `MINUTES_VOICEPRINT_MODE deve ser "on" ou "off" (recebido: "${voiceprintModeRaw}").`,
    );
  }

  const sttModels = get(
    "MINUTES_STT_MODELS",
    "microsoft/mai-transcribe-2,elevenlabs/scribe-v2",
  )
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  if (sttModels.length === 0) {
    throw new ConfigError("MINUTES_STT_MODELS deve listar ao menos um modelo de STT.");
  }

  const openrouterApiKey = get("OPENROUTER_API_KEY").trim();
  if (requireApiKey && !openrouterApiKey) {
    throw new ConfigError(
      "OPENROUTER_API_KEY ausente. Defina a chave em .env ou no ambiente (veja .env.example).",
    );
  }

  const chunkMaxS = readInt("MINUTES_CHUNK_MAX_S", 90, 1);
  const chunkMinS = readInt("MINUTES_CHUNK_MIN_S", 60, 1);
  const chunkOverlapS = readInt("MINUTES_CHUNK_OVERLAP_S", 6, 0);
  if (chunkMinS > chunkMaxS) {
    throw new ConfigError(
      `MINUTES_CHUNK_MIN_S (${chunkMinS}) não pode ser maior que MINUTES_CHUNK_MAX_S (${chunkMaxS}).`,
    );
  }
  if (chunkOverlapS >= chunkMaxS) {
    throw new ConfigError(
      `MINUTES_CHUNK_OVERLAP_S (${chunkOverlapS}) deve ser menor que MINUTES_CHUNK_MAX_S (${chunkMaxS}).`,
    );
  }

  return {
    cwd,
    openrouterApiKey,
    dbPath: resolve(cwd, get("MINUTES_DB", "data/minutes.sqlite").trim() || "data/minutes.sqlite"),
    meetingsDir: resolve(cwd, get("MINUTES_MEETINGS_DIR", "meetings").trim() || "meetings"),
    personsDir: resolve(cwd, get("MINUTES_PERSONS_DIR", "persons").trim() || "persons"),
    language: get("MINUTES_LANGUAGE", "pt").trim(),
    sttModels,
    chatModelMerge:
      get("MINUTES_CHAT_MODEL_MERGE", "deepseek/deepseek-v4.1-flash-1214").trim(),
    chatModelIdentify:
      get("MINUTES_CHAT_MODEL_IDENTIFY", "deepseek/deepseek-v4.1-flash-1214").trim(),
    chatModelReplace: get("MINUTES_CHAT_MODEL_REPLACE").trim(),
    chunkMaxS,
    chunkMinS,
    chunkOverlapS,
    consensus: consensusRaw,
    enableListenClip: readBool("MINUTES_ENABLE_LISTEN_CLIP", false),
    maxRetries: readInt("MINUTES_MAX_RETRIES", 3, 0),
    voiceprintMode: voiceprintModeRaw,
    embeddingModel: get("MINUTES_EMBEDDING_MODEL", "ecapa-tdnn").trim() || "ecapa-tdnn",
    embeddingModelPath: resolve(
      cwd,
      get("MINUTES_EMBEDDING_MODEL_PATH", "models/ecapa-tdnn.onnx").trim() ||
        "models/ecapa-tdnn.onnx",
    ),
    embeddingDim: readInt("MINUTES_EMBEDDING_DIM", 192, 1),
    embeddingMinTurnS: readNumber("MINUTES_EMBEDDING_MIN_TURN_S", 1.5, 0),
    voiceprintMatchHigh: readNumber("MINUTES_VOICEPRINT_MATCH_HIGH", 0.75, 0, 1),
    voiceprintMatchGray: readNumber("MINUTES_VOICEPRINT_MATCH_GRAY", 0.6, 0, 1),
    voiceprintMatchMargin: readNumber("MINUTES_VOICEPRINT_MATCH_MARGIN", 0.08, 0, 1),
    clusterCosineThreshold: readNumber("MINUTES_CLUSTER_COSINE_THRESHOLD", 0.7, 0, 1),
    maxVoiceprintsPerPerson: readInt("MINUTES_MAX_VOICEPRINTS_PER_PERSON", 20, 1),
    autoCreatePersons: readBool("MINUTES_AUTO_CREATE_PERSONS", true),
  };
}

export function embeddingModelKey(model: string): string {
  return model.includes(":") ? model : `${model}:1`;
}
