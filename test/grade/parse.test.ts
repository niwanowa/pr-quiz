import { describe, expect, it } from "vitest";
import { isFallbackAnswer, parseAnswerComment } from "../../src/grade/parse.js";
import type { ParseResult } from "../../src/shared/types.js";
import { commentFixture } from "../fixtures/index.js";
import { pub } from "./helpers.js";

function ok(r: ParseResult | null) {
  expect(r).not.toBeNull();
  if (r === null || !r.ok) throw new Error(`ok ではない: ${JSON.stringify(r)}`);
  return r.answers;
}
function problems(r: ParseResult | null) {
  expect(r).not.toBeNull();
  if (r === null || r.ok) throw new Error("ok:false ではない");
  return r.problems;
}

describe("parseAnswerComment: 回答コメントかどうか", () => {
  it("`## 回答` で始まる → 解析する（fixture）", () => {
    const a = ok(parseAnswerComment(commentFixture("answer-fallback"), pub()));
    expect(a.get(1)).toEqual({ kind: "choice", choice: "C" });
    expect(a.get(2)).toEqual({ kind: "choice", choice: "A" });
    expect(a.get(3)).toEqual({
      kind: "free",
      text: "キャッシュが無いときだけAPIを呼ぶようにしたので、\n   2回目以降は通信しない。空配列のときも保存される。",
    });
  });

  it("`##回答`（空白なし）・先頭の空行と空白・全角の ＃ も見出しとして扱う", () => {
    for (const head of ["##回答", "\n\n   ## 回答", "＃＃ 回答", "## 回答  "]) {
      expect(isFallbackAnswer(`${head}\n1. C\n2. A\n3. x`)).toBe(true);
      ok(parseAnswerComment(`${head}\n1. C\n2. A\n3. x`, pub()));
    }
  });

  it("見出しが無い・別の見出し・本文の途中の `## 回答` → null", () => {
    expect(parseAnswerComment("1. C\n2. A\n3. x", pub())).toBeNull();
    expect(parseAnswerComment("## 回答例\n1. C", pub())).toBeNull();
    expect(parseAnswerComment("### 回答\n1. C", pub())).toBeNull();
    expect(parseAnswerComment("こんにちは\n## 回答\n1. C\n2. A\n3. x", pub())).toBeNull();
    expect(parseAnswerComment("", pub())).toBeNull();
    expect(parseAnswerComment("問3: 答え", pub())).toBeNull();
  });

  it("CRLF でも読める", () => {
    const a = ok(parseAnswerComment("## 回答\r\n1. C\r\n2. A\r\n3. 通信しない\r\n", pub()));
    expect(a.get(3)).toEqual({ kind: "free", text: "通信しない" });
  });
});

describe("parseAnswerComment: 番号と選択肢の書式ゆれ", () => {
  it.each([
    ["1. B", "B"],
    ["1) b", "B"],
    ["1: B", "B"],
    ["1：B", "B"],
    ["１．Ｂ", "B"],
    ["１）ｂ", "B"],
    ["1. B（理由: 先頭で返しているから）", "B"],
    ["1. Bです", "B"],
    ["1.B", "B"],
    ["1、D", "D"],
  ])("%s → %s", (line, choice) => {
    const a = ok(parseAnswerComment(`## 回答\n${line}\n2. A\n3. 通信しない`, pub()));
    expect(a.get(1)).toEqual({ kind: "choice", choice });
  });

  it("コードフェンスの中に書かれた回答（テンプレートをフェンスごと貼った場合も含む）", () => {
    const a = ok(parseAnswerComment("## 回答\n```text\n1. C\n2. A\n3. 通信しない\n```", pub()));
    expect(a.get(1)).toEqual({ kind: "choice", choice: "C" });
    const b = ok(parseAnswerComment("```text\n## 回答\n1. C\n2. A\n3. 通信しない\n```\n", pub()));
    expect(b.get(2)).toEqual({ kind: "choice", choice: "A" });
    expect(b.get(3)).toEqual({ kind: "free", text: "通信しない" });
  });

  it("記述が複数行（次の番号まで）。字下げした番号の行は記述の続き", () => {
    const body = "## 回答\n3. 理由は2つ。\n   1. 通信しない\n   2. 空でも保存\nおわり\n1. C\n2. A";
    const a = ok(parseAnswerComment(body, pub()));
    expect(a.get(3)).toEqual({ kind: "free", text: "理由は2つ。\n   1. 通信しない\n   2. 空でも保存\nおわり" });
    expect(a.get(1)).toEqual({ kind: "choice", choice: "C" });
  });

  it("見出しと最初の番号の間の文は無視する", () => {
    const a = ok(parseAnswerComment("## 回答\nよろしくお願いします\n1. C\n2. A\n3. x", pub()));
    expect(a.size).toBe(3);
  });
});

describe("parseAnswerComment: 形式エラー", () => {
  it("問が抜けている → missing", () => {
    expect(problems(parseAnswerComment("## 回答\n1. C\n3. 通信しない", pub()))).toEqual([{ n: 2, code: "missing" }]);
  });

  it("選択肢の答えが空 → missing、記述が空 → empty_free", () => {
    expect(problems(parseAnswerComment("## 回答\n1. \n2. A\n3.   ", pub()))).toEqual([
      { n: 1, code: "missing" },
      { n: 3, code: "empty_free" },
    ]);
  });

  it("見出しだけ → 全問 missing", () => {
    expect(problems(parseAnswerComment("## 回答\n", pub())).map((p) => p.code)).toEqual(["missing", "missing", "missing"]);
  });

  it("E や英字2文字やかな → invalid_choice（raw 付き）", () => {
    expect(problems(parseAnswerComment("## 回答\n1. E\n2. A\n3. x", pub()))).toEqual([
      { n: 1, code: "invalid_choice", raw: "E" },
    ]);
    expect(problems(parseAnswerComment("## 回答\n1. BC\n2. えー\n3. x", pub()))).toEqual([
      { n: 1, code: "invalid_choice", raw: "BC" },
      { n: 2, code: "invalid_choice", raw: "えー" },
    ]);
  });

  it("存在しない番号 → unknown_question", () => {
    expect(problems(parseAnswerComment("## 回答\n1. C\n2. A\n3. x\n4. B", pub()))).toEqual([
      { n: 4, code: "unknown_question", raw: "4" },
    ]);
  });

  it("同じ番号が2回 → duplicate（どちらかを選ばない）", () => {
    expect(problems(parseAnswerComment("## 回答\n1. C\n1. A\n2. A\n3. x", pub()))).toEqual([
      { n: 1, code: "duplicate" },
    ]);
  });
});
