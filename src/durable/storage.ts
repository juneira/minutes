import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  defineExtension,
  Harness,
  type Extension,
  type Report,
} from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { MinutesConfig } from "../config.js";
import { UserError } from "../errors.js";
import { PipelineTask } from "./pipeline-task.js";
import { TranscribeModelTask } from "./tasks.js";

export const MinutesExtension = defineExtension({
  name: "minutes",
  tasks: [PipelineTask],
});

export const TranscribeExtension = defineExtension({
  name: "minutes.transcribe",
  tasks: [TranscribeModelTask],
});

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface LockHandle {
  path: string;
  release(): void;
}

export function lockPathForConfig(config: MinutesConfig): string {
  return join(dirname(config.dbPath), "minutes.lock");
}

/** Acquire a single-writer feasibility lock next to the SQLite database. */
export function acquireStorageLock(lockPath: string): LockHandle {
  mkdirSync(dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }));
      } finally {
        closeSync(fd);
      }
      return {
        path: lockPath,
        release: () => {
          try {
            if (existsSync(lockPath)) unlinkSync(lockPath);
          } catch {
            // Best-effort release; a stale lock is recovered on the next open.
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale = true;
      let ownerPid: number | undefined;
      try {
        const raw = readFileSync(lockPath, "utf8").trim();
        if (raw) {
          const parsed = JSON.parse(raw) as { pid?: unknown };
          if (typeof parsed.pid === "number") {
            ownerPid = parsed.pid;
            stale = !isProcessAlive(ownerPid);
          }
        }
      } catch {
        stale = true;
      }
      if (!stale) {
        throw new UserError(
          `Outra instância do minutes está usando o banco (pid ${ownerPid ?? "desconhecido"}, lock ${lockPath}). ` +
            "Aguarde a conclusão ou remova o lockfile se ele estiver obsoleto.",
        );
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // Another process may have removed it already.
      }
    }
  }

  throw new UserError(`Não foi possível adquirir o lockfile ${lockPath}.`);
}

export interface OpenHarnessOptions {
  readOnly?: boolean;
  now?: () => number;
  onReport?: (report: Report) => void;
  taskMode?: "pipeline" | "transcribe";
  extensions?: readonly Extension[];
  models?: Models;
}

export interface OpenedHarness {
  harness: Harness;
  close(): Promise<void>;
  lockPath?: string;
}

export async function openMinutesHarness(
  config: MinutesConfig,
  options: OpenHarnessOptions = {},
): Promise<OpenedHarness> {
  const readOnly = options.readOnly ?? false;
  const lockPath = lockPathForConfig(config);
  const lock = readOnly ? undefined : acquireStorageLock(lockPath);

  let storage: Awaited<ReturnType<typeof openNodeSqliteStorage>> | undefined;
  try {
    mkdirSync(dirname(config.dbPath), { recursive: true });
    storage = await openNodeSqliteStorage(config.dbPath);
    const models = options.models ?? createModels();
    const registry = createRegistry();
    if (options.extensions) {
      for (const extension of options.extensions) registry.install(extension);
    } else {
      registry.install(options.taskMode === "transcribe" ? TranscribeExtension : MinutesExtension);
    }
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        readOnly,
        now: options.now,
        onReport: options.onReport,
      },
      BACKGROUND_CONTEXT,
    );
    let closed = false;
    return {
      harness,
      lockPath,
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          await harness.close(BACKGROUND_CONTEXT);
        } finally {
          lock?.release();
        }
      },
    };
  } catch (error) {
    try {
      if (storage) await storage.close(BACKGROUND_CONTEXT);
    } catch {
      // Preserve the original failure.
    }
    lock?.release();
    throw error;
  }
}
