// テスト用のフィクスチャを読む小さなヘルパー。中身はすべてテスト用で、本物のキーや暗号文は無い。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { SecretQuiz } from "../../src/shared/types.js";

const here = dirname(fileURLToPath(import.meta.url));

/** test/fixtures/ からの相対パスで、テキストとして読む（改行は LF にそろえる） */
export function fixtureText(rel: string): string {
  return readFileSync(join(here, rel), "utf8").replace(/\r\n/g, "\n");
}

/** test/fixtures/ からの相対パスで、JSON として読む（毎回新しいオブジェクト） */
export function fixtureJson<T = unknown>(rel: string): T {
  return JSON.parse(fixtureText(rel)) as T;
}

// ---- よく使うもの ----

/** 差分サンプル: small（books.ts + cache.ts）, workflow-change, lock-only, tiny, injection */
export function diffFixture(name: "small" | "workflow-change" | "lock-only" | "tiny" | "injection"): string {
  return fixtureText(`diffs/${name}.diff`);
}

/** small.diff に対応する SecretQuiz（選択肢2問 + 記述1問。並べ替え済み） */
export function secretQuizFixture(): SecretQuiz {
  return fixtureJson<SecretQuiz>("quiz/secret-quiz.json");
}

/** 3.1 の形のモデル出力（並べ替え前、correct フラグ付き） */
export function modelOutputFixture(name: "valid" | "invalid-hint"): unknown {
  return fixtureJson(`quiz/model-output-${name}.json`);
}

/** Gemini generateContent の応答本文 */
export type GeminiFixtureName =
  | "generate-200" | "grade-200-pass" | "grade-200-fail" | "200-not-json" | "200-safety-blocked"
  | "429-retryinfo" | "429-daily" | "429-plain" | "500" | "503" | "400";
export function geminiFixture(name: GeminiFixtureName): unknown {
  return fixtureJson(`gemini/${name}.json`);
}

/** Webhook イベントの payload */
export type EventFixtureName =
  | "issue_comment-card-checked" | "issue_comment-card-tampered" | "issue_comment-card-checked-by-other"
  | "issue_comment-created-prefix" | "issue_comment-created-quote" | "issue_comment-created-fallback"
  | "pull_request-opened" | "pull_request-fork-opened" | "workflow_run-fork-completed";
export function eventFixture<T = Record<string, unknown>>(name: EventFixtureName): T {
  return fixtureJson<T>(`events/${name}.json`);
}

/** コメント本文のサンプル（3.6.1 の形）。header の暗号ブロックは偽物 */
export type CommentFixtureName =
  | "header" | "card-choice-1" | "card-choice-2" | "card-free-3"
  | "answer-prefix" | "answer-quote" | "answer-fallback";
export function commentFixture(name: CommentFixtureName): string {
  return fixtureText(`comments/${name}.md`);
}

/** テスト用の 32 バイト鍵（base64）。本物のキーではない */
export const TEST_STORE_KEY_B64 = Buffer.alloc(32, 7).toString("base64");
/** テスト用の Gemini キー。本物のキーではない */
export const TEST_GEMINI_KEY = "test-gemini-key-not-real-000000";
