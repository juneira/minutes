import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { isNodeVersionSupported, runDoctor } from "../src/doctor.js";
import { runCli } from "../src/cli.js";

function makeProject() {
  return mkdtempSync(join(tmpdir(), "minutes-doctor-"));
}

const okProbe = (command: string) => ({ ok: true, detail: `${command} version 1.0` });

describe("doctor", () => {
  it("validates minimum Node version", () => {
    expect(isNodeVersionSupported("v22.19.0")).toBe(true);
    expect(isNodeVersionSupported("v24.22.3")).toBe(true);
    expect(isNodeVersionSupported("v22.18.9")).toBe(false);
    expect(isNodeVersionSupported("v20.11.0")).toBe(false);
    expect(isNodeVersionSupported("not-a-version")).toBe(false);
  });

  it("passes with a valid environment and creates directories on demand", () => {
    const cwd = makeProject();
    const config = loadConfig({
      env: { OPENROUTER_API_KEY: "sk-or-test" },
      cwd,
    });
    const report = runDoctor(config, {
      nodeVersion: "v24.22.3",
      probeCommand: okProbe,
    });

    expect(report.ok).toBe(true);
    expect(report.checks.map((check) => check.name)).toEqual([
      "node",
      "ffmpeg",
      "ffprobe",
      "openrouter_api_key",
      "chat_model_identify",
      "chat_model_merge",
      "meetings_dir",
      "persons_dir",
      "db",
      "embedding_model",
    ]);
    expect(report.checks.every((check) => check.ok)).toBe(true);
    expect(existsSync(config.meetingsDir)).toBe(true);
    expect(existsSync(config.personsDir)).toBe(true);
    expect(existsSync(join(cwd, "data"))).toBe(true);
  });

  it("reports missing OPENROUTER_API_KEY as a failure", () => {
    const cwd = makeProject();
    const config = loadConfig({
      env: { OPENROUTER_API_KEY: "" },
      cwd,
      requireApiKey: false,
    });
    const report = runDoctor(config, {
      nodeVersion: "v24.22.3",
      probeCommand: okProbe,
    });

    expect(report.ok).toBe(false);
    const keyCheck = report.checks.find((check) => check.name === "openrouter_api_key");
    expect(keyCheck?.ok).toBe(false);
    expect(keyCheck?.detail).toContain("OPENROUTER_API_KEY");
  });

  it("reports embedding model status according to mode and file presence", () => {
    const cwd = makeProject();
    const offConfig = loadConfig({
      env: { OPENROUTER_API_KEY: "sk-or-test", MINUTES_VOICEPRINT_MODE: "off" },
      cwd,
    });
    const offReport = runDoctor(offConfig, {
      nodeVersion: "v24.22.3",
      probeCommand: okProbe,
    });
    const offCheck = offReport.checks.find((check) => check.name === "embedding_model");
    expect(offCheck?.ok).toBe(true);
    expect(offCheck?.detail).toContain("off");

    const onConfig = loadConfig({ env: { OPENROUTER_API_KEY: "sk-or-test" }, cwd });
    const missingReport = runDoctor(onConfig, {
      nodeVersion: "v24.22.3",
      probeCommand: okProbe,
    });
    const missingCheck = missingReport.checks.find((check) => check.name === "embedding_model");
    expect(missingCheck?.ok).toBe(true);
    expect(missingCheck?.detail).toContain("aviso");

    const modelPath = join(cwd, "models", "ecapa-tdnn.onnx");
    mkdirSync(join(cwd, "models"), { recursive: true });
    writeFileSync(modelPath, "fake-model");
    const presentReport = runDoctor(onConfig, {
      nodeVersion: "v24.22.3",
      probeCommand: okProbe,
    });
    const presentCheck = presentReport.checks.find((check) => check.name === "embedding_model");
    expect(presentCheck?.ok).toBe(true);
    expect(presentCheck?.detail).toContain(modelPath);
  });

  it("validates MINUTES_CHAT_MODEL_MERGE when configured", () => {
    const cwd = makeProject();
    const validConfig = loadConfig({
      env: {
        OPENROUTER_API_KEY: "sk-or-test",
        MINUTES_CHAT_MODEL_MERGE: "deepseek/deepseek-v4.1-flash-1214",
      },
      cwd,
    });
    const validReport = runDoctor(validConfig, {
      nodeVersion: "v24.22.3",
      probeCommand: okProbe,
    });
    const validCheck = validReport.checks.find((check) => check.name === "chat_model_merge");
    expect(validCheck?.ok).toBe(true);
    expect(validCheck?.detail).toContain("catálogo OpenRouter");

    const invalidConfig = loadConfig({
      env: {
        OPENROUTER_API_KEY: "sk-or-test",
        MINUTES_CHAT_MODEL_MERGE: "invalid/model-does-not-exist",
      },
      cwd,
    });
    const invalidReport = runDoctor(invalidConfig, {
      nodeVersion: "v24.22.3",
      probeCommand: okProbe,
    });
    const invalidCheck = invalidReport.checks.find((check) => check.name === "chat_model_merge");
    expect(invalidCheck?.ok).toBe(false);
    expect(invalidCheck?.detail).toContain("modelo inválido");
  });

  it("reports unsupported Node and missing ffmpeg/ffprobe", () => {
    const cwd = makeProject();
    const config = loadConfig({ env: { OPENROUTER_API_KEY: "sk-or-test" }, cwd });
    const report = runDoctor(config, {
      nodeVersion: "v20.0.0",
      probeCommand: (command) =>
        command === "ffmpeg"
          ? { ok: false, detail: "ffmpeg não encontrado" }
          : okProbe(command),
    });

    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.name === "node")?.ok).toBe(false);
    expect(report.checks.find((check) => check.name === "ffmpeg")?.ok).toBe(false);
    expect(report.checks.find((check) => check.name === "ffprobe")?.ok).toBe(true);
  });
});

describe("cli", () => {
  function captureCli(args: string[], cwd: string, env: Record<string, string | undefined>) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    return runCli(args, {
      cwd,
      env,
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      nodeVersion: "v24.22.3",
      probeCommand: okProbe,
    }).then((code) => ({ code, stdout: stdout.join("\n"), stderr: stderr.join("\n") }));
  }

  it("shows help and exits 0", async () => {
    const result = await captureCli(["--help"], makeProject(), {});
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("doctor");
    expect(result.stdout).toContain("--json");
  });

  it("doctor --json returns valid JSON with consistent exit code", async () => {
    const okResult = await captureCli(
      ["doctor", "--json"],
      makeProject(),
      { OPENROUTER_API_KEY: "sk-or-test" },
    );
    expect(okResult.code).toBe(0);
    const parsed = JSON.parse(okResult.stdout) as { ok: boolean; checks: unknown[] };
    expect(parsed.ok).toBe(true);
    expect(Array.isArray(parsed.checks)).toBe(true);

    const failResult = await captureCli(
      ["doctor", "--json"],
      makeProject(),
      { OPENROUTER_API_KEY: "" },
    );
    expect(failResult.code).toBe(1);
    const failed = JSON.parse(failResult.stdout) as { ok: boolean };
    expect(failed.ok).toBe(false);
  });

  it("rejects unknown commands", async () => {
    const result = await captureCli(["nope"], makeProject(), {});
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Comando desconhecido");
  });

  it("shows a clean error without stack trace for invalid config", async () => {
    const result = await captureCli(
      ["doctor"],
      makeProject(),
      { OPENROUTER_API_KEY: "sk-or-test", MINUTES_MAX_RETRIES: "abc" },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Erro de configuração");
    expect(result.stderr).not.toContain("at ");
  });
});
