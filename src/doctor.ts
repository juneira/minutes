import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { MinutesConfig } from "./config.js";
import { validateOpenRouterChatModel } from "./agents/models.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

export interface CommandProbeResult {
  ok: boolean;
  detail: string;
}

export interface DoctorOptions {
  nodeVersion?: string;
  probeCommand?: (command: string) => CommandProbeResult;
}

export const MIN_NODE_VERSION = "22.19.0";

export function parseNodeVersion(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isNodeVersionSupported(version: string, minimum = MIN_NODE_VERSION): boolean {
  const current = parseNodeVersion(version);
  const min = parseNodeVersion(minimum);
  if (!current || !min) return false;
  for (let i = 0; i < 3; i += 1) {
    if (current[i]! > min[i]!) return true;
    if (current[i]! < min[i]!) return false;
  }
  return true;
}

function defaultProbeCommand(command: string): CommandProbeResult {
  const result = spawnSync(command, ["-version"], { encoding: "utf8" });
  if (result.error) {
    const message = result.error.message || String(result.error);
    return { ok: false, detail: `não foi possível executar "${command}": ${message}` };
  }
  if (result.status !== 0) {
    const output = (result.stderr || result.stdout || "").trim().split(/\r?\n/)[0] ?? "";
    return {
      ok: false,
      detail: `"${command} -version" saiu com código ${result.status}${output ? `: ${output}` : ""}`,
    };
  }
  const firstLine = (result.stdout || "").trim().split(/\r?\n/)[0] ?? "";
  return { ok: true, detail: firstLine || `${command} encontrado` };
}

function checkWritableDirectory(path: string, label: string): DoctorCheck {
  try {
    mkdirSync(path, { recursive: true });
    const stats = statSync(path);
    if (!stats.isDirectory()) {
      return { name: label, ok: false, detail: `${path} existe mas não é um diretório` };
    }
    accessSync(path, constants.R_OK | constants.W_OK);
    return { name: label, ok: true, detail: `${path} (criável/gravável)` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { name: label, ok: false, detail: `não foi possível criar/gravar em ${path}: ${message}` };
  }
}

function checkSqlitePath(dbPath: string): DoctorCheck {
  try {
    const parent = dirname(dbPath);
    mkdirSync(parent, { recursive: true });
    accessSync(parent, constants.R_OK | constants.W_OK);
    if (existsSync(dbPath)) {
      const stats = statSync(dbPath);
      if (!stats.isFile()) {
        return { name: "db", ok: false, detail: `${dbPath} existe mas não é um arquivo` };
      }
      accessSync(dbPath, constants.R_OK | constants.W_OK);
      return { name: "db", ok: true, detail: `${dbPath} (arquivo gravável)` };
    }
    return { name: "db", ok: true, detail: `${dbPath} (diretório pai gravável)` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { name: "db", ok: false, detail: `não foi possível preparar ${dbPath}: ${message}` };
  }
}

export function runDoctor(config: MinutesConfig, options: DoctorOptions = {}): DoctorReport {
  const nodeVersion = options.nodeVersion ?? process.version;
  const probeCommand = options.probeCommand ?? defaultProbeCommand;

  const checks: DoctorCheck[] = [];

  const nodeOk = isNodeVersionSupported(nodeVersion);
  checks.push({
    name: "node",
    ok: nodeOk,
    detail: nodeOk
      ? `${nodeVersion} (>= ${MIN_NODE_VERSION})`
      : `${nodeVersion} não atende o mínimo ${MIN_NODE_VERSION}`,
  });

  for (const command of ["ffmpeg", "ffprobe"]) {
    const probe = probeCommand(command);
    checks.push({
      name: command,
      ok: probe.ok,
      detail: probe.ok ? probe.detail : probe.detail,
    });
  }

  const keyPresent = config.openrouterApiKey.trim().length > 0;
  checks.push({
    name: "openrouter_api_key",
    ok: keyPresent,
    detail: keyPresent
      ? "OPENROUTER_API_KEY definida"
      : "OPENROUTER_API_KEY ausente (defina em .env ou no ambiente)",
  });

  if (!config.chatModelIdentify.trim()) {
    checks.push({
      name: "chat_model_identify",
      ok: true,
      detail: "MINUTES_CHAT_MODEL_IDENTIFY não configurado (obrigatório apenas no identify real)",
    });
  } else {
    const validation = validateOpenRouterChatModel(config.chatModelIdentify);
    checks.push({
      name: "chat_model_identify",
      ok: validation.ok,
      detail: validation.ok
        ? `${config.chatModelIdentify.trim()} (catálogo OpenRouter)`
        : `modelo inválido: ${validation.reason ?? config.chatModelIdentify}`,
    });
  }

  if (!config.chatModelMerge.trim()) {
    checks.push({
      name: "chat_model_merge",
      ok: true,
      detail: "MINUTES_CHAT_MODEL_MERGE não configurado (obrigatório apenas no merge real)",
    });
  } else {
    const validation = validateOpenRouterChatModel(config.chatModelMerge);
    checks.push({
      name: "chat_model_merge",
      ok: validation.ok,
      detail: validation.ok
        ? `${config.chatModelMerge.trim()} (catálogo OpenRouter)`
        : `modelo inválido: ${validation.reason ?? config.chatModelMerge}`,
    });
  }

  checks.push(checkWritableDirectory(config.meetingsDir, "meetings_dir"));
  checks.push(checkWritableDirectory(config.personsDir, "persons_dir"));
  checks.push(checkSqlitePath(config.dbPath));

  if (config.voiceprintMode === "off") {
    checks.push({
      name: "embedding_model",
      ok: true,
      detail: "MINUTES_VOICEPRINT_MODE=off (embeddings locais desativados)",
    });
  } else if (existsSync(config.embeddingModelPath)) {
    checks.push({
      name: "embedding_model",
      ok: true,
      detail: `${config.embeddingModelPath} (modelo local encontrado)`,
    });
  } else {
    checks.push({
      name: "embedding_model",
      ok: true,
      detail: `aviso: modelo não encontrado em ${config.embeddingModelPath}; link usará fallback sem biometria`,
    });
  }

  return { ok: checks.every((check) => check.ok), checks };
}
