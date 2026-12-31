import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  ensurePerson,
  findPersonByNormalizedName,
  forgetPerson,
  getPersonDetails,
  isValidPersonFolder,
  listPersons,
  normalizePersonFolderName,
  normalizePersonMatchKey,
} from "../src/persons/persons.js";
import {
  addVoiceSamples,
  buildVoiceSamples,
  computeVoiceprintsCentroid,
  readVoiceprintsFile,
  voiceSampleId,
  voiceprintsPath,
  writeVoiceprintsFile,
} from "../src/persons/voiceprints.js";
import { loadConfig as _loadConfig } from "../src/config.js";
import { makeTempProject } from "./helpers.js";

const fixture = JSON.parse(
  readFileSync(join(process.cwd(), "test", "fixtures", "voice", "synthetic-embeddings.json"), "utf8"),
) as { model: string; dim: number; vectors: Record<string, number[]> };
const V = fixture.vectors;
const MODEL = fixture.model;
const DIM = fixture.dim;

function configFor(cwd: string) {
  return loadConfig({
    env: { OPENROUTER_API_KEY: "sk-or-test", MINUTES_EMBEDDING_DIM: String(DIM) },
    cwd,
  });
}

describe("persons", () => {
  it("normalizes names into folders and match keys", () => {
    expect(normalizePersonFolderName("João da Silva")).toBe("Joao_Da_Silva");
    expect(normalizePersonFolderName("Marcelo_Marcinio_Pereira_Junior")).toBe(
      "Marcelo_Marcinio_Pereira_Junior",
    );
    expect(normalizePersonFolderName("  ana   júlia  ")).toBe("Ana_Julia");
    expect(normalizePersonMatchKey("João da Silva")).toBe("joao da silva");
    expect(normalizePersonMatchKey("Joao_Da_Silva")).toBe("joao da silva");
    expect(isValidPersonFolder("Joao_Da_Silva")).toBe(true);
    expect(isValidPersonFolder("../etc")).toBe(false);
    expect(isValidPersonFolder(".hidden")).toBe(false);
    expect(isValidPersonFolder("a/b")).toBe(false);
  });

  it("creates people, writes person.json and avoids duplicate folders by alias", () => {
    const cwd = makeTempProject("minutes-persons-");
    const config = configFor(cwd);
    const created = ensurePerson(config, "João da Silva", {
      aliases: ["Joao"],
      createdBy: "manual",
      now: new Date("2026-12-30T12:00:00Z"),
    });
    expect(created).toMatchObject({
      folder: "Joao_Da_Silva",
      displayName: "João da Silva",
      created: true,
    });
    const personJson = JSON.parse(
      readFileSync(join(created.path, "person.json"), "utf8"),
    ) as { displayName: string; aliases: string[]; createdBy: string };
    expect(personJson).toMatchObject({
      displayName: "João da Silva",
      aliases: ["Joao"],
      createdBy: "manual",
    });

    const again = ensurePerson(config, "joao da silva");
    expect(again).toMatchObject({ folder: "Joao_Da_Silva", created: false });
    const viaAlias = ensurePerson(config, "Joao");
    expect(viaAlias).toMatchObject({ folder: "Joao_Da_Silva", created: false });
    expect(findPersonByNormalizedName(config, "JOAO")?.folder).toBe("Joao_Da_Silva");
    expect(listPersons(config).map((person) => person.folder)).toEqual(["Joao_Da_Silva"]);
  });

  it("writes voiceprints atomically with 0600 permissions and reads centroid", () => {
    const cwd = makeTempProject("minutes-persons-");
    const config = configFor(cwd);
    const person = ensurePerson(config, "Pessoa Teste");
    const personDir = join(config.personsDir, person.folder);
    mkdirSync(personDir, { recursive: true });
    const samples = buildVoiceSamples(
      "2026_12_30_test",
      [
        {
          turnId: "t1",
          startS: 0,
          endS: 2,
          vector: V.A!,
          quality: 0.9,
          model: MODEL,
          dim: DIM,
        },
        {
          turnId: "t2",
          startS: 2,
          endS: 4,
          vector: V.B!,
          quality: 0.8,
          model: MODEL,
          dim: DIM,
        },
      ],
      "manual",
    );
    expect(samples[0]!.id).toBe(voiceSampleId("2026_12_30_test", "t1", 0, 2));
    writeVoiceprintsFile(personDir, {
      model: MODEL,
      dim: DIM,
      updatedAt: "2026-12-30T12:00:00Z",
      samples,
    });
    const path = voiceprintsPath(personDir);
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const read = readVoiceprintsFile(path);
    expect(read?.model).toBe(MODEL);
    expect(read?.dim).toBe(DIM);
    expect(read?.samples).toHaveLength(2);
    expect(read?.centroid?.length).toBe(DIM);
    expect(read?.centroid).toEqual(computeVoiceprintsCentroid(samples, DIM));
  });

  it("deduplicates samples by cosine > 0.98, respects max and is idempotent", () => {
    const samples = buildVoiceSamples(
      "m1",
      [
        { turnId: "t1", startS: 0, endS: 2, vector: V.A!, quality: 0.9, model: MODEL, dim: DIM },
      ],
      "manual",
    );
    const first = addVoiceSamples(undefined, {
      model: MODEL,
      dim: DIM,
      samples,
      maxSamples: 2,
      now: new Date("2026-12-30T12:00:00Z"),
    });
    expect(first.samplesAdded).toBe(1);
    expect(first.file.samples).toHaveLength(1);

    const duplicate = buildVoiceSamples(
      "m2",
      [
        { turnId: "t1", startS: 0, endS: 2, vector: V.A_close!, quality: 0.9, model: MODEL, dim: DIM },
        { turnId: "t2", startS: 2, endS: 4, vector: V.B!, quality: 0.9, model: MODEL, dim: DIM },
        { turnId: "t3", startS: 4, endS: 6, vector: V.C!, quality: 0.9, model: MODEL, dim: DIM },
      ],
      "manual",
    );
    const second = addVoiceSamples(first.file, {
      model: MODEL,
      dim: DIM,
      samples: duplicate,
      maxSamples: 2,
      now: new Date("2026-12-31T12:00:00Z"),
    });
    expect(second.samplesAdded).toBe(1);
    expect(second.file.samples).toHaveLength(2);

    const rerun = addVoiceSamples(second.file, {
      model: MODEL,
      dim: DIM,
      samples: duplicate,
      maxSamples: 2,
    });
    expect(rerun.samplesAdded).toBe(0);
    expect(rerun.file).toBe(second.file);

    expect(() =>
      addVoiceSamples(second.file, {
        model: "other:1",
        dim: DIM,
        samples: [],
        maxSamples: 2,
      }),
    ).toThrow(/Incompatible voiceprints/);
  });

  it("forgets voiceprints and optionally the whole folder", () => {
    const cwd = makeTempProject("minutes-persons-");
    const config = configFor(cwd);
    const person = ensurePerson(config, "Pessoa Forget");
    const personDir = join(config.personsDir, person.folder);
    writeVoiceprintsFile(personDir, {
      model: MODEL,
      dim: DIM,
      updatedAt: "2026-12-30T12:00:00Z",
      samples: buildVoiceSamples(
        "m1",
        [{ turnId: "t1", startS: 0, endS: 2, vector: V.A!, quality: 0.9, model: MODEL, dim: DIM }],
        "manual",
      ),
    });
    expect(getPersonDetails(config, person.folder)?.voiceprints?.samples).toHaveLength(1);
    const result = forgetPerson(config, person.folder);
    expect(result).toEqual({ removedVoiceprints: true, deletedFolder: false });
    expect(existsSync(voiceprintsPath(personDir))).toBe(false);
    expect(existsSync(personDir)).toBe(true);

    const deleted = forgetPerson(config, person.folder, { deleteFolder: true });
    expect(deleted.deletedFolder).toBe(true);
    expect(existsSync(personDir)).toBe(false);
    expect(() => forgetPerson(config, person.folder)).toThrow(/Person not found/);
  });

  it("tolerates malformed person.json and voiceprints", () => {
    const cwd = makeTempProject("minutes-persons-");
    const config = configFor(cwd);
    const dir = join(cwd, "persons", "Manual_Pasta");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "person.json"), "{broken");
    writeFileSync(join(dir, "voiceprints.json"), "{broken");
    const summary = listPersons(config)[0]!;
    expect(summary.folder).toBe("Manual_Pasta");
    expect(summary.displayName).toBe("Manual Pasta");
    expect(summary.hasVoiceprints).toBe(true);
    expect(summary.voiceprintCount).toBe(0);
  });
});
