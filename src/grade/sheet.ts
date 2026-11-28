// 答えの組（AnswerSheet）とそのハッシュ（SPEC 2.3-6 / 2.3-9 / 2.3.2）。純関数。
import type {
  AnswerSheet, AnswerValue, CardProblemCode, ChoiceCardState, ParseResult, PublicQuiz,
} from "../shared/types.js";
import type { FreeAnswerPicks } from "./free-answer.js";
import { normalizeFreeText, sha256Hex } from "./text.js";

/**
 * 答えの組のハッシュ `"sha256:<hex>"`。問番号順。記述は改行コードをそろえ NFKC + 前後空白除去、選択肢は記号。
 * 同じ答えなら同じ値（記述の前後空白・全角半角の違いは同じ扱い）。
 */
export function answerDigest(quizId: string, answers: Map<number, AnswerValue>): string {
  const parts = [...answers.entries()]
    .sort(([a], [b]) => a - b)
    .map(([n, v]) => (v.kind === "choice" ? [n, "choice", v.choice] : [n, "free", normalizeFreeText(v.text)]));
  return `sha256:${sha256Hex(JSON.stringify(["pr-quiz/answers@1", quizId, parts]))}`;
}

/** answerDigest の hex 先頭16桁（state の `last` と QuizState.lastDigest に入れる値） */
export function digestKey(digest: string): string {
  return digest.replace(/^sha256:/, "").slice(0, 16);
}

/** 記述の答えを answerDigest と同じ正規化で sha256 した hex 先頭16桁（QuizState.freeCache[].answerHash） */
export function freeAnswerHash(text: string): string {
  return sha256Hex(normalizeFreeText(text)).slice(0, 16);
}

function finish(
  pub: PublicQuiz,
  answers: Map<number, AnswerValue>,
  problems: Array<{ n: number; code: CardProblemCode }>,
  source: AnswerSheet["source"],
  fallbackCommentId?: number,
): AnswerSheet {
  const missing = pub.questions.map((q) => q.n).filter((n) => !answers.has(n));
  const uniq = problems.filter((p, i) => problems.findIndex((x) => x.n === p.n && x.code === p.code) === i);
  const sheet: AnswerSheet = {
    source,
    answers,
    missing,
    problems: uniq,
    complete: missing.length === 0,
    digest: answerDigest(pub.quizId, answers),
  };
  if (fallbackCommentId !== undefined) sheet.fallbackCommentId = fallbackCommentId;
  return sheet;
}

/**
 * カードの経路の答えの組をそろえる（`## 回答` は混ぜない）。
 * - 選択肢: cardStates（C が API で取り直した今の本文を parseChoiceCard したもの）。multiple_checked は未回答 + 形式エラー
 * - 記述: pickFreeAnswer の picks。empty は未回答 + empty_free
 * - extraProblems: C が見つけた tampered / unauthorized など。その問は答えがあっても未回答として扱う
 * missing = 有効な答えの無い問、complete = missing が空。digest は answers から計算（complete のときだけ意味を持つ）
 */
export function buildAnswerSheet(
  pub: PublicQuiz,
  cardStates: Map<number, ChoiceCardState>,
  freePicks: FreeAnswerPicks["picks"],
  extraProblems: Array<{ n: number; code: CardProblemCode }> = [],
): AnswerSheet {
  const answers = new Map<number, AnswerValue>();
  const problems: Array<{ n: number; code: CardProblemCode }> = [];
  for (const q of pub.questions) {
    if (q.kind === "choice") {
      const st = cardStates.get(q.n) ?? { status: "unanswered" };
      if (st.status === "answered") answers.set(q.n, { kind: "choice", choice: st.choice });
      else if (st.status === "multiple_checked") problems.push({ n: q.n, code: "multiple_checked" });
    } else {
      const pick = freePicks.get(q.n);
      if (pick === undefined) continue;
      if ("empty" in pick) problems.push({ n: q.n, code: "empty_free" });
      else if (pick.text.trim() === "") problems.push({ n: q.n, code: "empty_free" });
      else answers.set(q.n, { kind: "free", text: pick.text });
    }
  }
  for (const p of extraProblems) {
    if (!pub.questions.some((q) => q.n === p.n)) continue;
    answers.delete(p.n);
    problems.push({ n: p.n, code: p.code });
  }
  return finish(pub, answers, problems, "cards");
}

/** フォールバック `## 回答` の答えの組（そのコメントの答えだけを使う。カードは見ない） */
export function sheetFromFallback(
  pub: PublicQuiz,
  parsed: Extract<ParseResult, { ok: true }>,
  commentId: number,
): AnswerSheet {
  const answers = new Map<number, AnswerValue>();
  for (const q of pub.questions) {
    const v = parsed.answers.get(q.n);
    if (v !== undefined && v.kind === q.kind) answers.set(q.n, v);
  }
  return finish(pub, answers, [], "fallback", commentId);
}
