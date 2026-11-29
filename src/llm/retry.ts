// 429 / 5xx / ネットワークエラーの再試行（SPEC 2.7）。
// - Retry-After ヘッダか、エラー本文の RetryInfo.retryDelay があればそれに従う
// - QuotaFailure の quotaId に PerDay を含むときは、待っても戻らないのですぐ諦める
// - 既定: 最大4回（呼び出しの総数）、初回2秒、1回の待ち上限60秒、合計上限180秒
import type { RetryConfig } from "../shared/config.js";
import { LlmError, RateLimitError } from "../shared/errors.js";
import type { Clock, Logger } from "../shared/ports.js";

/** 再試行してよい失敗（GeminiClient が投げる）。外へは出さず、withBackoff が RateLimitError / LlmError に変える */
export class TransientError extends Error {
  readonly kind: "rate_limit" | "server" | "network";
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  readonly daily: boolean;
  constructor(
    kind: "rate_limit" | "server" | "network",
    message: string,
    opts: { httpStatus?: number; retryAfterMs?: number; daily?: boolean; cause?: unknown } = {},
  ) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "TransientError";
    this.kind = kind;
    if (opts.httpStatus !== undefined) this.httpStatus = opts.httpStatus;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    this.daily = opts.daily ?? false;
  }
}

export interface BackoffOptions {
  retry: RetryConfig;
  clock: Clock;
  logger?: Logger;
  /** 0以上1未満。テストで固定する */
  random?: () => number;
  /** ログ用のラベル（例 "gemini"） */
  label?: string;
}

/** 指数バックオフ（equal jitter）。attempt は1始まり（1回目の失敗のあとの待ち = attempt 1） */
export function backoffDelayMs(attempt: number, retry: RetryConfig, random: () => number): number {
  const exp = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** Math.max(0, attempt - 1));
  const half = exp / 2;
  return Math.round(half + random() * half);
}

/**
 * fn を再試行付きで呼ぶ。fn が TransientError 以外を投げたら、そのまま投げる。
 * 再試行を使い切ったら、429 なら RateLimitError、5xx / ネットワークなら LlmError。
 */
export async function withBackoff<T>(fn: (attempt: number) => Promise<T>, opts: BackoffOptions): Promise<T> {
  const { retry, clock, logger } = opts;
  const random = opts.random ?? Math.random;
  const label = opts.label ?? "llm";
  const maxAttempts = Math.max(1, retry.maxAttempts);
  const started = clock.now().getTime();

  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (!(err instanceof TransientError)) throw err;

      const giveUp = (reason: string, retryAfterMs?: number): never => {
        logger?.warn(`${label}: 再試行をやめます`, {
          reason,
          attempts: attempt,
          kind: err.kind,
          status: err.httpStatus ?? 0,
        });
        if (err.kind === "rate_limit") {
          throw new RateLimitError(`${label}: rate limited (${reason})`, {
            daily: err.daily,
            attempts: attempt,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            cause: err,
          });
        }
        throw new LlmError(`${label}: ${err.kind} error (${reason})`, {
          ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
          cause: err,
        });
      };

      if (err.daily) giveUp("daily_quota", err.retryAfterMs);
      if (attempt >= maxAttempts) giveUp("max_attempts", err.retryAfterMs);

      let delay: number;
      if (err.retryAfterMs !== undefined) {
        // サーバーの指示に従う。1回の待ち上限を超える指示なら、待っても通らないので諦める
        if (err.retryAfterMs > retry.maxDelayMs) giveUp("retry_after_too_long", err.retryAfterMs);
        delay = Math.max(0, err.retryAfterMs);
      } else {
        delay = backoffDelayMs(attempt, retry, random);
      }

      const elapsed = clock.now().getTime() - started;
      if (elapsed + delay > retry.totalBudgetMs) giveUp("total_budget", err.retryAfterMs);

      logger?.info(`${label}: 再試行します`, {
        attempt,
        kind: err.kind,
        status: err.httpStatus ?? 0,
        delayMs: delay,
      });
      await clock.sleep(delay);
    }
  }
}

/** Retry-After ヘッダ（秒 or HTTP-date）を ms に。読めなければ undefined */
export function parseRetryAfter(value: string | null | undefined, now: Date): number | undefined {
  if (value === null || value === undefined) return undefined;
  const v = value.trim();
  if (v === "") return undefined;
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number.parseFloat(v) * 1000);
  const t = Date.parse(v);
  if (Number.isNaN(t)) return undefined;
  return Math.max(0, t - now.getTime());
}

/** google.protobuf.Duration の JSON 表現（"26s"、"1.5s"）を ms に */
export function parseDuration(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const m = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
  if (m === null || m[1] === undefined) return undefined;
  return Math.round(Number.parseFloat(m[1]) * 1000);
}

export interface GoogleErrorInfo {
  status?: string;
  retryDelayMs?: number;
  daily: boolean;
}

/**
 * Google API のエラー本文（google.rpc.Status: { error: { code, status, message, details[] } }）から、
 * RetryInfo.retryDelay と QuotaFailure.violations[].quotaId（PerDay を含むか）を読む。
 * message は読まない（ログにもコメントにも出さない）。
 */
export function readGoogleError(body: unknown): GoogleErrorInfo {
  const out: GoogleErrorInfo = { daily: false };
  if (typeof body !== "object" || body === null) return out;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return out;
  const status = (error as { status?: unknown }).status;
  if (typeof status === "string") out.status = status;
  const details = (error as { details?: unknown }).details;
  if (!Array.isArray(details)) return out;
  for (const d of details) {
    if (typeof d !== "object" || d === null) continue;
    const type = (d as { "@type"?: unknown })["@type"];
    if (typeof type !== "string") continue;
    if (type.endsWith("google.rpc.RetryInfo")) {
      const ms = parseDuration((d as { retryDelay?: unknown }).retryDelay);
      if (ms !== undefined) out.retryDelayMs = ms;
    } else if (type.endsWith("google.rpc.QuotaFailure")) {
      const violations = (d as { violations?: unknown }).violations;
      if (!Array.isArray(violations)) continue;
      for (const v of violations) {
        if (typeof v !== "object" || v === null) continue;
        const quotaId = (v as { quotaId?: unknown }).quotaId;
        if (typeof quotaId === "string" && /PerDay/i.test(quotaId)) out.daily = true;
      }
    }
  }
  return out;
}
