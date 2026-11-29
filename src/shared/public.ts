// 公開ビュー（SPEC 3.3 / 4.6）。コメントに出してよいのは PublicQuiz だけ。
// 実装者 A/B/C はこのファイルを編集しない。
import type { PublicQuestion, PublicQuiz, SecretQuiz } from "./types.js";

/** correct / rubric / hints / lookAt を落とした公開ビューを作る（新しいオブジェクトを返し、元を共有しない） */
export function toPublicQuiz(q: SecretQuiz, touchesWorkflows: boolean): PublicQuiz {
  const questions: PublicQuestion[] = q.questions.map((sq): PublicQuestion => {
    if (sq.kind === "choice") {
      return {
        n: sq.n,
        kind: "choice",
        prompt: sq.prompt,
        choices: sq.choices.map((c) => ({ id: c.id, text: c.text })),
      };
    }
    return { n: sq.n, kind: "free", prompt: sq.prompt };
  });
  return {
    quizId: q.quizId,
    pr: q.pr,
    headSha: q.headSha,
    model: q.model,
    truncated: q.truncated,
    touchesWorkflows,
    questions,
  };
}
