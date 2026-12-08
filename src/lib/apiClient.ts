const TEMPLATES_BACKUP_KEY = "memeforge_templates_backup_v1";

export interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function fetchWithRetry(
  input: RequestInfo | URL,
  init: RequestInit = {},
  options: RetryOptions = {},
): Promise<Response> {
  const { retries = 2, baseDelayMs = 400, timeoutMs = 12000, signal } = options;

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const attemptController = new AbortController();
    const timeoutId = setTimeout(() => attemptController.abort(), timeoutMs);
    const onExternalAbort = () => attemptController.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const response = await fetch(input, {
        ...init,
        signal: attemptController.signal,
      });

      if (!RETRYABLE_STATUSES.has(response.status) || attempt === retries) {
        return response;
      }

      lastError = new Error(`HTTP ${response.status}`);
    } catch (err: any) {
      if (signal?.aborted) {
        throw err;
      }
      lastError = err;
      if (attempt === retries) {
        throw err;
      }
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener("abort", onExternalAbort);
    }

    const backoff = baseDelayMs * Math.pow(2, attempt) + Math.random() * 150;
    await delay(backoff, signal);
  }

  throw lastError instanceof Error ? lastError : new Error("Request failed");
}

export function saveTemplatesBackup<T>(templates: T[]): void {
  try {
    if (!Array.isArray(templates) || templates.length === 0) return;
    localStorage.setItem(
      TEMPLATES_BACKUP_KEY,
      JSON.stringify({
        savedAt: Date.now(),
        templates: templates.slice(0, 120),
      }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

export function loadTemplatesBackup<T>(): T[] {
  try {
    const raw = localStorage.getItem(TEMPLATES_BACKUP_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.templates) ? parsed.templates : [];
  } catch {
    return [];
  }
}
