import { describe, expect, it } from "vitest";
import { classifyCardEdit, parseChoiceCard } from "../../src/grade/cards.js";
import { commentFixture } from "../fixtures/index.js";
import { check, pub, publicChoice } from "./helpers.js";

const card1 = () => commentFixture("card-choice-1");
const q1 = () => publicChoice(pub(), 1);

describe("parseChoiceCard", () => {
  it("チェック無し → unanswered", () => {
    expect(parseChoiceCard(card1(), q1())).toEqual({ status: "unanswered" });
  });

  it("[x] 1つ → answered", () => {
    expect(parseChoiceCard(check(card1(), "C"), q1())).toEqual({ status: "answered", choice: "C" });
  });

  it("[X]（大文字）1つ → answered", () => {
    const body = card1().replace("- [ ] B. ", "- [X] B. ");
    expect(parseChoiceCard(body, q1())).toEqual({ status: "answered", choice: "B" });
  });

  it("行頭の空白・CRLF でも読める", () => {
    const body = check(card1(), "D").replace("- [x] D. ", "  - [x] D. ").replace(/\n/g, "\r\n");
    expect(parseChoiceCard(body, q1())).toEqual({ status: "answered", choice: "D" });
  });

  it("2つ以上 → multiple_checked（どれか1つを選ばない）", () => {
    expect(parseChoiceCard(check(card1(), "A", "C"), q1())).toEqual({ status: "multiple_checked" });
    expect(parseChoiceCard(check(card1(), "A", "B", "C", "D"), q1())).toEqual({ status: "multiple_checked" });
  });

  it("カード本文の他の場所の [x] は数えない", () => {
    const body = card1()
      .replace("どれですか？", "どれですか？ [x] A. のような書き方もある")
      .replace("1つだけチェックを入れてください。", "- [x] 1つだけチェックを入れてください。\n* [x] B. 箇条の記号が違う");
    expect(parseChoiceCard(body, q1())).toEqual({ status: "unanswered" });
  });

  it("結果欄の中の文字は無視する", () => {
    const body = check(card1(), "C").replace("**状態**: 未回答", "- [x] A. 結果欄の中のチェック\n- [x] B. もう1つ");
    expect(parseChoiceCard(body, q1())).toEqual({ status: "answered", choice: "C" });
  });
});

describe("classifyCardEdit", () => {
  it("チェックだけ変えた → checkbox_only", () => {
    expect(classifyCardEdit(card1(), check(card1(), "C"))).toBe("checkbox_only");
    expect(classifyCardEdit(check(card1(), "A"), check(card1(), "B"))).toBe("checkbox_only");
    expect(classifyCardEdit(check(card1(), "A"), card1())).toBe("checkbox_only");
  });

  it("[x] → [X] だけ → checkbox_only", () => {
    const a = check(card1(), "C");
    expect(classifyCardEdit(a, a.replace("- [x] C. ", "- [X] C. "))).toBe("checkbox_only");
  });

  it("結果欄を含めて同じ → no_change（CRLF と LF の違いも同じ）", () => {
    expect(classifyCardEdit(card1(), card1())).toBe("no_change");
    expect(classifyCardEdit(card1(), card1().replace(/\n/g, "\r\n"))).toBe("no_change");
  });

  it("問題文や選択肢の文を変えた → tampered", () => {
    expect(classifyCardEdit(card1(), card1().replace("どれですか？", "どれ？"))).toBe("tampered");
    expect(classifyCardEdit(card1(), check(card1(), "C").replace("保存済みの結果", "保存した結果"))).toBe("tampered");
  });

  it("結果欄の中を変えた・チェック欄の行を足した → tampered", () => {
    expect(classifyCardEdit(card1(), card1().replace("**状態**: 未回答", "**結果**: 正解です（1回目の採点）"))).toBe(
      "tampered",
    );
    expect(classifyCardEdit(card1(), card1().replace("- [ ] D. ", "- [x] E. 追加\n- [ ] D. "))).toBe("tampered");
  });
});
