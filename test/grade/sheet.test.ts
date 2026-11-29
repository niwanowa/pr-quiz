import { describe, expect, it } from "vitest";
import { parseChoiceCard } from "../../src/grade/cards.js";
import type { FreeAnswerPicks } from "../../src/grade/free-answer.js";
import { parseAnswerComment } from "../../src/grade/parse.js";
import {
  answerDigest, buildAnswerSheet, digestKey, freeAnswerHash, sheetFromFallback,
} from "../../src/grade/sheet.js";
import type { AnswerValue, ChoiceCardState } from "../../src/shared/types.js";
import { commentFixture } from "../fixtures/index.js";
import { check, pub, publicChoice } from "./helpers.js";

function cards(c1: ChoiceCardState, c2: ChoiceCardState) {
  return new Map<number, ChoiceCardState>([[1, c1], [2, c2]]);
}
function free(text: string | null, commentId = 50): FreeAnswerPicks["picks"] {
  const m: FreeAnswerPicks["picks"] = new Map();
  if (text !== null) m.set(3, text.trim() === "" ? { empty: true, commentId } : { text, commentId });
  return m;
}
const A = (choice: "A" | "B" | "C" | "D"): ChoiceCardState => ({ status: "answered", choice });
const UN: ChoiceCardState = { status: "unanswered" };

describe("buildAnswerSheet", () => {
  it("全問そろうと complete（カードの本文から読んだ状態で）", () => {
    const p = pub();
    const c1 = parseChoiceCard(check(commentFixture("card-choice-1"), "C"), publicChoice(p, 1));
    const c2 = parseChoiceCard(check(commentFixture("card-choice-2"), "A"), publicChoice(p, 2));
    const s = buildAnswerSheet(p, cards(c1, c2), free("通信しない"));
    expect(s.source).toBe("cards");
    expect(s.complete).toBe(true);
    expect(s.missing).toEqual([]);
    expect(s.problems).toEqual([]);
    expect(s.answers.get(1)).toEqual({ kind: "choice", choice: "C" });
    expect(s.answers.get(3)).toEqual({ kind: "free", text: "通信しない" });
    expect(s.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(s.fallbackCommentId).toBeUndefined();
  });

  it("1問でも未回答なら complete でない", () => {
    expect(buildAnswerSheet(pub(), cards(A("C"), UN), free("x")).missing).toEqual([2]);
    const s = buildAnswerSheet(pub(), cards(A("C"), A("A")), free(null));
    expect(s.complete).toBe(false);
    expect(s.missing).toEqual([3]);
    expect(s.problems).toEqual([]);
  });

  it("cardStates に無い選択肢の問は未回答", () => {
    const s = buildAnswerSheet(pub(), new Map([[1, A("C")]]), free("x"));
    expect(s.missing).toEqual([2]);
  });

  it("チェック2つ → 未回答 + multiple_checked", () => {
    const s = buildAnswerSheet(pub(), cards(A("C"), { status: "multiple_checked" }), free("x"));
    expect(s.complete).toBe(false);
    expect(s.missing).toEqual([2]);
    expect(s.problems).toEqual([{ n: 2, code: "multiple_checked" }]);
    expect(s.answers.has(2)).toBe(false);
  });

  it("記述が空 → 未回答 + empty_free", () => {
    const s = buildAnswerSheet(pub(), cards(A("C"), A("A")), free("  "));
    expect(s.complete).toBe(false);
    expect(s.missing).toEqual([3]);
    expect(s.problems).toEqual([{ n: 3, code: "empty_free" }]);
  });

  it("extraProblems（tampered / unauthorized）は problems に入り、その問は未回答", () => {
    const s = buildAnswerSheet(pub(), cards(UN, A("A")), free("x"), [{ n: 1, code: "tampered" }]);
    expect(s.problems).toEqual([{ n: 1, code: "tampered" }]);
    expect(s.missing).toEqual([1]);
    // 答えがあっても、C が見つけた問題のある問は未回答として扱う
    const t = buildAnswerSheet(pub(), cards(A("C"), A("A")), free("x"), [{ n: 2, code: "unauthorized" }]);
    expect(t.complete).toBe(false);
    expect(t.missing).toEqual([2]);
  });
});

describe("sheetFromFallback", () => {
  it("フォールバックの答えの組（complete、source fallback、コメント id 付き）", () => {
    const parsed = parseAnswerComment(commentFixture("answer-fallback"), pub());
    if (parsed === null || !parsed.ok) throw new Error("fixture が読めない");
    const s = sheetFromFallback(pub(), parsed, 777);
    expect(s.source).toBe("fallback");
    expect(s.fallbackCommentId).toBe(777);
    expect(s.complete).toBe(true);
    expect(s.problems).toEqual([]);
  });

  it("カードと同じ答えなら同じ digest", () => {
    const parsed = parseAnswerComment("## 回答\n1. C\n2. A\n3. 通信しない", pub());
    if (parsed === null || !parsed.ok) throw new Error("読めない");
    const f = sheetFromFallback(pub(), parsed, 1);
    const c = buildAnswerSheet(pub(), cards(A("C"), A("A")), free("通信しない"));
    expect(f.digest).toBe(c.digest);
  });
});

describe("answerDigest / digestKey / freeAnswerHash", () => {
  const ans = (c1: "A" | "B" | "C" | "D", text: string) =>
    new Map<number, AnswerValue>([[1, { kind: "choice", choice: c1 }], [2, { kind: "choice", choice: "A" }], [3, { kind: "free", text }]]);

  it("同じ答えなら同じ digest（記述の前後空白・全角半角・改行コード・Map の順の違いは同じ扱い）", () => {
    const d = answerDigest("q1", ans("C", "API を2回目は呼ばない\n空でも保存"));
    expect(answerDigest("q1", ans("C", "  ＡＰＩ を２回目は呼ばない\r\n空でも保存\n\n"))).toBe(d);
    const reordered = new Map([...ans("C", "API を2回目は呼ばない\n空でも保存").entries()].reverse());
    expect(answerDigest("q1", reordered)).toBe(d);
  });

  it("チェックを変える・記述を変える・quizId が違う → digest が変わる", () => {
    const d = answerDigest("q1", ans("C", "x"));
    expect(answerDigest("q1", ans("B", "x"))).not.toBe(d);
    expect(answerDigest("q1", ans("C", "y"))).not.toBe(d);
    expect(answerDigest("q2", ans("C", "x"))).not.toBe(d);
  });

  it("digestKey は hex 先頭16桁、freeAnswerHash は同じ正規化の16桁", () => {
    const d = answerDigest("q1", ans("C", "x"));
    expect(digestKey(d)).toBe(d.slice("sha256:".length, "sha256:".length + 16));
    expect(digestKey(d)).toMatch(/^[0-9a-f]{16}$/);
    expect(freeAnswerHash("  通信しない\r\n")).toBe(freeAnswerHash("通信しない"));
    expect(freeAnswerHash("ＡＰＩ")).toBe(freeAnswerHash("API"));
    expect(freeAnswerHash("a")).not.toBe(freeAnswerHash("b"));
    expect(freeAnswerHash("a")).toMatch(/^[0-9a-f]{16}$/);
  });
});
