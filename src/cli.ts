#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ConfigError, loadConfig, loadEnv } from "./config.js";
import { UserError } from "./errors.js";
import { runDoctor, type CommandProbeResult } from "./doctor.js";
import {
  getMeeting,
  ingestAudio,
  listMeetings,
  summarizeMeeting,
  type MeetingRecord,
} from "./ingest.js";
import { prepareMeeting, readManifest } from "./prepare.js";
import { transcribeMeeting } from "./transcribe.js";
import { alignMeeting, readAlignment } from "./align.js";
import type { AlignmentResult } from "./pipeline/alignment-types.js";
import { linkMeeting } from "./link.js";
import {
  forgetPerson,
  getPersonDetails,
  listPersons,
} from "./persons/persons.js";
import { enrollCluster } from "./persons/enroll.js";
import { mergeMeeting } from "./merge.js";
import { identifyMeeting, setSpeakerInMeeting } from "./identify.js";
import { readSpeakerMapFile } from "./agents/identify.js";
import { validateSpeakerMap } from "./speakers/speaker-map.js";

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
  doctor [--json]                              Diagnóstico do ambiente
  ingest <audio> [--date YYYY-MM-DD]           Ingere um áudio (idempotente)
  prepare <meetingId> [--force]                Normaliza e planeja chunks
  transcribe <meetingId> [--models a,b] [--fake]  Transcreve nos modelos STT
  align <meetingId>                            Gera turnos/candidatos em alignment.json
  link <meetingId> [--force]                   Embeddings locais, clusters e match da galeria
  merge <meetingId> [--fake]                   Consolida transcript.merged.md + merge_report.json
  identify <meetingId> [--fake]                Identifica falantes e gera speaker_map.json
  speakers list <meetingId> [--json]           Lista speakers/mapa da reunião
  speakers set <meetingId> "Person N" <Pasta> [--no-enroll]  Revisão humana
  persons list [--json]                        Lista pessoas cadastradas
  persons show <Pasta> [--json]                Detalha pessoa/voiceprints (sem vetores)
  persons enroll <meetingId> <clusterId> <Pasta>  Cadastra cluster na pessoa
  persons forget <Pasta> [--delete-folder]     Remove voiceprints (LGPD)
  status [meetingId] [--json]                  Lista status/fase/custo
  show <meetingId> [--format json|manifest|alignment|clusters]  Exibe o MeetingDoc/artefatos

Opções:
  -h, --help        Exibe esta ajuda
  -v, --version     Exibe a versão

Exemplos:
  npm run minutes -- --help
  npm run minutes -- doctor --json
  npm run minutes -- ingest ./reuniao.mp3 --date 2026-12-30
  npm run minutes -- prepare 2026_12_30_a1b2c3d4
  npm run minutes -- transcribe 2026_12_30_a1b2c3d4 --fake
  npm run minutes -- align 2026_12_30_a1b2c3d4
  npm run minutes -- link 2026_12_30_a1b2c3d4
  npm run minutes -- merge 2026_12_30_a1b2c3d4 --fake
  npm run minutes -- identify 2026_12_30_a1b2c3d4 --fake
  npm run minutes -- speakers list 2026_12_30_a1b2c3d4
  npm run minutes -- persons list
  npm run minutes -- status --json
  npm run minutes -- show 2026_12_30_a1b2c3d4 --format manifest`;

function formatCost(costUsd: number): string {
  return `$${costUsd.toFixed(4)}`;
}

function printMeetingDetail(record: MeetingRecord, cwd: string, out: (line: string) => void): void {
  const doc = record.doc;
  out(`meetingId: ${doc.meetingId}`);
  out(`date: ${doc.date}`);
  out(`status: ${doc.status}`);
  out(`folder: ${doc.folder}`);
  out(`audio: ${doc.audio.path}`);
  out(`audio.sha256: ${doc.audio.sha256}`);
  out(`audio.format: ${doc.audio.format}`);
  out(`audio.sizeBytes: ${doc.audio.sizeBytes}`);
  out(`costUsd: ${formatCost(doc.costUsd)}`);
  if (doc.pipelineTaskId !== undefined) out(`pipelineTaskId: ${doc.pipelineTaskId}`);
  if (doc.merge) {
    out(
      `merge: ${doc.merge.turns} turno(s), ${doc.merge.consensusTurns} resolvido(s), ` +
        `${doc.merge.notUnderstoodTurns} [não entendido]`,
    );
  }
  if (doc.error) out(`error: [${doc.error.phase}] ${doc.error.message}`);
  const absoluteAudio = resolve(cwd, doc.audio.path);
  out(`audio.exists: ${existsSync(absoluteAudio) ? "sim" : "não"}`);
}

function printAlignmentSummary(
  alignment: AlignmentResult,
  out: (line: string) => void,
): void {
  const incompleteTurns = alignment.turns.filter(
    (turn) => Object.keys(turn.candidates).length < alignment.models.length,
  ).length;
  out(`meetingId: ${alignment.meetingId}`);
  out(`turnCount: ${alignment.turnCount}`);
  out(`models: ${alignment.models.map((model) => model.model).join(", ")}`);
  out(`primaryDiarizer: ${alignment.primaryDiarizer ?? "nenhum"}`);
  out(`secondaryDiarizer: ${alignment.secondaryDiarizer ?? "nenhum"}`);
  out(`fallback: ${alignment.fallback ? "sim" : "não"}`);
  out(`confidence: ${alignment.confidence}`);
  out(`speakerCount: ${alignment.speakerCount}`);
  out(`incompleteTurns: ${incompleteTurns}/${alignment.turnCount}`);
  out(`warnings: ${alignment.warnings.length}`);
  for (const warning of alignment.warnings) out(`  - ${warning}`);
  out("sample:");
  for (const turn of alignment.turns.slice(0, 5)) {
    out(
      `  ${turn.turnId} [${turn.startS.toFixed(3)}-${turn.endS.toFixed(3)}] ` +
        `labels=${JSON.stringify(turn.localLabels)} agreement=${turn.speakerAgreement}`,
    );
    for (const [modelId, candidate] of Object.entries(turn.candidates)) {
      out(`    ${modelId} (${candidate.source}): ${candidate.text}`);
    }
  }
}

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

  const loadLocalConfig = () => loadConfig({ env, cwd, requireApiKey: false });

  try {
    if (command === "doctor") {
      const allowed = new Set(["--json"]);
      const unknown = rest.find((arg) => !allowed.has(arg));
      if (unknown) {
        err(`Opção desconhecida para doctor: ${unknown}`);
        err("Uso: minutes doctor [--json]");
        return 2;
      }
      const json = rest.includes("--json");
      const config = loadLocalConfig();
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
    }

    if (command === "ingest") {
      let date: string | undefined;
      let audioArg: string | undefined;
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        if (arg === "--date") {
          const value = rest[i + 1];
          if (!value || value.startsWith("--")) {
            err("Opção --date exige um valor no formato YYYY-MM-DD.");
            return 2;
          }
          date = value;
          i += 1;
        } else if (arg.startsWith("--date=")) {
          date = arg.slice("--date=".length);
        } else if (arg.startsWith("-")) {
          err(`Opção desconhecida para ingest: ${arg}`);
          return 2;
        } else if (!audioArg) {
          audioArg = arg;
        } else {
          err(`Argumento inesperado para ingest: ${arg}`);
          return 2;
        }
      }
      if (!audioArg) {
        err("Uso: minutes ingest <audio> [--date YYYY-MM-DD]");
        return 2;
      }
      const config = loadLocalConfig();
      const result = await ingestAudio(config, { audioPath: audioArg, date });
      out(result.meetingId);
      return 0;
    }

    if (command === "prepare") {
      let force = false;
      let meetingId: string | undefined;
      for (const arg of rest) {
        if (arg === "--force") {
          force = true;
        } else if (arg.startsWith("-")) {
          err(`Opção desconhecida para prepare: ${arg}`);
          return 2;
        } else if (!meetingId) {
          meetingId = arg;
        } else {
          err(`Argumento inesperado para prepare: ${arg}`);
          return 2;
        }
      }
      if (!meetingId) {
        err("Uso: minutes prepare <meetingId> [--force]");
        return 2;
      }
      const config = loadLocalConfig();
      const result = await prepareMeeting(config, meetingId, { force });
      if (result.prepared) {
        out(
          `Preparado ${result.meetingId}: ${result.manifest.chunks.length} chunk(s) em ` +
            `meetings/${result.doc.folder}/${"derived/manifest.json"}`,
        );
      } else {
        out(
          `${result.meetingId} já está preparado: ${result.manifest.chunks.length} chunk(s) ` +
            "(use --force para refazer)",
        );
      }
      return 0;
    }

    if (command === "transcribe") {
      let fake = false;
      let meetingId: string | undefined;
      let models: string[] | undefined;
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        if (arg === "--fake") {
          fake = true;
        } else if (arg === "--models") {
          const value = rest[i + 1];
          if (!value || value.startsWith("--")) {
            err("Opção --models exige uma lista separada por vírgulas.");
            return 2;
          }
          models = value.split(",").map((item) => item.trim()).filter(Boolean);
          i += 1;
        } else if (arg.startsWith("--models=")) {
          models = arg
            .slice("--models=".length)
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean);
        } else if (arg.startsWith("-")) {
          err(`Opção desconhecida para transcribe: ${arg}`);
          return 2;
        } else if (!meetingId) {
          meetingId = arg;
        } else {
          err(`Argumento inesperado para transcribe: ${arg}`);
          return 2;
        }
      }
      if (!meetingId) {
        err("Uso: minutes transcribe <meetingId> [--models a,b,c] [--fake]");
        return 2;
      }
      const config = loadLocalConfig();
      const result = await transcribeMeeting(config, meetingId, {
        fake,
        ...(models ? { models } : {}),
        ...(env.MINUTES_STT_FIXTURES_DIR ? { fixturesDir: env.MINUTES_STT_FIXTURES_DIR } : {}),
      });
      out(
        `Reunião ${result.meetingId}: ${result.status}${result.degraded ? " (degradado)" : ""}`,
      );
      for (const [modelId, summary] of Object.entries(result.models)) {
        const detail = summary.artifact
          ? ` -> ${summary.artifact}`
          : summary.error
            ? ` (${summary.error})`
            : "";
        const cost = summary.usage ? ` [${formatCost(summary.usage.costUsd)}]` : "";
        out(`  ${modelId}: ${summary.status}${detail}${cost}`);
      }
      out(`Custo total: ${formatCost(result.costUsd)}`);
      for (const warning of result.warnings) {
        err(`[aviso] ${warning}`);
      }
      return result.status === "failed" ? 1 : 0;
    }

    if (command === "identify") {
      let fake = false;
      let meetingId: string | undefined;
      for (const arg of rest) {
        if (arg === "--fake") {
          fake = true;
        } else if (arg.startsWith("-")) {
          err(`Opção desconhecida para identify: ${arg}`);
          return 2;
        } else if (!meetingId) {
          meetingId = arg;
        } else {
          err(`Argumento inesperado para identify: ${arg}`);
          return 2;
        }
      }
      if (!meetingId) {
        err("Uso: minutes identify <meetingId> [--fake]");
        return 2;
      }
      const config = loadLocalConfig();
      const result = await identifyMeeting(config, meetingId, { fake });
      const identified = result.speakerMap.speakers.filter((s) => s.personFolder).length;
      out(
        `Identify ${result.meetingId} (${result.mode}): ${identified}/${result.speakerMap.speakers.length} identificado(s), ` +
          `${result.speakerMap.unmatchedNames.length} nome(s) não casado(s) -> ` +
          `meetings/${result.doc.folder}/speaker_map.json`,
      );
      for (const speaker of result.speakerMap.speakers) {
        out(
          `  ${speaker.label} (${speaker.clusterId}): ` +
            `${speaker.personFolder ?? "não identificado"} ` +
            `matchedBy=${speaker.matchedBy} confidence=${speaker.confidence}`,
        );
      }
      if (result.speakerMap.createdPersons.length > 0) {
        out(`  createdPersons: ${result.speakerMap.createdPersons.join(", ")}`);
      }
      if (result.speakerMap.unmatchedNames.length > 0) {
        out(`  unmatchedNames: ${result.speakerMap.unmatchedNames.join(", ")}`);
      }
      for (const warning of result.warnings) err(`[aviso] ${warning}`);
      return 0;
    }

    if (command === "speakers") {
      const [subcommand, ...subRest] = rest;
      if (subcommand === "list") {
        let json = false;
        let meetingId: string | undefined;
        for (const arg of subRest) {
          if (arg === "--json") json = true;
          else if (arg.startsWith("-")) {
            err(`Opção desconhecida para speakers list: ${arg}`);
            return 2;
          } else if (!meetingId) meetingId = arg;
          else {
            err(`Argumento inesperado para speakers list: ${arg}`);
            return 2;
          }
        }
        if (!meetingId) {
          err("Uso: minutes speakers list <meetingId> [--json]");
          return 2;
        }
        const config = loadLocalConfig();
        const meeting = await getMeeting(config, meetingId);
        if (!meeting) throw new UserError(`Reunião não encontrada: ${meetingId}`);
        const meetingDir = join(config.meetingsDir, meeting.doc.folder);
        const map = readSpeakerMapFile(meetingDir);
        if (!map) {
          throw new UserError(
            `Speaker map not found for meeting ${meetingId}; run "minutes identify ${meetingId}" first.`,
          );
        }
        if (json) {
          out(JSON.stringify(map, null, 2));
        } else {
          for (const speaker of map.speakers) {
            out(
              `${speaker.label} (${speaker.clusterId}): ` +
                `${speaker.personFolder ?? "não identificado"} ` +
                `displayName=${speaker.displayName ?? "-"} matchedBy=${speaker.matchedBy} ` +
                `confidence=${speaker.confidence} evidence=${speaker.evidence.length}`,
            );
          }
          if (map.unmatchedNames.length > 0) {
            out(`unmatchedNames: ${map.unmatchedNames.join(", ")}`);
          }
          if (map.createdPersons.length > 0) {
            out(`createdPersons: ${map.createdPersons.join(", ")}`);
          }
          for (const note of map.notes) out(`note: ${note}`);
        }
        return 0;
      }
      if (subcommand === "set") {
        let noEnroll = false;
        const args: string[] = [];
        for (const arg of subRest) {
          if (arg === "--no-enroll") noEnroll = true;
          else if (arg.startsWith("-")) {
            err(`Opção desconhecida para speakers set: ${arg}`);
            return 2;
          } else {
            args.push(arg);
          }
        }
        if (args.length !== 3) {
          err('Uso: minutes speakers set <meetingId> "Person N" <Pasta> [--no-enroll]');
          return 2;
        }
        const config = loadLocalConfig();
        const result = await setSpeakerInMeeting(config, args[0]!, args[1]!, args[2]!, {
          noEnroll,
        });
        out(
          `${result.label} (${result.clusterId}) -> ${result.personFolder} ` +
            `(${result.displayName}); samplesAdded=${result.samplesAdded} total=${result.totalSamples}`,
        );
        return 0;
      }
      err(`Subcomando desconhecido para speakers: ${subcommand ?? "(nenhum)"}`);
      err("Use: minutes speakers list|set");
      return 2;
    }

    if (command === "merge") {
      let fake = false;
      let meetingId: string | undefined;
      for (const arg of rest) {
        if (arg === "--fake") {
          fake = true;
        } else if (arg.startsWith("-")) {
          err(`Opção desconhecida para merge: ${arg}`);
          return 2;
        } else if (!meetingId) {
          meetingId = arg;
        } else {
          err(`Argumento inesperado para merge: ${arg}`);
          return 2;
        }
      }
      if (!meetingId) {
        err("Uso: minutes merge <meetingId> [--fake]");
        return 2;
      }
      const config = loadLocalConfig();
      const result = await mergeMeeting(config, meetingId, {
        fake,
        ...(env.MINUTES_MERGE_FIXTURE ? { fixturePath: env.MINUTES_MERGE_FIXTURE } : {}),
      });
      if (result.updated) {
        out(
          `Merge ${result.meetingId} (${result.mode}): ${result.report.summary.turns} turno(s), ` +
            `${result.report.summary.turns - result.report.summary.notUnderstood} resolvido(s), ` +
            `${result.report.summary.notUnderstood} [não entendido] -> ` +
            `meetings/${result.doc.folder}/transcript.merged.md`,
        );
      } else {
        out(
          `Merge ${result.meetingId} já está atualizado (${result.mode}): ` +
            `${result.report.summary.turns} turno(s), ` +
            `${result.report.summary.notUnderstood} [não entendido]`,
        );
      }
      out(
        `  consensus=${result.report.summary.consensus} majority=${result.report.summary.majority} ` +
          `judged=${result.report.summary.judged} not_understood=${result.report.summary.notUnderstood}`,
      );
      for (const warning of result.warnings) err(`[aviso] ${warning}`);
      return 0;
    }

    if (command === "link") {
      let force = false;
      let meetingId: string | undefined;
      for (const arg of rest) {
        if (arg === "--force") {
          force = true;
        } else if (arg.startsWith("-")) {
          err(`Opção desconhecida para link: ${arg}`);
          return 2;
        } else if (!meetingId) {
          meetingId = arg;
        } else {
          err(`Argumento inesperado para link: ${arg}`);
          return 2;
        }
      }
      if (!meetingId) {
        err("Uso: minutes link <meetingId> [--force]");
        return 2;
      }
      const config = loadLocalConfig();
      const result = await linkMeeting(config, meetingId, { force });
      if (result.updated) {
        out(
          `Vinculado ${result.meetingId} (${result.mode}): ${result.clusters.length} cluster(s), ` +
            `${result.warnings.length} aviso(s)`,
        );
      } else {
        out(
          `${result.meetingId} já está vinculado (${result.mode}): ${result.clusters.length} cluster(s), ` +
            `${result.warnings.length} aviso(s)`,
        );
      }
      for (const cluster of result.clusters) {
        const match = cluster.match;
        const matchText = match
          ? match.decision === "none"
            ? "none"
            : `${match.decision} ${match.personFolder ?? "?"} score=${match.score.toFixed(3)} margin=${match.margin.toFixed(3)}`
          : "none";
        out(
          `  ${cluster.clusterId} ${cluster.label}: ${cluster.turnCount} turno(s), ` +
            `${cluster.durationS.toFixed(2)}s, match=${matchText}`,
        );
      }
      for (const warning of result.warnings) {
        err(`[aviso] ${warning}`);
      }
      return 0;
    }

    if (command === "persons") {
      const [subcommand, ...subRest] = rest;
      if (subcommand === "list") {
        const json = subRest.includes("--json");
        const unknown = subRest.find((arg) => arg !== "--json");
        if (unknown) {
          err(`Opção desconhecida para persons list: ${unknown}`);
          return 2;
        }
        const config = loadLocalConfig();
        const people = listPersons(config);
        if (json) {
          out(JSON.stringify({ persons: people }, null, 2));
        } else if (people.length === 0) {
          out("Nenhuma pessoa cadastrada.");
        } else {
          for (const person of people) {
            const vp = person.hasVoiceprints
              ? `voiceprints=${person.voiceprintCount} (${person.voiceprintModel}/${person.voiceprintDim})`
              : "voiceprints=0";
            const aliases = person.aliases.length > 0 ? ` aliases=${person.aliases.join(", ")}` : "";
            out(`${person.folder}	${person.displayName}	${vp}${aliases}`);
          }
        }
        return 0;
      }
      if (subcommand === "show") {
        let json = false;
        let folder: string | undefined;
        for (const arg of subRest) {
          if (arg === "--json") json = true;
          else if (arg.startsWith("-")) {
            err(`Opção desconhecida para persons show: ${arg}`);
            return 2;
          } else if (!folder) folder = arg;
          else {
            err(`Argumento inesperado para persons show: ${arg}`);
            return 2;
          }
        }
        if (!folder) {
          err("Uso: minutes persons show <Pasta> [--json]");
          return 2;
        }
        const config = loadLocalConfig();
        const details = getPersonDetails(config, folder);
        if (!details) throw new UserError(`Person not found: ${folder}`);
        const vp = details.voiceprints;
        if (json) {
          out(
            JSON.stringify(
              {
                person: details.person,
                personJson: details.personJson ?? null,
                voiceprints: vp
                  ? {
                      model: vp.model,
                      dim: vp.dim,
                      updatedAt: vp.updatedAt,
                      sampleCount: vp.samples.length,
                      centroidPresent: Array.isArray(vp.centroid),
                      samples: vp.samples.map((sample) => ({
                        id: sample.id,
                        meetingId: sample.meetingId,
                        turnId: sample.turnId,
                        startS: sample.startS,
                        endS: sample.endS,
                        durationS: sample.durationS,
                        quality: sample.quality,
                        source: sample.source,
                      })),
                    }
                  : null,
              },
              null,
              2,
            ),
          );
        } else {
          out(`folder: ${details.person.folder}`);
          out(`displayName: ${details.person.displayName}`);
          out(`aliases: ${details.person.aliases.join(", ") || "nenhum"}`);
          if (details.person.role) out(`role: ${details.person.role}`);
          out(`hasVoiceprints: ${details.person.hasVoiceprints ? "sim" : "não"}`);
          if (vp) {
            out(`voiceprints.model: ${vp.model}`);
            out(`voiceprints.dim: ${vp.dim}`);
            out(`voiceprints.updatedAt: ${vp.updatedAt}`);
            out(`voiceprints.samples: ${vp.samples.length}`);
            out(`voiceprints.centroid: presente (${vp.dim} dims)`);
            for (const sample of vp.samples) {
              out(
                `  - ${sample.id} meeting=${sample.meetingId} turn=${sample.turnId} ` +
                  `${sample.startS}-${sample.endS}s quality=${sample.quality} source=${sample.source}`,
              );
            }
          }
        }
        return 0;
      }
      if (subcommand === "enroll") {
        const args = subRest.filter((arg) => !arg.startsWith("-"));
        if (args.length !== 3) {
          err("Uso: minutes persons enroll <meetingId> <clusterId> <Pasta>");
          return 2;
        }
        const config = loadLocalConfig();
        const result = enrollCluster(config, {
          meetingId: args[0]!,
          clusterId: args[1]!,
          person: args[2]!,
        });
        out(
          `Pessoa ${result.personFolder}${result.createdPerson ? " (criada)" : ""}: ` +
            `+${result.samplesAdded} sample(s) do cluster ${result.clusterId} ` +
            `(total ${result.totalSamples}, ${result.model}/${result.dim})`,
        );
        return 0;
      }
      if (subcommand === "forget") {
        let deleteFolder = false;
        let folder: string | undefined;
        for (const arg of subRest) {
          if (arg === "--delete-folder") deleteFolder = true;
          else if (arg.startsWith("-")) {
            err(`Opção desconhecida para persons forget: ${arg}`);
            return 2;
          } else if (!folder) folder = arg;
          else {
            err(`Argumento inesperado para persons forget: ${arg}`);
            return 2;
          }
        }
        if (!folder) {
          err("Uso: minutes persons forget <Pasta> [--delete-folder]");
          return 2;
        }
        const config = loadLocalConfig();
        const result = forgetPerson(config, folder, { deleteFolder });
        out(
          result.removedVoiceprints
            ? `Voiceprints removidos de ${folder}.`
            : `Nenhum voiceprint encontrado para ${folder}.`,
        );
        if (result.deletedFolder) out(`Pasta ${folder} removida.`);
        return 0;
      }
      err(`Subcomando desconhecido para persons: ${subcommand ?? "(nenhum)"}`);
      err("Use: minutes persons list|show|enroll|forget");
      return 2;
    }

    if (command === "align") {
      let meetingId: string | undefined;
      for (const arg of rest) {
        if (arg.startsWith("-")) {
          err(`Opção desconhecida para align: ${arg}`);
          return 2;
        } else if (!meetingId) {
          meetingId = arg;
        } else {
          err(`Argumento inesperado para align: ${arg}`);
          return 2;
        }
      }
      if (!meetingId) {
        err("Uso: minutes align <meetingId>");
        return 2;
      }
      const config = loadLocalConfig();
      const result = await alignMeeting(config, meetingId);
      if (result.updated) {
        out(
          `Alinhado ${result.meetingId}: ${result.alignment.turnCount} turno(s), ` +
            `${result.alignment.warnings.length} aviso(s) -> ` +
            `meetings/${result.doc.folder}/derived/alignment.json`,
        );
      } else {
        out(
          `${result.meetingId} já está alinhado: ${result.alignment.turnCount} turno(s), ` +
            `${result.alignment.warnings.length} aviso(s)`,
        );
      }
      return 0;
    }

    if (command === "status") {
      let json = false;
      let meetingId: string | undefined;
      for (const arg of rest) {
        if (arg === "--json") {
          json = true;
        } else if (arg.startsWith("-")) {
          err(`Opção desconhecida para status: ${arg}`);
          return 2;
        } else if (!meetingId) {
          meetingId = arg;
        } else {
          err(`Argumento inesperado para status: ${arg}`);
          return 2;
        }
      }
      const config = loadLocalConfig();
      if (meetingId) {
        const record = await getMeeting(config, meetingId);
        if (!record) throw new UserError(`Reunião não encontrada: ${meetingId}`);
        if (json) {
          out(JSON.stringify(summarizeMeeting(record.doc), null, 2));
        } else {
          printMeetingDetail(record, cwd, out);
        }
        return 0;
      }
      const records = await listMeetings(config);
      if (json) {
        out(JSON.stringify({ meetings: records.map((record) => summarizeMeeting(record.doc)) }, null, 2));
      } else if (records.length === 0) {
        out("Nenhuma reunião encontrada.");
      } else {
        out("MEETING_ID\tDATE\tSTATUS\tCUSTO");
        for (const record of records) {
          const doc = record.doc;
          out(`${doc.meetingId}\t${doc.date}\t${doc.status}\t${formatCost(doc.costUsd)}`);
        }
      }
      return 0;
    }

    if (command === "show") {
      let format = "summary";
      let asJson = false;
      let meetingId: string | undefined;
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        if (arg === "--json") {
          asJson = true;
        } else if (arg === "--format") {
          const value = rest[i + 1];
          if (!value || value.startsWith("--")) {
            err("Opção --format exige um valor (summary, json, manifest, alignment, clusters, merged ou speakers).");
            return 2;
          }
          format = value;
          i += 1;
        } else if (arg.startsWith("--format=")) {
          format = arg.slice("--format=".length);
        } else if (arg.startsWith("-")) {
          err(`Opção desconhecida para show: ${arg}`);
          return 2;
        } else if (!meetingId) {
          meetingId = arg;
        } else {
          err(`Argumento inesperado para show: ${arg}`);
          return 2;
        }
      }
      if (!meetingId) {
        err("Uso: minutes show <meetingId> [--format summary|json|manifest|alignment] [--json]");
        return 2;
      }
      if (
        format !== "summary" &&
        format !== "json" &&
        format !== "manifest" &&
        format !== "alignment" &&
        format !== "clusters" &&
        format !== "merged" &&
        format !== "speakers"
      ) {
        err(
          `Formato inválido para show: "${format}". Use summary, json, manifest, alignment, clusters, merged ou speakers.`,
        );
        return 2;
      }
      const config = loadLocalConfig();
      const record = await getMeeting(config, meetingId);
      if (!record) throw new UserError(`Reunião não encontrada: ${meetingId}`);
      if (format === "json") {
        out(JSON.stringify(record.doc, null, 2));
      } else if (format === "manifest") {
        const manifest = readManifest(join(config.meetingsDir, record.doc.folder));
        if (!manifest) {
          throw new UserError(
            `Manifest not found for meeting ${meetingId}; run "minutes prepare ${meetingId}" first.`,
          );
        }
        out(JSON.stringify(manifest, null, 2));
      } else if (format === "alignment") {
        const alignment: AlignmentResult | undefined = readAlignment(
          join(config.meetingsDir, record.doc.folder),
        );
        if (!alignment) {
          throw new UserError(
            `Alignment not found for meeting ${meetingId}; run "minutes align ${meetingId}" first.`,
          );
        }
        if (asJson) {
          out(JSON.stringify(alignment, null, 2));
        } else {
          printAlignmentSummary(alignment, out);
        }
      } else if (format === "merged") {
        const mergedPath = join(
          config.meetingsDir,
          record.doc.folder,
          "transcript.merged.md",
        );
        if (!existsSync(mergedPath)) {
          throw new UserError(
            `Merged transcript not found for meeting ${meetingId}; run "minutes merge ${meetingId}" first.`,
          );
        }
        if (asJson) {
          const reportPath = join(config.meetingsDir, record.doc.folder, "merge_report.json");
          if (!existsSync(reportPath)) {
            throw new UserError(`Merge report not found for meeting ${meetingId}.`);
          }
          out(JSON.stringify(JSON.parse(readFileSync(reportPath, "utf8")), null, 2));
        } else {
          out(readFileSync(mergedPath, "utf8").trimEnd());
        }
      } else if (format === "speakers") {
        const meetingDir = join(config.meetingsDir, record.doc.folder);
        const rawMap = readSpeakerMapFile(meetingDir);
        if (!rawMap) {
          throw new UserError(
            `Speaker map not found for meeting ${meetingId}; run "minutes identify ${meetingId}" first.`,
          );
        }
        const validated = validateSpeakerMap(rawMap);
        if (!validated.ok || !validated.map) {
          throw new UserError(`Invalid speaker_map.json: ${validated.errors.join("; ")}`);
        }
        if (asJson) {
          out(JSON.stringify(validated.map, null, 2));
        } else {
          out(`meetingId: ${validated.map.meetingId}`);
          for (const speaker of validated.map.speakers) {
            out(
              `  ${speaker.label} (${speaker.clusterId}): ` +
                `${speaker.personFolder ?? "não identificado"} matchedBy=${speaker.matchedBy} ` +
                `confidence=${speaker.confidence} evidence=${speaker.evidence.length}`,
            );
          }
          if (validated.map.unmatchedNames.length > 0) {
            out(`unmatchedNames: ${validated.map.unmatchedNames.join(", ")}`);
          }
          if (validated.map.createdPersons.length > 0) {
            out(`createdPersons: ${validated.map.createdPersons.join(", ")}`);
          }
        }
      } else if (format === "clusters") {
        const clustersPath = join(
          config.meetingsDir,
          record.doc.folder,
          "derived",
          "speakers",
          "clusters.json",
        );
        if (!existsSync(clustersPath)) {
          throw new UserError(
            `Clusters not found for meeting ${meetingId}; run "minutes link ${meetingId}" first.`,
          );
        }
        const clustersJson = JSON.parse(readFileSync(clustersPath, "utf8")) as {
          clusters?: Array<{
            clusterId: string;
            label: string;
            turnCount: number;
            durationS: number;
            confidence: string;
            turnIds: string[];
            match?: {
              personFolder: string | null;
              score: number;
              margin: number;
              decision: string;
            };
          }>;
          mode?: string;
          warnings?: string[];
        };
        if (asJson) {
          out(JSON.stringify(clustersJson, null, 2));
        } else {
          out(`mode: ${clustersJson.mode ?? "unknown"}`);
          out(`clusters: ${clustersJson.clusters?.length ?? 0}`);
          for (const cluster of clustersJson.clusters ?? []) {
            const match = cluster.match;
            const matchText = match
              ? `${match.decision}${match.personFolder ? ` ${match.personFolder}` : ""} score=${match.score} margin=${match.margin}`
              : "none";
            out(
              `  ${cluster.clusterId} ${cluster.label}: turns=${cluster.turnCount} ` +
                `duration=${cluster.durationS}s confidence=${cluster.confidence} match=${matchText}`,
            );
            out(`    turnIds: ${cluster.turnIds.join(", ")}`);
          }
          for (const warning of clustersJson.warnings ?? []) {
            out(`  warning: ${warning}`);
          }
        }
      } else {
        printMeetingDetail(record, cwd, out);
        const dir = join(config.meetingsDir, record.doc.folder);
        out(`artifacts.transcriptions: ${existsSync(join(dir, "transcriptions")) ? "presente" : "ausente"}`);
        out(`artifacts.derived: ${existsSync(join(dir, "derived")) ? "presente" : "ausente"}`);
      }
      return 0;
    }

    err(`Comando desconhecido: ${command}`);
    err("Use `minutes --help` para ver os comandos disponíveis.");
    return 2;
  } catch (error) {
    if (error instanceof ConfigError) {
      err(`Erro de configuração: ${error.message}`);
      return 1;
    }
    if (error instanceof UserError) {
      err(`Erro: ${error.message}`);
      return 1;
    }
    err(`Erro inesperado: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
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
