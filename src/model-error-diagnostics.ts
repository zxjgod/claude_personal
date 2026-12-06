export type ModelErrorCategory =
  | "connection"
  | "connection_timeout"
  | "dns"
  | "tls"
  | "reset"
  | "refused"
  | "timeout"
  | "rate_limit"
  | "server"
  | "abort"
  | "other";

export interface ModelErrorDiagnostic {
  name: string;
  message: string;
  category: ModelErrorCategory;
  code?: string;
  status?: number;
  cause?: ModelErrorDiagnostic;
}

export class IncompleteModelStreamError extends Error {
  readonly code = "ERR_MODEL_STREAM_INCOMPLETE";

  constructor(expectedEvent: string) {
    super(`Model stream ended before ${expectedEvent}`);
    this.name = "IncompleteModelStreamError";
  }
}

function sanitize(message: string): string {
  return message
    .replace(/https?:\/\/[^\s]+/gi, "[url]")
    .replace(/\b(?:api[-_ ]?key|authorization|access[-_ ]?token)\s*[:=]\s*\S+/gi, "[redacted]")
    .slice(0, 500);
}

function categoryFor(
  name: string,
  code: string | undefined,
  status: number | undefined,
  message: string,
  cause?: ModelErrorDiagnostic,
): ModelErrorCategory {
  if (name === "AbortError" || name === "APIUserAbortError") return "abort";
  if (status === 429) return "rate_limit";
  if (typeof status === "number" && status >= 500) return "server";
  // An SSE error received after the response started has no HTTP error status.
  if (status === undefined) {
    if (code === "rate_limit_error") return "rate_limit";
    if (code === "overloaded_error" || code === "api_error") return "server";
  }
  if (cause && ["connection_timeout", "dns", "reset", "refused", "tls"].includes(cause.category))
    return cause.category;
  const text = `${name} ${code ?? ""} ${message}`.toLowerCase();
  if (
    code === "UND_ERR_SOCKET" ||
    code === "ERR_STREAM_PREMATURE_CLOSE" ||
    /econnreset|socket hang up/.test(text)
  )
    return "reset";
  if (/econnrefused/.test(text)) return "refused";
  if (/enotfound|eai_again|enodata/.test(text)) return "dns";
  if (/err_tls|certificate|ssl|tls/.test(text)) return "tls";
  if (/apiconnectiontimeouterror|etimedout|connection timeout/.test(text))
    return "connection_timeout";
  if (name === "TimeoutError" || /timeout|timed out/.test(text)) return "timeout";
  if (
    code === "ERR_MODEL_STREAM_INCOMPLETE" ||
    /apiconnectionerror|connection error|network error|fetch failed/.test(text)
  )
    return "connection";
  return "other";
}

function describe(error: unknown, seen: Set<unknown>, depth: number): ModelErrorDiagnostic {
  const value = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  const name = String(value?.name ?? "Error");
  const message = sanitize(String(value?.message ?? error));
  const type = value?.type;
  const code =
    type === "rate_limit_error" || type === "overloaded_error" || type === "api_error"
      ? type
      : typeof value?.code === "string"
        ? value.code
        : undefined;
  const status = typeof value?.status === "number" ? value.status : undefined;
  const rawCause = value?.cause;
  const cause =
    rawCause && depth < 4 && !seen.has(rawCause)
      ? describe(rawCause, new Set([...seen, rawCause]), depth + 1)
      : undefined;
  return {
    name,
    message,
    category: categoryFor(name, code, status, message, cause),
    ...(code && { code }),
    ...(status !== undefined && { status }),
    ...(cause && { cause }),
  };
}

/** Safe, bounded error chain for protocol/report evidence; never includes headers or stacks. */
export function describeModelError(error: unknown): ModelErrorDiagnostic {
  return describe(error, new Set([error]), 0);
}

export function isTransientConnectionError(error: unknown): boolean {
  return ["connection", "connection_timeout", "dns", "reset", "refused", "timeout"].includes(
    describeModelError(error).category,
  );
}
