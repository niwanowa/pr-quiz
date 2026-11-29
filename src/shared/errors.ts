// エラークラス（SPEC 4.4）。実装者 A/B/C はこのファイルを編集しない。
// message はログ用。PR には ErrorCode に対応する固定文言だけを出す（3.6.6）。
import type { ErrorCode } from "./types.js";

export class PrQuizError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** code "missing_secret" or "internal" */
export class ConfigError extends PrQuizError {
  constructor(code: "missing_secret" | "internal", message: string, options?: { cause?: unknown }) {
    super(code, message, options);
  }
}

/** 再試行を使い切った 429 */
export class RateLimitError extends PrQuizError {
  readonly daily: boolean;
  readonly attempts: number;
  readonly retryAfterMs?: number;
  constructor(
    message: string,
    opts: { daily: boolean; attempts: number; retryAfterMs?: number; cause?: unknown },
  ) {
    super("llm_error", message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.daily = opts.daily;
    this.attempts = opts.attempts;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
  }
}

/** 429以外のAPIエラー、応答JSON不正 */
export class LlmError extends PrQuizError {
  readonly httpStatus?: number;
  /** モデルの出力が JSON として読めない・空・途中で切れた（出題では作り直し枠で1回やり直す。SPEC 2.7-5） */
  readonly invalidOutput: boolean;
  constructor(message: string, opts: { httpStatus?: number; invalidOutput?: boolean; cause?: unknown } = {}) {
    super("llm_error", message, opts.cause === undefined ? undefined : { cause: opts.cause });
    if (opts.httpStatus !== undefined) this.httpStatus = opts.httpStatus;
    this.invalidOutput = opts.invalidOutput === true;
  }
}

/** code "invalid_quiz"。issues はログ用。PRには出さない */
export class QuizValidationError extends PrQuizError {
  readonly issues: string[];
  constructor(message: string, issues: string[]) {
    super("invalid_quiz", message);
    this.issues = issues;
  }
}

/** code "store_error" */
export class StoreError extends PrQuizError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("store_error", message, options);
  }
}

/** code "leak_guard" */
export class LeakError extends PrQuizError {
  constructor(message: string) {
    super("leak_guard", message);
  }
}
