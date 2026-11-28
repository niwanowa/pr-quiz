// 採点と、その結果で state を進める（SPEC 2.3-10〜13 / 2.4）。LLM は引数で受け取る。
import { PrQuizError } from "../shared/errors.js";
import type { LlmClient } from "../shared/llm.js";
import type {
  AnswerSheet, CardResultView, GradeOutcome, GradeResult, QuestionGrade, QuizState, SecretQuiz,
} from "../shared/types.js";
import { gradeChoice } from "./choice.js";
import { gradeFree } from "./free.js";
import { hintLevelFor } from "./hints.js";
import { digestKey, freeAnswerHash } from "./sheet.js";

/**
 * 全問を採点する。sheet が complete でなければ例外（呼ぶ側のバグ。PrQuizError code "internal"）。
 * - 選択肢: 記号の一致（LLM は呼ばない）
 * - 記述: state.freeCache に同じ (n, answerHash) があれば LLM を呼ばず前回の合否（不合格なら missingKinds ["other"]）、
 *   無ければ gradeFree
 * passed は全問合格のときだけ true。
 */
export async function gradeAnswers(
  quiz: SecretQuiz,
  sheet: AnswerSheet,
  state: QuizState,
  llm: LlmClient,
): Promise<GradeResult> {
  if (!sheet.complete) throw new PrQuizError("internal", "gradeAnswers: 答えの組がそろっていません");
  const perQuestion: QuestionGrade[] = [];
  for (const q of quiz.questions) {
    const answer = sheet.answers.get(q.n);
    if (answer === undefined) throw new PrQuizError("internal", `gradeAnswers: 問${q.n} の答えがありません`);
    if (q.kind === "choice") {
      perQuestion.push(gradeChoice(q, answer));
      continue;
    }
    if (answer.kind !== "free") throw new PrQuizError("internal", `gradeAnswers: 問${q.n} の答えの種類が違います`);
    const hash = freeAnswerHash(answer.text);
    const cached = state.freeCache.find((c) => c.n === q.n && c.answerHash === hash);
    if (cached !== undefined) {
      perQuestion.push({ n: q.n, passed: cached.passed, missingKinds: cached.passed ? [] : ["other"] });
    } else {
      perQuestion.push(await gradeFree(q, answer.text, llm));
    }
  }
  return { quizId: quiz.quizId, passed: perQuestion.every((g) => g.passed), perQuestion };
}

/**
 * 採点の結果で state を進め、カードの結果欄を作る。引数は書き換えず、新しいオブジェクトを返す。
 * - attempt + 1、lastDigest = digestKey(sheet.digest)、外した問だけ fails + 1、passed = grade.passed
 * - freeCache: 今回の記述の (n, answerHash, passed) で置き換え（問ごとに最新1件）
 * - cards: 正解 → pass、外した → fail（ヒントの段階は採点前の state で hintLevelFor）
 * - sheet.source が fallback なら viaFallbackCommentId を入れる
 */
export function applyGrade(
  quiz: SecretQuiz,
  sheet: AnswerSheet,
  state: QuizState,
  grade: GradeResult,
): GradeOutcome {
  if (grade.quizId !== quiz.quizId) throw new PrQuizError("internal", "applyGrade: quizId が違います");
  const attempt = state.attempt + 1;
  const fails: Record<number, number> = { ...state.fails };
  const freeCache = state.freeCache.map((c) => ({ ...c }));
  const cards = new Map<number, CardResultView>();
  const via =
    sheet.source === "fallback" && sheet.fallbackCommentId !== undefined
      ? { viaFallbackCommentId: sheet.fallbackCommentId }
      : {};

  for (const q of quiz.questions) {
    const g = grade.perQuestion.find((x) => x.n === q.n);
    if (g === undefined) throw new PrQuizError("internal", `applyGrade: 問${q.n} の採点結果がありません`);

    if (q.kind === "free") {
      const answer = sheet.answers.get(q.n);
      if (answer !== undefined && answer.kind === "free") {
        const answerHash = freeAnswerHash(answer.text);
        const i = freeCache.findIndex((c) => c.n === q.n);
        const entry = { n: q.n, answerHash, passed: g.passed };
        if (i >= 0) freeCache.splice(i, 1);
        freeCache.push(entry);
      }
    }

    if (g.passed) {
      cards.set(q.n, { kind: "pass", attempt, ...via });
      continue;
    }
    fails[q.n] = (fails[q.n] ?? 0) + 1;
    const hintLevel = hintLevelFor(q.n, state);
    cards.set(q.n, {
      kind: "fail",
      attempt,
      questionKind: q.kind,
      lookAt: [...q.lookAt],
      hint: hintLevel === 1 ? q.hints.weak : q.hints.stronger,
      hintLevel,
      missingKinds: q.kind === "free" ? [...g.missingKinds] : [],
      ...via,
    });
  }

  const next: QuizState = {
    attempt,
    lastDigest: digestKey(sheet.digest),
    fails,
    freeCache: freeCache.filter((c, i) => freeCache.findIndex((x) => x.n === c.n) === i).sort((a, b) => a.n - b.n),
    passed: grade.passed,
  };
  return { state: next, cards };
}
