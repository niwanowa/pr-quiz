// フローで共通に使う小さな部品: コメントの upsert、エラー・429 の後始末、シークレットの読み取り。
// どの失敗でも success にしない（fail-open 禁止）。success を出すのは呼び出し側の3経路だけ。
import {
  ConfigError,
  LeakError,
  LlmError,
  PrQuizError,
  QuizValidationError,
  RateLimitError,
  StoreError,
} from "../shared/errors.js";
import type { LlmClient } from "../shared/llm.js";
import type { IssueComment } from "../shared/ports.js";
import type { ErrorCode, Phase } from "../shared/types.js";
import {
  errorComment,
  LeakGuard,
  llmErrorResolvedComment,
  rateLimitComment,
  rateLimitResolvedComment,
  type ErrorDetail,
} from "../github/comments.js";
import { findBotComment, leadMarker, type MarkerKind } from "../github/markers.js";
import { parseStoreKey } from "../store/crypto.js";
import type { FlowContext, FlowResult } from "./context.js";

/** シークレットが無い・形式が違う（どのシークレットかを持つ） */
export class SecretError extends ConfigError {
  readonly secret: "GEMINI_API_KEY" | "QUIZ_STORE_KEY";
  readonly invalid: boolean;
  constructor(secret: "GEMINI_API_KEY" | "QUIZ_STORE_KEY", invalid: boolean) {
    super("missing_secret", invalid ? `${secret} is invalid` : `${secret} is not set`);
    this.secret = secret;
    this.invalid = invalid;
  }
}

export function readStoreKey(b64: string | undefined): Buffer {
  try {
    return parseStoreKey(b64);
  } catch (err) {
    if (err instanceof ConfigError) {
      throw new SecretError("QUIZ_STORE_KEY", err.code !== "missing_secret");
    }
    throw err;
  }
}

/** GEMINI_API_KEY が無いときの代わり。呼ばれたら SecretError（選択肢だけの採点なら呼ばれない） */
export function missingLlm(model: string): LlmClient {
  return {
    model,
    async generateJson(): Promise<unknown> {
      throw new SecretError("GEMINI_API_KEY", false);
    },
  };
}

export function commentUrl(ctx: FlowContext | { serverUrl: string; repo: string }, pr: number, c: IssueComment | number): string {
  if (typeof c !== "number" && c.htmlUrl !== undefined && c.htmlUrl !== "") return c.htmlUrl;
  const id = typeof c === "number" ? c : c.id;
  return `${ctx.serverUrl.replace(/\/+$/, "")}/${ctx.repo}/pull/${pr}#issuecomment-${id}`;
}

/**
 * bot のコメントを1つだけにする: 先頭マーカーが kind で match が一致するものがあれば更新（中身が同じなら何もしない）、
 * 無ければ作る。返り値はコメントの id。
 */
export async function upsertBotComment(
  ctx: Pick<FlowContext, "port">,
  pr: number,
  comments: IssueComment[],
  kind: MarkerKind,
  match: Record<string, string>,
  body: string,
): Promise<number> {
  const existing = findBotComment(comments, kind, match);
  if (existing !== null) {
    if (existing.body !== body) await ctx.port.updateComment(existing.id, body);
    return existing.id;
  }
  return ctx.port.createComment(pr, body);
}

/**
 * 同じ phase・SHA の一時的な失敗のコメントを、成功したあとに「解消しました」に書き換える。
 * - レート制限コメント（state=open）
 * - llm_error のエラーコメント（state が resolved でないもの。#6）
 * 書き換えに失敗しても、成功した処理は止めない（表示だけの話なので warn に留める）。
 */
export async function resolveTransientFailures(
  ctx: FlowContext,
  pr: number,
  comments: IssueComment[],
  phase: Phase,
  sha: string,
  model: string,
): Promise<void> {
  const open = findBotComment(comments, "ratelimit", { phase, sha, state: "open" });
  if (open !== null) {
    try {
      await ctx.port.updateComment(open.id, rateLimitResolvedComment(phase, sha, model, ctx.runUrl));
    } catch (err) {
      ctx.logger.warn("レート制限コメントを解消に書き換えられませんでした", { error: errName(err) });
    }
  }

  // エラーコメントは open のとき state を持たない（#6 より前のコメントも同じ）。upsert で phase・SHA・code ごとに1つ
  const llmErr = findBotComment(comments, "error", { phase, sha, code: "llm_error" });
  if (llmErr !== null && leadMarker(llmErr.body)?.fields.state !== "resolved") {
    try {
      await ctx.port.updateComment(llmErr.id, llmErrorResolvedComment(phase, sha, ctx.runUrl));
    } catch (err) {
      ctx.logger.warn("Gemini API のエラーコメントを解消に書き換えられませんでした", { error: errName(err) });
    }
  }
}

export function errName(err: unknown): string {
  if (err instanceof PrQuizError) return `${err.name}(${err.code})`;
  if (err instanceof Error) return err.name;
  return typeof err;
}

function errStatus(err: unknown): number {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : 0;
}

export interface FailureScope {
  pr: number;
  sha: string;
  phase: Phase;
  guard: LeakGuard;
  /** Status の target_url（ヘッダーがあればヘッダー） */
  targetUrl?: string;
  model: string;
}

function classify(err: unknown): { code: ErrorCode; detail: ErrorDetail } {
  if (err instanceof SecretError) {
    return {
      code: "missing_secret",
      detail: err.invalid ? { kind: "invalid_secret", name: "QUIZ_STORE_KEY" } : { kind: "missing_secret", name: err.secret },
    };
  }
  if (err instanceof LeakError) return { code: "leak_guard", detail: { kind: "none" } };
  if (err instanceof QuizValidationError) return { code: "invalid_quiz", detail: { kind: "none" } };
  if (err instanceof LlmError) {
    return {
      code: "llm_error",
      detail: err.httpStatus !== undefined && err.httpStatus !== 200 ? { kind: "http", status: err.httpStatus } : { kind: "none" },
    };
  }
  if (err instanceof StoreError) return { code: "store_error", detail: { kind: "none" } };
  if (err instanceof PrQuizError && err.code !== "llm_error") return { code: err.code, detail: { kind: "none" } };
  return { code: "internal", detail: { kind: "none" } };
}

/**
 * 失敗の後始末。429 → レート制限コメント + pending + exit 2。それ以外 → エラーコメント + pending + exit 1。
 * 例外メッセージやスタックは PR に出さない。ログには種類と HTTP コードだけ出す。
 */
export async function handleFailure(ctx: FlowContext, err: unknown, scope: FailureScope): Promise<FlowResult> {
  const target = scope.targetUrl ?? ctx.runUrl;
  let comments: IssueComment[] = [];
  try {
    comments = await ctx.port.listComments(scope.pr);
  } catch {
    comments = [];
  }

  if (err instanceof RateLimitError) {
    ctx.logger.warn("Gemini API のレート制限で止まりました", {
      phase: scope.phase,
      daily: err.daily,
      attempts: err.attempts,
    });
    try {
      const body = rateLimitComment({
        phase: scope.phase,
        sha: scope.sha,
        model: scope.model,
        runUrl: ctx.runUrl,
        attempts: err.attempts,
        daily: err.daily,
      });
      scope.guard.general(body, "ratelimit comment");
      // open でも resolved でも、同じ phase・SHA のものを1つだけにする
      await upsertBotComment(ctx, scope.pr, comments, "ratelimit", { phase: scope.phase, sha: scope.sha }, body);
    } catch (e) {
      ctx.logger.error("レート制限コメントを書けませんでした", { error: errName(e) });
    }
    await safeStatus(ctx, scope.sha, "rate_limited", target);
    return { exitCode: 2, outcome: "rate_limited" };
  }

  const { code, detail } = classify(err);
  ctx.logger.error("pr-quiz を実行できませんでした", {
    phase: scope.phase,
    code,
    error: errName(err),
    status: errStatus(err),
  });
  try {
    const body = errorComment({ phase: scope.phase, sha: scope.sha, code, detail, runUrl: ctx.runUrl });
    scope.guard.general(body, "error comment");
    await upsertBotComment(ctx, scope.pr, comments, "error", { phase: scope.phase, sha: scope.sha, code }, body);
  } catch (e) {
    ctx.logger.error("エラーコメントを書けませんでした", { error: errName(e) });
  }
  await safeStatus(ctx, scope.sha, "error", target);
  return { exitCode: 1, outcome: `error:${code}` };
}

async function safeStatus(ctx: FlowContext, sha: string, reason: "rate_limited" | "error", target: string): Promise<void> {
  // PR を読む前に失敗した（head SHA が分からない）ときは Status を付けない（success にもならない）
  if (!/^[0-9a-f]{40}$/i.test(sha)) return;
  try {
    await ctx.port.setStatus(sha, { state: "pending", reason }, target);
  } catch (e) {
    ctx.logger.error("Status を pending にできませんでした", { error: errName(e) });
  }
}


/** 比較の前に改行をそろえ、末尾の空白を落とす（GitHub の画面で編集すると CRLF になることがあるため） */
export function normalizeNewlines(s: string): string {
  return s.replace(/\r\n?/g, "\n").replace(/\s+$/u, "");
}
