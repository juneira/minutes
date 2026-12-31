export const OPENROUTER_STT_URL = "https://openrouter.ai/api/v1/audio/transcriptions";

export type SttErrorKind = "timeout" | "http" | "network";

export interface SttRequestErrorOptions {
  kind: SttErrorKind;
  status?: number;
  retryable: boolean;
  splitEligible?: boolean;
  cause?: unknown;
}

export class SttRequestError extends Error {
  readonly kind: SttErrorKind;
  readonly status?: number;
  readonly retryable: boolean;
  readonly splitEligible: boolean;

  constructor(message: string, options: SttRequestErrorOptions) {
    super(message);
    this.name = "SttRequestError";
    this.kind = options.kind;
    this.status = options.status;
    this.retryable = options.retryable;
    this.splitEligible = options.splitEligible ?? false;
    if (options.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface SttClientOptions {
  apiKey: string;
  body: Record<string, unknown>;
  url?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  maxRetries?: number;
  backoffBaseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface SttClientResponse {
  raw: unknown;
  generationId: string;
  status: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isSplitEligibleStatus(status: number, bodyText: string): boolean {
  if (status === 413 || status === 408 || status === 504) return true;
  if (status === 400 && /too (long|large)|duration|size|timeout|audio/i.test(bodyText)) {
    return true;
  }
  if (status === 422 && /too (long|large)|duration|size|timeout|audio/i.test(bodyText)) {
    return true;
  }
  return false;
}

export async function requestTranscription(
  options: SttClientOptions,
): Promise<SttClientResponse> {
  const url = options.url ?? OPENROUTER_STT_URL;
  const fetchImpl = (options.fetchImpl ?? fetch) as FetchLike;
  const timeoutMs = options.timeoutMs ?? 90_000;
  const maxAttempts = Math.max(1, Math.floor(options.maxRetries ?? 3));
  const backoffBaseMs = options.backoffBaseMs ?? 500;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: SttRequestError | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await requestOnce({
        url,
        fetchImpl,
        timeoutMs,
        apiKey: options.apiKey,
        body: options.body,
      });
    } catch (error) {
      const sttError =
        error instanceof SttRequestError
          ? error
          : new SttRequestError(error instanceof Error ? error.message : String(error), {
              kind: "network",
              retryable: true,
              cause: error,
            });
      lastError = sttError;
      if (!sttError.retryable || attempt >= maxAttempts) {
        throw sttError;
      }
      const delayMs = backoffBaseMs * 2 ** (attempt - 1);
      if (delayMs > 0) await sleep(delayMs);
    }
  }

  throw (
    lastError ??
    new SttRequestError("STT request failed without an error", {
      kind: "network",
      retryable: false,
    })
  );
}

async function requestOnce(input: {
  url: string;
  fetchImpl: FetchLike;
  timeoutMs: number;
  apiKey: string;
  body: Record<string, unknown>;
}): Promise<SttClientResponse> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new SttRequestError(`STT request timed out after ${input.timeoutMs} ms`, {
          kind: "timeout",
          retryable: true,
          splitEligible: true,
        }),
      );
    }, input.timeoutMs);
  });

  try {
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await Promise.race([
        input.fetchImpl(input.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${input.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(input.body),
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);
    } catch (error) {
      if (error instanceof SttRequestError) throw error;
      const name = error instanceof Error ? error.name : "";
      if (controller.signal.aborted || name === "AbortError" || name === "TimeoutError") {
        throw new SttRequestError(`STT request timed out after ${input.timeoutMs} ms`, {
          kind: "timeout",
          retryable: true,
          splitEligible: true,
          cause: error,
        });
      }
      throw new SttRequestError(
        `STT network error: ${error instanceof Error ? error.message : String(error)}`,
        { kind: "network", retryable: true, cause: error },
      );
    }

    const responseText = await response.text();
    if (!response.ok) {
      const excerpt = responseText.slice(0, 500);
      throw new SttRequestError(
        `OpenRouter STT request failed with status ${response.status}${
          excerpt ? `: ${excerpt}` : ""
        }`,
        {
          kind: "http",
          status: response.status,
          retryable: isRetryableStatus(response.status),
          splitEligible: isSplitEligibleStatus(response.status, responseText),
        },
      );
    }

    let raw: unknown;
    try {
      raw = JSON.parse(responseText);
    } catch (error) {
      throw new SttRequestError("OpenRouter STT returned invalid JSON", {
        kind: "network",
        retryable: false,
        cause: error,
      });
    }
    const generationId =
      response.headers?.get("x-generation-id") ??
      response.headers?.get("X-Generation-Id") ??
      "";
    return { raw, generationId: generationId ?? "", status: response.status };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
