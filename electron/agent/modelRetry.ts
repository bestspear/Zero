import { randomUUID } from "node:crypto";
import type { ModelRetryState } from "../../shared/contracts/agent";

export const exhaustedQuota = /insufficient.?quota|quota.?exhausted|billing.?hard.?limit|insufficient.?(?:credits?|balance|funds)|payment.?required|余额不足|欠费/i;
export const rejectedCredentials = /unauthorized|invalid.?api.?key|authentication.?error|invalid.?token|forbidden|incorrect.?api.?key/i;

export const RETRYABLE_HTTP_STATUSES = new Set([
  408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529,
]);

export function parseRetryAfterMs(headers: Headers | undefined): number | undefined {
  if (!headers) return undefined;
  const raw = headers.get("retry-after") || headers.get("x-ratelimit-reset-after");
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum)) {
    return asNum >= 0 ? Math.ceil(asNum * 1000) : undefined;
  }
  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate)) {
    return Math.max(0, asDate - Date.now());
  }
  return undefined;
}

// Node fetch wraps DNS, TLS and socket errors in the same TypeError("fetch failed").
export function transportIssue(err: unknown): "address" | "certificate" | "network" | undefined {
  let detail = "";
  let current = err;
  for (let depth = 0; current && depth < 4; depth++) {
    const item = current as { code?: string; message?: string; cause?: unknown };
    detail += " " + (item.code ?? "") + " " + (item.message ?? String(current));
    current = item.cause;
  }
  if (/ERR_TLS|ERR_SSL|CERT_|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|certificate (?:has expired|verify failed)|wrong version number/i.test(detail)) return "certificate";
  if (/ERR_INVALID_(?:URL|ARG|IP|PROTOCOL)|ERR_UNESCAPED_CHARACTERS|ERR_SOCKET_BAD_PORT|ERR_UNSAFE_PORT|ERR_DISALLOWED_URL_SCHEME|bad port|unknown scheme|invalid URL|failed to parse URL|unsupported protocol|URL with credentials/i.test(detail)) return "address";
  if (/fetch failed|ECONN(?:RESET|REFUSED|ABORTED)|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|E(?:HOST|NET)(?:DOWN|UNREACH|RESET)|ERR_(?:INTERNET_DISCONNECTED|NETWORK_CHANGED|NAME_NOT_RESOLVED|CONNECTION_(?:CLOSED|REFUSED|RESET|TIMED_OUT))|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)|ERR_STREAM_PREMATURE_CLOSE|Premature close|BodyStreamBuffer|socket hang up|network (?:error|is unreachable)|other side closed|connection (?:closed|reset)|broken pipe|\bterminated\b/i.test(detail)) return "network";
}

// A wakeup can only shorten an existing delay. It cannot create a request, renew
// a retry budget, or target the next attempt after a timer/Stop won the race.
export class ModelRetryGate {
  private readonly waits = new Map<string, { wake: () => void; network: boolean }>();

  retryNow(id: string): boolean {
    const wait = this.waits.get(id);
    if (!wait) return false;
    wait.wake();
    return true;
  }

  networkRestored(): void {
    for (const wait of this.waits.values()) if (wait.network) wait.wake();
  }

  async wait(
    state: Omit<ModelRetryState, "id" | "retryAt">,
    delayMs: number,
    signal: AbortSignal,
    notify: (retry: ModelRetryState) => void
  ): Promise<void> {
    signal.throwIfAborted();
    const id = randomUUID();
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        this.waits.delete(id);
        signal.removeEventListener("abort", abort);
      };
      const wake = () => { finish(); resolve(); };
      const abort = () => { finish(); reject(new DOMException("Aborted", "AbortError")); };
      const timer = setTimeout(wake, delayMs);
      signal.addEventListener("abort", abort, { once: true });
      if (state.canRetryNow) this.waits.set(id, { wake, network: state.kind === "network" });
      try {
        notify({ ...state, id, retryAt: Date.now() + delayMs });
      } catch (error) {
        finish();
        reject(error);
      }
    });
    signal.throwIfAborted();
  }
}
