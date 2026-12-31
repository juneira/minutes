import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { MinutesConfig } from "../config.js";
import { atomicWriteJson } from "../paths.js";
import {
  readVoiceprintsFile,
  voiceprintsCompatible,
  voiceprintsPath,
  type VoiceprintsFile,
} from "./voiceprints.js";

export interface PersonJson {
  displayName: string;
  aliases: string[];
  role?: string;
  notes?: string;
  createdBy?: "auto" | "manual";
  createdAt?: string;
  sourceMeetingId?: string;
}

export interface PersonSummary {
  folder: string;
  displayName: string;
  aliases: string[];
  role?: string;
  path: string;
  hasVoiceprints: boolean;
  voiceprintCount: number;
  voiceprintModel?: string;
  voiceprintDim?: number;
}

export interface PersonDetails {
  person: PersonSummary;
  personJson?: PersonJson;
  voiceprints?: VoiceprintsFile;
}

export function normalizePersonFolderName(value: string): string {
  const stripped = value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  const words = stripped
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase());
  return words.join("_");
}

export function normalizePersonMatchKey(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function isValidPersonFolder(folder: string): boolean {
  if (!folder || folder.trim() === "") return false;
  if (folder.startsWith(".") || folder.includes("..")) return false;
  if (/[\\/]/.test(folder) || folder.includes("\0")) return false;
  return true;
}

export function assertValidPersonFolder(folder: string): void {
  if (!isValidPersonFolder(folder)) {
    throw new Error(`Invalid person folder: ${folder}`);
  }
}

export function personDirFor(config: MinutesConfig, folder: string): string {
  assertValidPersonFolder(folder);
  return join(config.personsDir, folder);
}

export function readPersonJson(personDir: string): PersonJson | undefined {
  const path = join(personDir, "person.json");
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<PersonJson>;
    if (!parsed || typeof parsed !== "object") return undefined;
    const displayName =
      typeof parsed.displayName === "string" && parsed.displayName.trim()
        ? parsed.displayName.trim()
        : undefined;
    if (!displayName) return undefined;
    return {
      displayName,
      aliases: Array.isArray(parsed.aliases)
        ? parsed.aliases.filter((alias): alias is string => typeof alias === "string")
        : [],
      ...(typeof parsed.role === "string" ? { role: parsed.role } : {}),
      ...(typeof parsed.notes === "string" ? { notes: parsed.notes } : {}),
      ...(parsed.createdBy === "auto" || parsed.createdBy === "manual"
        ? { createdBy: parsed.createdBy }
        : {}),
      ...(typeof parsed.createdAt === "string" ? { createdAt: parsed.createdAt } : {}),
      ...(typeof parsed.sourceMeetingId === "string"
        ? { sourceMeetingId: parsed.sourceMeetingId }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export function writePersonJson(personDir: string, person: PersonJson): void {
  mkdirSync(personDir, { recursive: true, mode: 0o700 });
  atomicWriteJson(
    join(personDir, "person.json"),
    {
      displayName: person.displayName,
      aliases: person.aliases,
      ...(person.role ? { role: person.role } : {}),
      ...(person.notes ? { notes: person.notes } : {}),
      ...(person.createdBy ? { createdBy: person.createdBy } : {}),
      ...(person.createdAt ? { createdAt: person.createdAt } : {}),
      ...(person.sourceMeetingId ? { sourceMeetingId: person.sourceMeetingId } : {}),
    },
    0o600,
  );
}

function buildPersonSummary(config: MinutesConfig, folder: string): PersonSummary | undefined {
  const path = join(config.personsDir, folder);
  if (!existsSync(path) || !statSync(path).isDirectory()) return undefined;
  const personJson = readPersonJson(path);
  const voiceprints = readVoiceprintsFile(voiceprintsPath(path));
  const displayName = personJson?.displayName ?? folder.replace(/_/g, " ");
  return {
    folder,
    displayName,
    aliases: personJson?.aliases ?? [],
    ...(personJson?.role ? { role: personJson.role } : {}),
    path,
    hasVoiceprints: existsSync(voiceprintsPath(path)),
    voiceprintCount: voiceprints?.samples.length ?? 0,
    ...(voiceprints ? { voiceprintModel: voiceprints.model, voiceprintDim: voiceprints.dim } : {}),
  };
}

export function listPersons(config: MinutesConfig): PersonSummary[] {
  if (!existsSync(config.personsDir)) return [];
  const results: PersonSummary[] = [];
  for (const name of readdirSync(config.personsDir).sort()) {
    if (name.startsWith(".")) continue;
    if (!isValidPersonFolder(name)) continue;
    const summary = buildPersonSummary(config, name);
    if (summary) results.push(summary);
  }
  return results;
}

export function findPersonByNormalizedName(
  config: MinutesConfig,
  name: string,
): PersonSummary | undefined {
  const key = normalizePersonMatchKey(name);
  if (!key) return undefined;
  return listPersons(config).find((person) => {
    const keys = [
      normalizePersonMatchKey(person.folder),
      normalizePersonMatchKey(person.displayName),
      ...person.aliases.map((alias) => normalizePersonMatchKey(alias)),
    ];
    return keys.includes(key);
  });
}

export function getPerson(config: MinutesConfig, folder: string): PersonSummary | undefined {
  if (!isValidPersonFolder(folder)) return undefined;
  return buildPersonSummary(config, folder);
}

export function getPersonDetails(config: MinutesConfig, folder: string): PersonDetails | undefined {
  const summary = getPerson(config, folder);
  if (!summary) return undefined;
  const path = join(config.personsDir, folder);
  return {
    person: summary,
    personJson: readPersonJson(path),
    voiceprints: readVoiceprintsFile(voiceprintsPath(path)),
  };
}

export interface EnsurePersonResult {
  folder: string;
  displayName: string;
  created: boolean;
  path: string;
}

export function ensurePerson(
  config: MinutesConfig,
  input: string,
  options: {
    createdBy?: "auto" | "manual";
    sourceMeetingId?: string;
    aliases?: string[];
    now?: Date;
  } = {},
): EnsurePersonResult {
  const existing = findPersonByNormalizedName(config, input);
  if (existing) {
    return {
      folder: existing.folder,
      displayName: existing.displayName,
      created: false,
      path: existing.path,
    };
  }
  const folder = normalizePersonFolderName(input);
  if (!folder) throw new Error(`Invalid person name: ${input}`);
  const path = join(config.personsDir, folder);
  if (existsSync(path)) {
    const summary = buildPersonSummary(config, folder);
    if (summary) {
      return {
        folder,
        displayName: summary.displayName,
        created: false,
        path,
      };
    }
  }
  const displayName = input.includes(" ") ? input.trim() : input.replace(/_/g, " ");
  const personJson: PersonJson = {
    displayName,
    aliases: options.aliases ?? [],
    createdBy: options.createdBy ?? "manual",
    createdAt: (options.now ?? new Date()).toISOString(),
    ...(options.sourceMeetingId ? { sourceMeetingId: options.sourceMeetingId } : {}),
  };
  mkdirSync(path, { recursive: true, mode: 0o700 });
  writePersonJson(path, personJson);
  return { folder, displayName, created: true, path };
}

export function readVoiceprintsForPerson(
  config: MinutesConfig,
  folder: string,
  model: string,
  dim: number,
): { file?: VoiceprintsFile; compatible: boolean } {
  assertValidPersonFolder(folder);
  const file = readVoiceprintsFile(voiceprintsPath(join(config.personsDir, folder)));
  if (!file) return { compatible: true };
  return { file, compatible: voiceprintsCompatible(file, model, dim) };
}

export function forgetPerson(
  config: MinutesConfig,
  folder: string,
  options: { deleteFolder?: boolean } = {},
): { removedVoiceprints: boolean; deletedFolder: boolean } {
  assertValidPersonFolder(folder);
  const path = join(config.personsDir, folder);
  if (!existsSync(path)) {
    throw new Error(`Person not found: ${folder}`);
  }
  const vpPath = voiceprintsPath(path);
  let removedVoiceprints = false;
  if (existsSync(vpPath)) {
    unlinkSync(vpPath);
    removedVoiceprints = true;
  }
  let deletedFolder = false;
  if (options.deleteFolder) {
    rmSync(path, { recursive: true, force: true });
    deletedFolder = true;
  }
  return { removedVoiceprints, deletedFolder };
}
