// Minimal Node runtime global declarations so server/ typechecks cleanly
// without adding "DOM" or "@types/node" to the shared plugin tsconfig.

export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface FetchInitLike {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  redirect?: "follow" | "error" | "manual";
}

export type TimerHandle = ReturnType<typeof setTimeout>;

declare global {
  function fetch(url: string, init?: FetchInitLike): Promise<FetchResponseLike>;
  function setTimeout(handler: () => void, timeoutMs: number): unknown;
  function clearTimeout(handle: unknown): void;
}

export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

export const runtimeFetch: (url: string, init?: FetchInitLike) => Promise<FetchResponseLike> = (
  url,
  init,
) => fetch(url, init);

/**
 * Wraps `runtimeFetch` with an AbortController timeout so a wedged TCP socket
 * can never hang the daemon's polling loop indefinitely.
 */
export async function runtimeFetchWithTimeout(
  url: string,
  init?: FetchInitLike,
  timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<FetchResponseLike> {
  if (init?.signal || typeof AbortController === "undefined" || timeoutMs <= 0) {
    return runtimeFetch(url, init);
  }
  const controller = new AbortController();
  const timer = scheduleTimer(() => controller.abort(), timeoutMs);
  try {
    return await runtimeFetch(url, { ...init, signal: controller.signal });
  } finally {
    cancelTimer(timer);
  }
}

export const scheduleTimer = (handler: () => void, timeoutMs: number): TimerHandle =>
  setTimeout(handler, timeoutMs);

export const cancelTimer = (handle: TimerHandle | null | undefined): void => {
  if (handle != null) clearTimeout(handle);
};

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const logError = (prefix: string, error: unknown): void => {
  console.error(`[paseo-sidebar] ${prefix}: ${errorMessage(error)}`);
};
