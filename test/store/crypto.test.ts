import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { aadString, openQuiz, parseStoreKey, sealQuiz } from "../../src/store/crypto.js";
import { ConfigError, StoreError } from "../../src/shared/errors.js";
import { secretQuizFixture, TEST_STORE_KEY_B64 } from "../fixtures/index.js";

const key = parseStoreKey(TEST_STORE_KEY_B64);
const quiz = secretQuizFixture();
const aad = { repo: quiz.repo, pr: quiz.pr, headSha: quiz.headSha, quizId: quiz.quizId };

describe("crypto（AES-256-GCM）", () => {
  it("往復できる。data は base64url で、平文を含まない", () => {
    const data = sealQuiz(quiz, key);
    expect(data).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(data, "base64url")[0]).toBe(1);
    expect(data).not.toContain(quiz.quizId);
    expect(openQuiz(data, aad, key)).toEqual(quiz);
  });

  it("毎回違う iv（同じ平文でも違う暗号文）", () => {
    expect(sealQuiz(quiz, key)).not.toBe(sealQuiz(quiz, key));
  });

  it("1バイト改ざん → StoreError", () => {
    const raw = Buffer.from(sealQuiz(quiz, key), "base64url");
    for (const i of [1, 20, raw.length - 1]) {
      const bad = Buffer.from(raw);
      bad[i] = (bad[i] ?? 0) ^ 0x01;
      expect(() => openQuiz(bad.toString("base64url"), aad, key)).toThrow(StoreError);
    }
  });

  it("AAD 違い（別PR・別SHA・別quizId・別repo）→ StoreError", () => {
    const data = sealQuiz(quiz, key);
    expect(() => openQuiz(data, { ...aad, pr: 13 }, key)).toThrow(StoreError);
    expect(() => openQuiz(data, { ...aad, headSha: "f".repeat(40) }, key)).toThrow(StoreError);
    expect(() => openQuiz(data, { ...aad, quizId: "0000000000000000" }, key)).toThrow(StoreError);
    expect(() => openQuiz(data, { ...aad, repo: "mallory/sample" }, key)).toThrow(StoreError);
  });

  it("鍵違い → StoreError", () => {
    const other = parseStoreKey(Buffer.alloc(32, 9).toString("base64"));
    expect(() => openQuiz(sealQuiz(quiz, key), aad, other)).toThrow(StoreError);
  });

  it("鍵が32バイトでない・無い・base64でない → ConfigError", () => {
    expect(() => parseStoreKey(Buffer.alloc(16).toString("base64"))).toThrow(ConfigError);
    expect(() => parseStoreKey(undefined)).toThrow(ConfigError);
    expect(() => parseStoreKey("")).toThrow(ConfigError);
    expect(() => parseStoreKey("not base64 !!")).toThrow(ConfigError);
    expect(() => sealQuiz(quiz, Buffer.alloc(16))).toThrow(ConfigError);
    // base64url の鍵も受け付ける
    expect(parseStoreKey(Buffer.alloc(32, 0xfb).toString("base64url"))).toHaveLength(32);
  });

  it("形式違い・版違い・短すぎ → StoreError", () => {
    expect(() => openQuiz("FAKE_SAMPLE_NOT_A_REAL_CIPHERTEXT", aad, key)).toThrow(StoreError);
    expect(() => openQuiz("", aad, key)).toThrow(StoreError);
    expect(() => openQuiz("a+b/", aad, key)).toThrow(StoreError);
    const raw = Buffer.from(sealQuiz(quiz, key), "base64url");
    raw[0] = 2;
    expect(() => openQuiz(raw.toString("base64url"), aad, key)).toThrow(StoreError);
  });

  it("中身の repo / pr / headSha / quizId がマーカーと一致しない → StoreError", () => {
    // AAD はマーカーどおり、でも中身が違う（同じ鍵で作った別の中身）
    const forged = { ...quiz, pr: 99 };
    const data = sealQuizWithAad(forged, aad);
    expect(() => openQuiz(data, aad, key)).toThrow(StoreError);
  });

  it("AAD の形", () => {
    expect(aadString(aad)).toBe(`pr-quiz/v1|alice/sample|12|${quiz.headSha}|${quiz.quizId}`);
  });
});

/** AAD をマーカーの値で作り、中身は別にした暗号文（中身の照合のテスト用） */
function sealQuizWithAad(q: typeof quiz, a: typeof aad): string {
  // sealQuiz は q 自身から AAD を作るので、crypto を直接使って同じ形式で作る
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aadString(a), "utf8"));
  const enc = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(q), "utf8")), cipher.final()]);
  return Buffer.concat([Buffer.from([1]), iv, enc, cipher.getAuthTag()]).toString("base64url");
}
