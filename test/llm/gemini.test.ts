import { describe, expect, it } from "vitest";
import { GeminiClient, extractJson, type FetchLike } from "../../src/llm/gemini.js";
import { backoffDelayMs, parseDuration, parseRetryAfter, readGoogleError, TransientError, withBackoff } from "../../src/llm/retry.js";
import { DEFAULT_CONFIG, type RetryConfig } from "../../src/shared/config.js";
import { LlmError, RateLimitError } from "../../src/shared/errors.js";
import type { LlmRequest } from "../../src/shared/llm.js";
import { FakeClock, MemoryLogger } from "../fakes/fake-github.js";
import { geminiFixture, TEST_GEMINI_KEY, type GeminiFixtureName } from "../fixtures/index.js";

const retry: RetryConfig = { ...DEFAULT_CONFIG.retry };
const REQ: LlmRequest = {
  system: "sys",
  user: "usr",
  jsonSchema: { type: "object", properties: { questions: { type: "array" } } },
  temperature: 0.4,
  maxOutputTokens: 8192,
};

interface Call { url: string; init: RequestInit }

function fakeFetch(replies: Array<{ status: number; body: unknown; headers?: Record<string, string> } | Error>) {
  const calls: Call[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const r = replies.shift();
    if (r === undefined) throw new Error("no more replies");
    if (r instanceof Error) throw r;
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), {
      status: r.status,
      headers: { "content-type": "application/json", ...(r.headers ?? {}) },
    });
  };
  return { fn, calls };
}

function fx(name: GeminiFixtureName, status: number, headers?: Record<string, string>) {
  return { status, body: geminiFixture(name), ...(headers !== undefined ? { headers } : {}) };
}

function client(replies: Parameters<typeof fakeFetch>[0], r: RetryConfig = retry) {
  const clock = new FakeClock();
  const logger = new MemoryLogger();
  const f = fakeFetch(replies);
  const c = new GeminiClient({
    apiKey: TEST_GEMINI_KEY,
    model: "gemini-4-hydrogen",
    retry: r,
    clock,
    logger,
    fetch: f.fn,
    random: () => 0.5,
  });
  return { c, clock, logger, calls: f.calls };
}

describe("GeminiClient", () => {
  it("200 → モデルの出力 JSON を返す。キーはヘッダにあり URL に無い", async () => {
    const { c, calls, logger } = client([fx("generate-200", 200)]);
    const out = (await c.generateJson(REQ)) as { questions: unknown[] };
    expect(out.questions).toHaveLength(3);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent");
    expect(call.url).not.toContain(TEST_GEMINI_KEY);
    expect(call.url).not.toContain("key=");
    expect((call.init.headers as Record<string, string>)["x-goog-api-key"]).toBe(TEST_GEMINI_KEY);
    const body = JSON.parse(call.init.body as string);
    expect(body.generationConfig).toEqual({
      responseMimeType: "application/json",
      responseJsonSchema: REQ.jsonSchema,
      temperature: 0.4,
      maxOutputTokens: 8192,
    });
    expect(body.systemInstruction).toEqual({ parts: [{ text: "sys" }] });
    expect(body.contents).toEqual([{ role: "user", parts: [{ text: "usr" }] }]);
    expect(body).not.toHaveProperty("key");
    expect(logger.text()).not.toContain(TEST_GEMINI_KEY);
  });

  it("429 → 200 で成功（RetryInfo.retryDelay に従って待つ）", async () => {
    const { c, clock, calls } = client([fx("429-retryinfo", 429), fx("grade-200-pass", 200)]);
    const out = (await c.generateJson(REQ)) as { points: unknown[] };
    expect(out.points).toHaveLength(3);
    expect(calls).toHaveLength(2);
    expect(clock.sleeps).toEqual([26_000]);
  });

  it("Retry-After ヘッダがあればそれに従う（RetryInfo より優先）", async () => {
    const { c, clock } = client([fx("429-retryinfo", 429, { "retry-after": "7" }), fx("grade-200-pass", 200)]);
    await c.generateJson(REQ);
    expect(clock.sleeps).toEqual([7_000]);
  });

  it("ずっと 429 → maxAttempts 回で RateLimitError（daily: false）", async () => {
    const { c, calls, clock } = client([fx("429-plain", 429), fx("429-plain", 429), fx("429-plain", 429), fx("429-plain", 429)]);
    const err = await c.generateJson(REQ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).daily).toBe(false);
    expect((err as RateLimitError).attempts).toBe(4);
    expect(calls).toHaveLength(4);
    // 指数バックオフ（equal jitter, random=0.5）: 2000*0.75, 4000*0.75, 8000*0.75
    expect(clock.sleeps).toEqual([1500, 3000, 6000]);
  });

  it("合計上限で打ち切る", async () => {
    const r: RetryConfig = { maxAttempts: 10, baseDelayMs: 2000, maxDelayMs: 60_000, totalBudgetMs: 50_000 };
    const replies = Array.from({ length: 10 }, () => fx("429-retryinfo", 429));
    const { c, calls, clock } = client(replies, r);
    const err = await c.generateJson(REQ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    // 26s 待って 2回目、次の 26s は合計 50s を超えるので打ち切り
    expect(clock.sleeps).toEqual([26_000]);
    expect(calls).toHaveLength(2);
  });

  it("1回の待ち上限を超える指示（retryDelay > maxDelayMs）→ 待たずに RateLimitError", async () => {
    const big = geminiFixture("429-retryinfo") as { error: { details: Array<Record<string, unknown>> } };
    big.error.details[2] = { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "120s" };
    const { c, clock } = client([{ status: 429, body: big }]);
    const err = await c.generateJson(REQ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfterMs).toBe(120_000);
    expect(clock.sleeps).toEqual([]);
  });

  it("日次枠（quotaId に PerDay）→ 1回で RateLimitError{daily:true}", async () => {
    const { c, calls, clock } = client([fx("429-daily", 429), fx("grade-200-pass", 200)]);
    const err = await c.generateJson(REQ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).daily).toBe(true);
    expect(calls).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
  });

  it("500 / 503 は再試行する", async () => {
    const { c, calls } = client([fx("500", 500), fx("503", 503), fx("grade-200-fail", 200)]);
    const out = (await c.generateJson(REQ)) as { missingKinds: string[] };
    expect(out.missingKinds).toEqual(["edge_case"]);
    expect(calls).toHaveLength(3);
  });

  it("5xx を使い切る → LlmError（httpStatus）", async () => {
    const { c } = client([fx("500", 500), fx("500", 500), fx("500", 500), fx("503", 503)]);
    const err = await c.generateJson(REQ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(err).not.toBeInstanceOf(RateLimitError);
    expect((err as LlmError).httpStatus).toBe(503);
  });

  it("ネットワークエラーは再試行する", async () => {
    const { c, calls, logger } = client([new TypeError("fetch failed"), fx("grade-200-pass", 200)]);
    await c.generateJson(REQ);
    expect(calls).toHaveLength(2);
    expect(logger.text()).not.toContain(TEST_GEMINI_KEY);
  });

  it("400 は再試行せず LlmError", async () => {
    const { c, calls } = client([fx("400", 400), fx("grade-200-pass", 200)]);
    const err = await c.generateJson(REQ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).httpStatus).toBe(400);
    expect(calls).toHaveLength(1);
  });

  it("応答 JSON の不正・安全ブロック → 再試行せず LlmError", async () => {
    for (const name of ["200-not-json", "200-safety-blocked"] as const) {
      const { c, calls } = client([fx(name, 200), fx("grade-200-pass", 200)]);
      const err = await c.generateJson(REQ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LlmError);
      expect(calls).toHaveLength(1);
    }
  });

  it("例外メッセージ・ログにキーが出ない", async () => {
    const { c, logger } = client([fx("400", 400)]);
    const err = (await c.generateJson(REQ).catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(TEST_GEMINI_KEY);
    expect(String(err.stack)).not.toContain(TEST_GEMINI_KEY);
    expect(logger.text()).not.toContain(TEST_GEMINI_KEY);
  });

  it("空のキーは受け付けない", () => {
    expect(() => new GeminiClient({ apiKey: " ", model: "m", retry, clock: new FakeClock() })).toThrow(LlmError);
  });
});

describe("retry の部品", () => {
  it("readGoogleError: RetryInfo と QuotaFailure（PerDay）を読む", () => {
    expect(readGoogleError(geminiFixture("429-retryinfo"))).toEqual({ status: "RESOURCE_EXHAUSTED", retryDelayMs: 26_000, daily: false });
    expect(readGoogleError(geminiFixture("429-daily"))).toEqual({ status: "RESOURCE_EXHAUSTED", retryDelayMs: 40_000, daily: true });
    expect(readGoogleError(geminiFixture("429-plain"))).toEqual({ status: "RESOURCE_EXHAUSTED", daily: false });
    expect(readGoogleError(null)).toEqual({ daily: false });
    expect(readGoogleError({ error: { details: "x" } })).toEqual({ daily: false });
  });

  it("parseDuration / parseRetryAfter", () => {
    expect(parseDuration("26s")).toBe(26_000);
    expect(parseDuration("1.5s")).toBe(1_500);
    expect(parseDuration("26")).toBeUndefined();
    const now = new Date("2026-12-10T03:00:00Z");
    expect(parseRetryAfter("3", now)).toBe(3_000);
    expect(parseRetryAfter("Thu, 10 Dec 2026 03:00:10 GMT", now)).toBe(10_000);
    expect(parseRetryAfter("soon", now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });

  it("backoffDelayMs: 指数 + 上限", () => {
    expect(backoffDelayMs(1, retry, () => 0)).toBe(1000);
    expect(backoffDelayMs(1, retry, () => 0.999999)).toBe(2000);
    expect(backoffDelayMs(10, retry, () => 1)).toBe(60_000);
  });

  it("withBackoff: TransientError 以外はそのまま投げる", async () => {
    const e = new Error("boom");
    await expect(withBackoff(async () => { throw e; }, { retry, clock: new FakeClock() })).rejects.toBe(e);
    let n = 0;
    const out = await withBackoff(async () => {
      if (n++ === 0) throw new TransientError("server", "x", { httpStatus: 502 });
      return 42;
    }, { retry, clock: new FakeClock(), random: () => 0 });
    expect(out).toBe(42);
  });

  it("extractJson: コードフェンス付きでも読む。thought の部分は無視", () => {
    expect(extractJson({ candidates: [{ content: { parts: [{ text: "```json\n{\"a\":1}\n```" }] }, finishReason: "STOP" }] })).toEqual({ a: 1 });
    expect(
      extractJson({ candidates: [{ content: { parts: [{ text: "考え中", thought: true }, { text: "{\"b\":2}" }] } }] }),
    ).toEqual({ b: 2 });
    expect(() => extractJson({ candidates: [{ content: { parts: [{ text: "{}" }] }, finishReason: "MAX_TOKENS" }] })).toThrow(LlmError);
    expect(() => extractJson({ candidates: [] })).toThrow(LlmError);
  });
});
