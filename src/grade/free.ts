// 記述の採点（LLM でルーブリックの要点ごとに covered を判定）。LLM は引数で受け取る。
import { LlmError } from "../shared/errors.js";
import type { LlmClient } from "../shared/llm.js";
import type { FreeQuestion, MissingKind, QuestionGrade } from "../shared/types.js";
import { MISSING_KINDS } from "../shared/types.js";
import { buildFreeGradePrompt } from "./prompt.js";
import { FREE_GRADE_JSON_SCHEMA } from "./schema.js";

/** 採点の応答の上限トークン（points と missingKinds だけなので小さくてよいが、思考トークンの分の余裕を持たせる） */
export const FREE_GRADE_MAX_OUTPUT_TOKENS = 2048;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 応答を検査して、要点 id → covered を返す。
 * points が rubric の id とちょうど一致しない（未知・欠け・重複）、型が違う → LlmError（httpStatus 無し）。
 * エラーの文はログ用で、回答やルーブリックの文を含めない。
 */
function readPoints(q: FreeQuestion, res: unknown): Map<string, boolean> {
  if (!isRecord(res) || !Array.isArray(res.points)) {
    throw new LlmError("採点の応答の形が不正です（points が配列ではない）");
  }
  const expected = new Set(q.rubric.map((p) => p.id));
  const covered = new Map<string, boolean>();
  for (const p of res.points) {
    if (!isRecord(p) || typeof p.id !== "string" || typeof p.covered !== "boolean") {
      throw new LlmError("採点の応答の形が不正です（points の要素の型が違う）");
    }
    if (!expected.has(p.id)) throw new LlmError("採点の応答に未知の要点 id があります");
    if (covered.has(p.id)) throw new LlmError("採点の応答で要点 id が重複しています");
    covered.set(p.id, p.covered);
  }
  if (covered.size !== expected.size) throw new LlmError("採点の応答で要点が欠けています");
  if (res.missingKinds !== undefined && !Array.isArray(res.missingKinds)) {
    throw new LlmError("採点の応答の形が不正です（missingKinds が配列ではない）");
  }
  return covered;
}

function readMissingKinds(res: unknown): MissingKind[] {
  const raw = isRecord(res) && Array.isArray(res.missingKinds) ? res.missingKinds : [];
  const out: MissingKind[] = [];
  for (const k of raw) {
    if (typeof k === "string" && (MISSING_KINDS as readonly string[]).includes(k) && !out.includes(k as MissingKind)) {
      out.push(k as MissingKind);
    }
  }
  return out;
}

/**
 * 記述を採点する。必須の要点が全部 covered なら合格（任意の要点は合否に関係しない）。
 * 返すのは合否と missingKinds（MissingKind 以外は捨てる。不合格で空なら ["other"]、合格なら []）だけ。
 * 採点モデルの自由文は返さない。RateLimitError / LlmError は捕まえずにそのまま投げる。
 */
export async function gradeFree(q: FreeQuestion, answer: string, llm: LlmClient): Promise<QuestionGrade> {
  const { system, user } = buildFreeGradePrompt(q, answer);
  const res = await llm.generateJson({
    system,
    user,
    jsonSchema: FREE_GRADE_JSON_SCHEMA,
    temperature: 0,
    maxOutputTokens: FREE_GRADE_MAX_OUTPUT_TOKENS,
  });
  const covered = readPoints(q, res);
  const passed = q.rubric.every((p) => !p.required || covered.get(p.id) === true);
  if (passed) return { n: q.n, passed: true, missingKinds: [] };
  const kinds = readMissingKinds(res);
  return { n: q.n, passed: false, missingKinds: kinds.length > 0 ? kinds : ["other"] };
}
