import { describe, expect, it } from "vitest";
import { applyGrade, gradeAnswers } from "../../src/grade/grade.js";
import { hintLevelFor } from "../../src/grade/hints.js";
import { buildAnswerSheet, digestKey, freeAnswerHash, sheetFromFallback } from "../../src/grade/sheet.js";
import { PrQuizError } from "../../src/shared/errors.js";
import { toPublicQuiz } from "../../src/shared/public.js";
import type { AnswerSheet, ChoiceCardState, ChoiceId, GradeResult, QuizState, SecretQuiz } from "../../src/shared/types.js";
import { FakeLlmClient } from "../fakes/fake-llm.js";
import { choiceOnlyQuiz, gradeJson, initialState, pub, quiz } from "./helpers.js";

function sheet(q: SecretQuiz, c1: ChoiceId, c2: ChoiceId, text?: string): AnswerSheet {
  const p = toPublicQuiz(q, false);
  const cards = new Map<number, ChoiceCardState>([
    [1, { status: "answered", choice: c1 }],
    [2, { status: "answered", choice: c2 }],
  ]);
  const picks = new Map();
  if (text !== undefined) picks.set(3, { text, commentId: 9 });
  return buildAnswerSheet(p, cards, picks);
}

describe("gradeAnswers", () => {
  it("選択肢だけのクイズでは LLM 呼び出し0回（全問正解で passed）", async () => {
    const q = choiceOnlyQuiz();
    const llm = new FakeLlmClient();
    const r = await gradeAnswers(q, sheet(q, "C", "A"), initialState(), llm);
    expect(llm.callCount).toBe(0);
    expect(r).toEqual({
      quizId: q.quizId,
      passed: true,
      perQuestion: [
        { n: 1, passed: true, missingKinds: [] },
        { n: 2, passed: true, missingKinds: [] },
      ],
    });
  });

  it("選択肢だけのクイズで1問外す → passed false、LLM 0回", async () => {
    const q = choiceOnlyQuiz();
    const llm = new FakeLlmClient();
    const r = await gradeAnswers(q, sheet(q, "C", "B"), initialState(), llm);
    expect(llm.callCount).toBe(0);
    expect(r.passed).toBe(false);
    expect(r.perQuestion.map((g) => g.passed)).toEqual([true, false]);
  });

  it("全問正解のときだけ passed（記述は LLM 1回）", async () => {
    const q = quiz();
    const llm = new FakeLlmClient().replyJson(gradeJson("grade-200-pass")).replyJson(gradeJson("grade-200-fail"));
    expect((await gradeAnswers(q, sheet(q, "C", "A", "通信しない"), initialState(), llm)).passed).toBe(true);
    const r = await gradeAnswers(q, sheet(q, "C", "A", "通信しない"), initialState(), llm);
    expect(r.passed).toBe(false);
    expect(r.perQuestion[2]).toEqual({ n: 3, passed: false, missingKinds: ["edge_case"] });
    expect(llm.callCount).toBe(2);
  });

  it("選択肢を外して記述が合格でも passed false", async () => {
    const q = quiz();
    const llm = new FakeLlmClient().replyJson(gradeJson("grade-200-pass"));
    const r = await gradeAnswers(q, sheet(q, "D", "A", "通信しない"), initialState(), llm);
    expect(r.passed).toBe(false);
  });

  it("freeCache が当たれば LLM 0回で前回の合否（不合格なら missingKinds ['other']）", async () => {
    const q = quiz();
    const llm = new FakeLlmClient();
    const pass: QuizState = { ...initialState(), freeCache: [{ n: 3, answerHash: freeAnswerHash("通信しない"), passed: true }] };
    const r1 = await gradeAnswers(q, sheet(q, "C", "A", "  通信しない\n"), pass, llm);
    expect(r1.passed).toBe(true);
    const fail: QuizState = { ...initialState(), freeCache: [{ n: 3, answerHash: freeAnswerHash("通信しない"), passed: false }] };
    const r2 = await gradeAnswers(q, sheet(q, "C", "A", "通信しない"), fail, llm);
    expect(r2.perQuestion[2]).toEqual({ n: 3, passed: false, missingKinds: ["other"] });
    expect(llm.callCount).toBe(0);
  });

  it("freeCache のハッシュが違えば LLM を呼ぶ", async () => {
    const q = quiz();
    const llm = new FakeLlmClient().replyJson(gradeJson("grade-200-pass"));
    const st: QuizState = { ...initialState(), freeCache: [{ n: 3, answerHash: freeAnswerHash("前の答え"), passed: false }] };
    await gradeAnswers(q, sheet(q, "C", "A", "新しい答え"), st, llm);
    expect(llm.callCount).toBe(1);
  });

  it("sheet が complete でなければ例外（internal）", async () => {
    const q = quiz();
    const s = sheet(q, "C", "A"); // 記述が無い
    expect(s.complete).toBe(false);
    const err = await gradeAnswers(q, s, initialState(), new FakeLlmClient()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PrQuizError);
    expect((err as PrQuizError).code).toBe("internal");
  });
});

function result(q: SecretQuiz, passes: boolean[], missing: GradeResult["perQuestion"][number]["missingKinds"] = []): GradeResult {
  return {
    quizId: q.quizId,
    passed: passes.every(Boolean),
    perQuestion: q.questions.map((x, i) => ({
      n: x.n,
      passed: passes[i]!,
      missingKinds: x.kind === "free" && !passes[i] ? missing : [],
    })),
  };
}

describe("applyGrade", () => {
  it("attempt +1、lastDigest 更新、外した問だけ fails +1、freeCache、不合格なら passed false", () => {
    const q = quiz();
    const s = sheet(q, "C", "B", "通信しない");
    const st = initialState();
    const out = applyGrade(q, s, st, result(q, [true, false, false], ["edge_case"]));
    expect(out.state).toEqual({
      attempt: 1,
      lastDigest: digestKey(s.digest),
      fails: { 2: 1, 3: 1 },
      freeCache: [{ n: 3, answerHash: freeAnswerHash("通信しない"), passed: false }],
      passed: false,
    });
    // 引数を書き換えない
    expect(st).toEqual(initialState());
  });

  it("正解の問のカードは pass、外した問のカードは fail（弱いヒント・見る場所・足りない観点）", () => {
    const q = quiz();
    const out = applyGrade(q, sheet(q, "C", "B", "x"), initialState(), result(q, [true, false, false], ["edge_case"]));
    expect(out.cards.get(1)).toEqual({ kind: "pass", attempt: 1 });
    expect(out.cards.get(2)).toEqual({
      kind: "fail",
      attempt: 1,
      questionKind: "choice",
      lookAt: ["src/api/books.ts", "src/cache.ts"],
      hint: q.questions[1]!.hints.weak,
      hintLevel: 1,
      missingKinds: [],
    });
    expect(out.cards.get(3)).toMatchObject({
      kind: "fail",
      questionKind: "free",
      hint: q.questions[2]!.hints.weak,
      hintLevel: 1,
      missingKinds: ["edge_case"],
    });
  });

  it("2回目に外した問はやや強いヒント（採点前の state で段階を決める）。問ごとに独立", () => {
    const q = quiz();
    const st: QuizState = { attempt: 1, lastDigest: "0123456789abcdef", fails: { 2: 1 }, freeCache: [], passed: false };
    const out = applyGrade(q, sheet(q, "A", "B", "x"), st, result(q, [false, false, true]));
    expect(out.cards.get(1)).toMatchObject({ kind: "fail", attempt: 2, hintLevel: 1, hint: q.questions[0]!.hints.weak });
    expect(out.cards.get(2)).toMatchObject({ kind: "fail", attempt: 2, hintLevel: 2, hint: q.questions[1]!.hints.stronger });
    expect(out.cards.get(3)).toEqual({ kind: "pass", attempt: 2 });
    expect(out.state.fails).toEqual({ 1: 1, 2: 2 });
  });

  it("合格で passed、全カード pass。freeCache は問ごとに最新1件に置き換え", () => {
    const q = quiz();
    const st: QuizState = {
      attempt: 2,
      lastDigest: "0123456789abcdef",
      fails: { 3: 2 },
      freeCache: [{ n: 3, answerHash: freeAnswerHash("古い"), passed: false }],
      passed: false,
    };
    const out = applyGrade(q, sheet(q, "C", "A", "新しい"), st, result(q, [true, true, true]));
    expect(out.state.passed).toBe(true);
    expect(out.state.attempt).toBe(3);
    expect(out.state.fails).toEqual({ 3: 2 });
    expect(out.state.freeCache).toEqual([{ n: 3, answerHash: freeAnswerHash("新しい"), passed: true }]);
    expect([...out.cards.values()].every((c) => c.kind === "pass" && c.attempt === 3)).toBe(true);
    expect(st.freeCache).toHaveLength(1);
    expect(st.freeCache[0]!.answerHash).toBe(freeAnswerHash("古い"));
  });

  it("フォールバックで採点したら viaFallbackCommentId を入れる", () => {
    const q = quiz();
    const s = sheetFromFallback(
      pub(q),
      { ok: true, answers: new Map([[1, { kind: "choice", choice: "C" }], [2, { kind: "choice", choice: "B" }], [3, { kind: "free", text: "x" }]]) },
      4242,
    );
    const out = applyGrade(q, s, initialState(), result(q, [true, false, true]));
    expect(out.cards.get(1)).toEqual({ kind: "pass", attempt: 1, viaFallbackCommentId: 4242 });
    expect(out.cards.get(2)).toMatchObject({ kind: "fail", viaFallbackCommentId: 4242 });
  });

  it("gradeAnswers → applyGrade の通し（選択肢だけ、LLM 0回）", async () => {
    const q = choiceOnlyQuiz();
    const llm = new FakeLlmClient();
    const s = sheet(q, "C", "A");
    const out = applyGrade(q, s, initialState(), await gradeAnswers(q, s, initialState(), llm));
    expect(out.state.passed).toBe(true);
    expect(llm.callCount).toBe(0);
  });
});

describe("hintLevelFor", () => {
  it("1回目→1、2回目→2、3回目→2、問ごとに独立", () => {
    let st = initialState();
    expect(hintLevelFor(1, st)).toBe(1);
    st = { ...st, fails: { 1: 1 } };
    expect(hintLevelFor(1, st)).toBe(2);
    expect(hintLevelFor(2, st)).toBe(1);
    st = { ...st, fails: { 1: 2, 2: 1 } };
    expect(hintLevelFor(1, st)).toBe(2);
    expect(hintLevelFor(2, st)).toBe(2);
    expect(hintLevelFor(3, st)).toBe(1);
  });
});
