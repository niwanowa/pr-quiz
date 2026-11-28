// test/grade 用の小道具
import { toPublicQuiz } from "../../src/shared/public.js";
import type { ChoiceQuestion, FreeQuestion, PublicQuiz, QuizState, SecretQuiz } from "../../src/shared/types.js";
import { geminiFixture, secretQuizFixture } from "../fixtures/index.js";

export function quiz(): SecretQuiz {
  return secretQuizFixture();
}

export function pub(q: SecretQuiz = quiz()): PublicQuiz {
  return toPublicQuiz(q, false);
}

/** 選択肢だけのクイズ（記述の問3を落としたもの） */
export function choiceOnlyQuiz(): SecretQuiz {
  const q = quiz();
  return { ...q, questions: q.questions.filter((x) => x.kind === "choice") };
}

export function choiceQ(q: SecretQuiz, n: number): ChoiceQuestion {
  const x = q.questions.find((y) => y.n === n);
  if (x === undefined || x.kind !== "choice") throw new Error(`問${n} は選択肢ではない`);
  return x;
}

export function freeQ(q: SecretQuiz, n = 3): FreeQuestion {
  const x = q.questions.find((y) => y.n === n);
  if (x === undefined || x.kind !== "free") throw new Error(`問${n} は記述ではない`);
  return x;
}

export function publicChoice(p: PublicQuiz, n: number) {
  const x = p.questions.find((y) => y.n === n);
  if (x === undefined || x.kind !== "choice") throw new Error(`問${n} は選択肢ではない`);
  return x;
}

export function initialState(): QuizState {
  return { attempt: 0, lastDigest: null, fails: {}, freeCache: [], passed: false };
}

/** Gemini generateContent の包みから、中の採点 JSON を取り出す */
export function gradeJson(name: "grade-200-pass" | "grade-200-fail"): unknown {
  const wrapped = geminiFixture(name) as {
    candidates: Array<{ content: { parts: Array<{ text: string }> } }>;
  };
  return JSON.parse(wrapped.candidates[0]!.content.parts[0]!.text);
}

/** カードのチェック欄で、指定の記号の行だけ [x] にする */
export function check(card: string, ...ids: string[]): string {
  return card
    .split("\n")
    .map((l) => {
      const m = /^- \[ \] ([A-D])\. /.exec(l);
      return m && ids.includes(m[1]!) ? l.replace("- [ ]", "- [x]") : l;
    })
    .join("\n");
}
