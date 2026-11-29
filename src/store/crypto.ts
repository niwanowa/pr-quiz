// 暗号化ストア（SPEC 3.4）。AES-256-GCM、Node 標準 crypto。
// data = base64url( 0x01(版) || iv(12) || 暗号文 || tag(16) )、平文は SecretQuiz の UTF-8 JSON
// AAD = "pr-quiz/v1|{owner/repo}|{pr}|{headSha}|{quizId}"
import { createCipheriv, createDecipheriv, randomBytes as nodeRandomBytes } from "node:crypto";
import { ConfigError, StoreError } from "../shared/errors.js";
import type { SecretQuiz } from "../shared/types.js";

const VERSION = 0x01;
const IV_LEN = 12;
const TAG_LEN = 16;

export interface StoreAad {
  repo: string;
  pr: number;
  headSha: string;
  quizId: string;
}

export function aadString(a: StoreAad): string {
  return `pr-quiz/v1|${a.repo}|${a.pr}|${a.headSha}|${a.quizId}`;
}

/** QUIZ_STORE_KEY（32バイトの base64）を鍵にする。無い・32バイトでない → ConfigError */
export function parseStoreKey(b64: string | undefined): Buffer {
  if (b64 === undefined || b64.trim() === "") {
    throw new ConfigError("missing_secret", "QUIZ_STORE_KEY is not set");
  }
  const s = b64.trim();
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) {
    throw new ConfigError("internal", "QUIZ_STORE_KEY is not base64");
  }
  const key = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (key.length !== 32) {
    throw new ConfigError("internal", `QUIZ_STORE_KEY must be 32 bytes (got ${key.length})`);
  }
  return key;
}

function checkKey(key: Buffer): void {
  if (key.length !== 32) throw new ConfigError("internal", "store key must be 32 bytes");
}

export function sealQuiz(
  quiz: SecretQuiz,
  key: Buffer,
  randomBytes: (n: number) => Buffer = nodeRandomBytes,
): string {
  checkKey(key);
  const iv = randomBytes(IV_LEN);
  if (iv.length !== IV_LEN) throw new StoreError("iv length");
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LEN });
  cipher.setAAD(Buffer.from(aadString(quiz), "utf8"));
  const plain = Buffer.from(JSON.stringify(quiz), "utf8");
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([VERSION]), iv, enc, tag]).toString("base64url");
}

/**
 * 復号して SecretQuiz を返す。改ざん・AAD違い・鍵違い・形式違いは StoreError。
 * 復号後、中身の repo / pr / headSha / quizId が aad と一致することも確かめる。
 */
export function openQuiz(data: string, aad: StoreAad, key: Buffer): SecretQuiz {
  checkKey(key);
  if (!/^[A-Za-z0-9_-]+$/.test(data)) throw new StoreError("store data is not base64url");
  const raw = Buffer.from(data, "base64url");
  if (raw.length < 1 + IV_LEN + TAG_LEN + 1) throw new StoreError("store data is too short");
  if (raw[0] !== VERSION) throw new StoreError("unknown store version");
  const iv = raw.subarray(1, 1 + IV_LEN);
  const tag = raw.subarray(raw.length - TAG_LEN);
  const enc = raw.subarray(1 + IV_LEN, raw.length - TAG_LEN);
  let plain: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LEN });
    decipher.setAAD(Buffer.from(aadString(aad), "utf8"));
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(enc), decipher.final()]);
  } catch (err) {
    throw new StoreError("store data could not be decrypted", { cause: err });
  }
  let quiz: SecretQuiz;
  try {
    quiz = JSON.parse(plain.toString("utf8")) as SecretQuiz;
  } catch (err) {
    throw new StoreError("store data is not JSON", { cause: err });
  }
  if (
    typeof quiz !== "object" || quiz === null ||
    quiz.schema !== "pr-quiz/quiz@1" ||
    quiz.repo !== aad.repo || quiz.pr !== aad.pr ||
    quiz.headSha !== aad.headSha || quiz.quizId !== aad.quizId ||
    !Array.isArray(quiz.questions)
  ) {
    throw new StoreError("store data does not match the quiz marker");
  }
  return quiz;
}
