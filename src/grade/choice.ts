// 選択肢の採点（記号の一致。LLM は呼ばない）。純関数。
import type { AnswerValue, ChoiceQuestion, QuestionGrade } from "../shared/types.js";

export function gradeChoice(q: ChoiceQuestion, answer: AnswerValue): QuestionGrade {
  const passed = answer.kind === "choice" && answer.choice === q.correct;
  return { n: q.n, passed, missingKinds: [] };
}
