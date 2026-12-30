import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, loadEnv, parseEnvFile } from "../src/config.js";

const validEnv = {
  OPENROUTER_API_KEY: "sk-or-test",
};

describe("config", () => {
  it("fails early with actionable message when OPENROUTER_API_KEY is missing", () => {
    expect(() => loadConfig({ env: {}, cwd: "/tmp/project" })).toThrow(ConfigError);
    try {
      loadConfig({ env: {}, cwd: "/tmp/project" });
    } catch (error) {
      expect((error as Error).message).toContain("OPENROUTER_API_KEY");
      expect((error as Error).message).toContain(".env.example");
    }
  });

  it("allows missing API key when requireApiKey is false (doctor)", () => {
    const config = loadConfig({ env: { OPENROUTER_API_KEY: "" }, cwd: "/tmp/project", requireApiKey: false });
    expect(config.openrouterApiKey).toBe("");
  });

  it("applies documented defaults and resolves paths", () => {
    const config = loadConfig({ env: validEnv, cwd: "/tmp/project" });
    expect(config.dbPath).toBe("/tmp/project/data/minutes.sqlite");
    expect(config.meetingsDir).toBe("/tmp/project/meetings");
    expect(config.personsDir).toBe("/tmp/project/persons");
    expect(config.language).toBe("pt");
    expect(config.sttModels).toEqual([
      "microsoft/mai-transcribe-2",
      "openai/whisper-large-v3-turbo",
      "elevenlabs/scribe-v2",
    ]);
    expect(config.chunkMaxS).toBe(90);
    expect(config.chunkMinS).toBe(60);
    expect(config.chunkOverlapS).toBe(6);
    expect(config.consensus).toBe("majority");
    expect(config.enableListenClip).toBe(false);
    expect(config.maxRetries).toBe(3);
    expect(config.voiceprintMode).toBe("on");
    expect(config.embeddingModel).toBe("ecapa-tdnn");
    expect(config.embeddingDim).toBe(192);
    expect(config.voiceprintMatchHigh).toBe(0.75);
    expect(config.voiceprintMatchGray).toBe(0.6);
    expect(config.voiceprintMatchMargin).toBe(0.08);
    expect(config.clusterCosineThreshold).toBe(0.7);
    expect(config.maxVoiceprintsPerPerson).toBe(20);
    expect(config.autoCreatePersons).toBe(true);
  });

  it("parses custom values", () => {
    const config = loadConfig({
      env: {
        OPENROUTER_API_KEY: "sk-or-test",
        MINUTES_DB: "var/db.sqlite",
        MINUTES_MEETINGS_DIR: "m",
        MINUTES_PERSONS_DIR: "p",
        MINUTES_LANGUAGE: "",
        MINUTES_STT_MODELS: "model-a, model-b",
        MINUTES_CHUNK_MAX_S: "120",
        MINUTES_CHUNK_MIN_S: "80",
        MINUTES_CHUNK_OVERLAP_S: "10",
        MINUTES_CONSENSUS: "unanimous",
        MINUTES_ENABLE_LISTEN_CLIP: "true",
        MINUTES_VOICEPRINT_MODE: "off",
        MINUTES_AUTO_CREATE_PERSONS: "false",
      },
      cwd: "/tmp/project",
    });
    expect(config.dbPath).toBe("/tmp/project/var/db.sqlite");
    expect(config.meetingsDir).toBe("/tmp/project/m");
    expect(config.personsDir).toBe("/tmp/project/p");
    expect(config.language).toBe("");
    expect(config.sttModels).toEqual(["model-a", "model-b"]);
    expect(config.chunkMaxS).toBe(120);
    expect(config.consensus).toBe("unanimous");
    expect(config.enableListenClip).toBe(true);
    expect(config.voiceprintMode).toBe("off");
    expect(config.autoCreatePersons).toBe(false);
  });

  it("rejects invalid numeric, boolean and enum values", () => {
    expect(() =>
      loadConfig({ env: { ...validEnv, MINUTES_MAX_RETRIES: "abc" }, cwd: "/tmp/project" }),
    ).toThrow(/MINUTES_MAX_RETRIES/);
    expect(() =>
      loadConfig({ env: { ...validEnv, MINUTES_CONSENSUS: "weird" }, cwd: "/tmp/project" }),
    ).toThrow(/MINUTES_CONSENSUS/);
    expect(() =>
      loadConfig({ env: { ...validEnv, MINUTES_AUTO_CREATE_PERSONS: "maybe" }, cwd: "/tmp/project" }),
    ).toThrow(/MINUTES_AUTO_CREATE_PERSONS/);
    expect(() =>
      loadConfig({
        env: { ...validEnv, MINUTES_CHUNK_MIN_S: "100", MINUTES_CHUNK_MAX_S: "90" },
        cwd: "/tmp/project",
      }),
    ).toThrow(/MINUTES_CHUNK_MIN_S/);
    expect(() =>
      loadConfig({ env: { ...validEnv, MINUTES_VOICEPRINT_MATCH_HIGH: "1.5" }, cwd: "/tmp/project" }),
    ).toThrow(/MINUTES_VOICEPRINT_MATCH_HIGH/);
  });

  it("parses .env files and lets process env override them (including empty values)", () => {
    const dir = mkdtempSync(join(tmpdir(), "minutes-env-"));
    writeFileSync(
      join(dir, ".env"),
      [
        "# comment",
        "OPENROUTER_API_KEY=sk-or-from-file",
        'MINUTES_LANGUAGE="en"',
        "export MINUTES_MAX_RETRIES=5",
        "INVALID LINE",
      ].join("\n"),
    );
    expect(parseEnvFile(join(dir, ".env"))).toEqual({
      OPENROUTER_API_KEY: "sk-or-from-file",
      MINUTES_LANGUAGE: "en",
      MINUTES_MAX_RETRIES: "5",
    });

    const merged = loadEnv(dir, { OPENROUTER_API_KEY: "" });
    expect(merged.OPENROUTER_API_KEY).toBe("");
    expect(merged.MINUTES_LANGUAGE).toBe("en");
    expect(merged.MINUTES_MAX_RETRIES).toBe("5");
  });
});
