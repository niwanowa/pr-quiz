import { describe, expect, it } from "vitest";
import { toPublicQuiz } from "../../src/shared/public.js";
import { findLeak, secretsOf } from "../../src/shared/leak.js";
import { secretQuizFixture } from "../fixtures/index.js";

describe("toPublicQuiz", () => {
  it("correct / rubric / hints / lookAt を落とす", () => {
    const q = secretQuizFixture();
    const pub = toPublicQuiz(q, false);
    const json = JSON.stringify(pub);
    expect(json).not.toContain("correct");
    expect(json).not.toContain("rubric");
    expect(json).not.toContain("hints");
    expect(json).not.toContain("lookAt");
    expect(findLeak(json, secretsOf(q, { includeChoiceTexts: false }))).toBeNull();
  });

  it("問題文と選択肢と問番号を保つ", () => {
    const q = secretQuizFixture();
    const pub = toPublicQuiz(q, true);
    expect(pub.quizId).toBe(q.quizId);
    expect(pub.pr).toBe(q.pr);
    expect(pub.headSha).toBe(q.headSha);
    expect(pub.model).toBe(q.model);
    expect(pub.truncated).toBe(false);
    expect(pub.touchesWorkflows).toBe(true);
    expect(pub.questions.map((x) => [x.n, x.kind])).toEqual([
      [1, "choice"],
      [2, "choice"],
      [3, "free"],
    ]);
    const q1 = pub.questions[0];
    if (q1?.kind !== "choice") throw new Error("q1 should be choice");
    expect(q1.choices.map((c) => c.id)).toEqual(["A", "B", "C", "D"]);
    expect(Object.keys(q1.choices[0] ?? {}).sort()).toEqual(["id", "text"]);
    expect(Object.keys(pub.questions[2] ?? {}).sort()).toEqual(["kind", "n", "prompt"]);
  });

  it("元の SecretQuiz とオブジェクトを共有しない", () => {
    const q = secretQuizFixture();
    const pub = toPublicQuiz(q, false);
    const q1 = pub.questions[0];
    if (q1?.kind !== "choice") throw new Error("q1 should be choice");
    q1.choices[0]!.text = "changed";
    const s1 = q.questions[0];
    if (s1?.kind !== "choice") throw new Error("s1 should be choice");
    expect(s1.choices[0]!.text).not.toBe("changed");
  });
});
