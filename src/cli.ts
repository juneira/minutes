#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { ConfigError, loadConfig, loadEnv } from "./config.js";
import { runDoctor, type CommandProbeResult } from "./doctor.js";

const VERSION = "0.1.0";

export interface CliIO {
  env: Record<string, string | undefined>;
  cwd: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  nodeVersion?: string;
  probeCommand?: (command: string) => CommandProbeResult;
}

const HELP = `minutes — pipeline durável de transcrições de reuniões

Uso:
  minutes <comando> [opções]

Comandos disponíveis:
  doctor [--json]   Diagnóstico do ambiente (Node, ffmpeg/ffprobe,
                    OPENROUTER_API_KEY, diretórios e caminho do SQLite)

Opções:
  -h, --help        Exibe esta ajuda
  -v, --version     Exibe a versão

Exemplos:
  npm run minutes -- --help
  npm run minutes -- doctor
  npm run minutes -- doctor --json`;

export async function runCli(argv: string[], io: Partial<CliIO> = {}): Promise<number> {
  const out = io.stdout ?? ((line: string) => console.log(line));
  const err = io.stderr ?? ((line: string) => console.error(line));
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? loadEnv(cwd);

  const [command, ...rest] = argv;

  if (!command || command === "--help" || command === "-h" || command === "help") {
    out(HELP);
    return 0;
  }

  if (command === "--version" || command === "-v" || command === "version") {
    out(`minutes ${VERSION}`);
    return 0;
  }

  if (command === "doctor") {
    const allowed = new Set(["--json"]);
    const unknown = rest.find((arg) => !allowed.has(arg));
    if (unknown) {
      err(`Opção desconhecida para doctor: ${unknown}`);
      err("Uso: minutes doctor [--json]");
      return 2;
    }
    const json = rest.includes("--json");

    try {
      const config = loadConfig({ env, cwd, requireApiKey: false });
      const report = runDoctor(config, {
        nodeVersion: io.nodeVersion,
        probeCommand: io.probeCommand,
      });

      if (json) {
        out(JSON.stringify(report, null, 2));
      } else {
        out("minutes doctor");
        for (const check of report.checks) {
          out(`${check.ok ? "[OK]   " : "[FALHA]"} ${check.name}: ${check.detail}`);
        }
        const passed = report.checks.filter((check) => check.ok).length;
        out("");
        out(
          report.ok
            ? `Ambiente OK (${passed}/${report.checks.length} verificações).`
            : `Ambiente com problemas (${passed}/${report.checks.length} verificações OK).`,
        );
      }
      return report.ok ? 0 : 1;
    } catch (error) {
      if (error instanceof ConfigError) {
        err(`Erro de configuração: ${error.message}`);
        return 1;
      }
      throw error;
    }
  }

  err(`Comando desconhecido: ${command}`);
  err("Use `minutes --help` para ver os comandos disponíveis.");
  return 2;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isMainModule()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      if (error instanceof ConfigError) {
        console.error(`Erro de configuração: ${error.message}`);
      } else {
        console.error(error instanceof Error ? error.message : String(error));
      }
      process.exitCode = 1;
    });
}
