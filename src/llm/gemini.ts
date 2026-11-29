// GeminiClient（SPEC 5.3）。AI Studio の generateContent を fetch で呼ぶ。
// - キーはヘッダ x-goog-api-key でだけ送る（URL・ログ・例外メッセージに出さない）
// - JSON 出力: generationConfig.responseMimeType = "application/json" + responseJsonSchema（JSON Schema）
// - 429 / 5xx / ネットワークエラーは withBackoff で再試行。400系（429以外）と応答の不正は再試行しない
import type { RetryConfig } from "../shared/config.js";
import { LlmError } from "../shared/errors.js";
import type { LlmClient, LlmRequest } from "../shared/llm.js";
import type { Clock, Logger } from "../shared/ports.js";
import { parseRetryAfter, readGoogleError, TransientError, withBackoff } from "./retry.js";

export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface GeminiClientOptions {
  apiKey: string;
  model: string;
  retry: RetryConfig;
  clock: Clock;
  logger?: Logger;
  fetch?: FetchLike;
  random?: () => number;
  baseUrl?: string;
  /** 1回のリクエストのタイムアウト（既定 120秒） */
  timeoutMs?: number;
  /**
   * スキーマを入れる generationConfig のフィールド名。既定 responseJsonSchema（JSON Schema をそのまま受け付ける）。
   * responseSchema は OpenAPI 3.0 の一部の Schema オブジェクト（型名などが違う）なので、既定では使わない。
   */
  schemaField?: "responseJsonSchema" | "responseSchema";
}

interface GeminiPart { text?: unknown; thought?: unknown }
interface GeminiCandidate { content?: { parts?: GeminiPart[] }; finishReason?: unknown }
interface GeminiResponse { candidates?: GeminiCandidate[]; promptFeedback?: { blockReason?: unknown } }

export class GeminiClient implements LlmClient {
  readonly model: string;
  private readonly apiKey: string;
  private readonly opts: GeminiClientOptions;
  private readonly fetchImpl: FetchLike;

  constructor(opts: GeminiClientOptions) {
    if (opts.apiKey.trim() === "") throw new LlmError("gemini: api key is empty");
    this.apiKey = opts.apiKey.trim();
    this.model = opts.model;
    this.opts = opts;
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  /** キーを含まない URL */
  endpoint(): string {
    const base = (this.opts.baseUrl ?? GEMINI_BASE_URL).replace(/\/+$/, "");
    return `${base}/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;
  }

  requestBody(req: LlmRequest): Record<string, unknown> {
    const schemaField = this.opts.schemaField ?? "responseJsonSchema";
    return {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: [{ role: "user", parts: [{ text: req.user }] }],
      generationConfig: {
        responseMimeType: "application/json",
        [schemaField]: req.jsonSchema,
        temperature: req.temperature,
        maxOutputTokens: req.maxOutputTokens,
      },
    };
  }

  async generateJson(req: LlmRequest): Promise<unknown> {
    const url = this.endpoint();
    const body = JSON.stringify(this.requestBody(req));
    const backoff = {
      retry: this.opts.retry,
      clock: this.opts.clock,
      label: "gemini",
      ...(this.opts.logger !== undefined ? { logger: this.opts.logger } : {}),
      ...(this.opts.random !== undefined ? { random: this.opts.random } : {}),
    };
    return withBackoff(async (attempt) => {
      const res = await this.post(url, body, attempt);
      return this.readResponse(res);
    }, backoff);
  }

  private async post(url: string, body: string, attempt: number): Promise<Response> {
    const timeoutMs = this.opts.timeoutMs ?? 120_000;
    try {
      return await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // 例外の中身（URL やヘッダを含みうる）はログに出さない
      this.opts.logger?.warn("gemini: 通信エラー", { attempt, error: errorName(err) });
      throw new TransientError("network", "gemini: network error");
    }
  }

  private async readResponse(res: Response): Promise<unknown> {
    const status = res.status;
    const text = await res.text().catch(() => "");
    let json: unknown = undefined;
    try {
      json = text === "" ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }

    if (status === 429) {
      const info = readGoogleError(json);
      const header = parseRetryAfter(res.headers.get("retry-after"), this.opts.clock.now());
      const retryAfterMs = header ?? info.retryDelayMs;
      throw new TransientError("rate_limit", "gemini: 429", {
        httpStatus: 429,
        daily: info.daily,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }
    if (status >= 500 || status === 408) {
      const header = parseRetryAfter(res.headers.get("retry-after"), this.opts.clock.now());
      throw new TransientError("server", `gemini: ${status}`, {
        httpStatus: status,
        ...(header !== undefined ? { retryAfterMs: header } : {}),
      });
    }
    if (status < 200 || status >= 300) {
      const info = readGoogleError(json);
      this.opts.logger?.warn("gemini: エラー応答", { status, googleStatus: info.status ?? "" });
      throw new LlmError(`gemini: HTTP ${status}`, { httpStatus: status });
    }

    return extractJson(json);
  }
}

function errorName(err: unknown): string {
  if (err instanceof Error) return err.name;
  return typeof err;
}

/**
 * 200 の応答本文から、モデルの出力テキストを JSON として取り出す。不正なら LlmError。
 * - 出力が JSON として読めない・空・途中で切れた（MAX_TOKENS）・候補が無い → invalidOutput: true の LlmError
 *   （出題では「応答JSONの不正」として作り直し枠で1回やり直す。SPEC 2.7-5）
 * - 安全フィルタなどで止められた（blockReason、STOP / MAX_TOKENS 以外の finishReason）→ httpStatus 200 の LlmError（やり直さない）
 */
export function extractJson(json: unknown): unknown {
  if (typeof json !== "object" || json === null) {
    throw new LlmError("gemini: response is not JSON", { httpStatus: 200 });
  }
  const r = json as GeminiResponse;
  if (r.promptFeedback?.blockReason !== undefined) {
    throw new LlmError(`gemini: prompt blocked (${String(r.promptFeedback.blockReason)})`, { httpStatus: 200 });
  }
  const cand = r.candidates?.[0];
  if (cand === undefined) throw new LlmError("gemini: no candidates", { invalidOutput: true });
  const finish = cand.finishReason;
  if (finish === "MAX_TOKENS") throw new LlmError("gemini: finishReason MAX_TOKENS", { invalidOutput: true });
  if (finish !== undefined && finish !== "STOP") {
    throw new LlmError(`gemini: finishReason ${String(finish)}`, { httpStatus: 200 });
  }
  const parts = cand.content?.parts ?? [];
  const text = parts
    .filter((p) => p.thought !== true && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("");
  if (text.trim() === "") throw new LlmError("gemini: empty output", { invalidOutput: true });
  try {
    return JSON.parse(stripFence(text));
  } catch {
    throw new LlmError("gemini: output is not valid JSON", { invalidOutput: true });
  }
}

/** まれにコードフェンスで囲んで返すことがあるので外す */
function stripFence(s: string): string {
  const t = s.trim();
  const m = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(t);
  return m !== null && m[1] !== undefined ? m[1] : t;
}
