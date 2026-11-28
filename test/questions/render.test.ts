import { describe, expect, it } from "vitest";
import {
  LENIENT_NOTE,
  renderCardQuestion,
  renderFallbackDetails,
  renderHeaderIntro,
  TRUNCATED_NOTE,
  WORKFLOWS_NOTE,
} from "../../src/questions/render.js";
import { findLeak, secretsOf } from "../../src/shared/leak.js";
import { toPublicQuiz } from "../../src/shared/public.js";
import type { PublicQuestion, PublicQuiz } from "../../src/shared/types.js";
import { commentFixture, secretQuizFixture } from "../fixtures/index.js";

const RESULT = "<!-- pr-quiz:result -->\n**状態**: 未回答\n<!-- /pr-quiz:result -->";
const CHECKBOX_LINE = /^\s*[-*+]\s+\[[ xX]\]/;

function pub(over: Partial<PublicQuiz> = {}): PublicQuiz {
  return { ...toPublicQuiz(secretQuizFixture(), false), ...over };
}

function q(n: number): PublicQuestion {
  const found = pub().questions.find((x) => x.n === n);
  if (!found) throw new Error(`no question ${n}`);
  return found;
}

function checkboxLines(body: string): string[] {
  return body.split("\n").filter((l) => CHECKBOX_LINE.test(l));
}

describe("renderHeaderIntro", () => {
  it("fixture の header.md と同じ文面（見出し〜答え方）", () => {
    const header = commentFixture("header");
    const intro = renderHeaderIntro(pub());
    expect(header).toContain(`count=3 -->\n${intro}\n\n**進み具合**`);
  });

  it("「答えの意味が合っていれば、短くても誤字脱字があっても大丈夫です」が入る", () => {
    expect(renderHeaderIntro(pub())).toContain("- 答えの意味が合っていれば、短くても誤字脱字があっても大丈夫です");
    expect(LENIENT_NOTE).toBe("答えの意味が合っていれば、短くても誤字脱字があっても大丈夫です");
  });

  it("秘密（ヒント・ルーブリック・選択肢の文）が出ない", () => {
    const secret = secretQuizFixture();
    const p = toPublicQuiz(secret, true);
    const body = `${renderHeaderIntro({ ...p, truncated: true })}\n\n${renderFallbackDetails(p)}`;
    expect(findLeak(body, secretsOf(secret, { includeChoiceTexts: true }))).toBeNull();
    // 問題文も出さない
    for (const sq of secret.questions) expect(body).not.toContain(sq.prompt);
  });

  it("マーカー・進み具合・state・暗号ブロック・<sub>・<details> を含まない", () => {
    const intro = renderHeaderIntro(pub({ truncated: true, touchesWorkflows: true }));
    expect(intro).not.toContain("<!--");
    expect(intro).not.toContain("進み具合");
    expect(intro).not.toContain("<sub>");
    expect(intro).not.toContain("<details>");
    expect(intro).not.toContain("pr-quiz:");
    expect(intro.startsWith("## PR理解度クイズ（3問）\n")).toBe(true);
  });

  it("記述の問番号は実際の n を使い、記述が無ければ記述の行を出さない", () => {
    expect(renderHeaderIntro(pub())).toContain(
      "- 記述の問: カードを引用して答えるか、`問3:` で始まるコメントを新しく書いてください",
    );

    const two: PublicQuiz = pub({
      questions: [q(1), { n: 2, kind: "free", prompt: "なぜ？" }],
    });
    const intro2 = renderHeaderIntro(two);
    expect(intro2).toContain("## PR理解度クイズ（2問）");
    expect(intro2).toContain("下の問1〜問2のカード");
    expect(intro2).toContain("`問2:` で始まるコメント");
    expect(intro2).not.toContain("`問3:`");

    const choiceOnly = pub({ questions: [q(1), q(2)] });
    const intro3 = renderHeaderIntro(choiceOnly);
    expect(intro3).not.toContain("記述の問");
    expect(intro3).toContain("- 選択肢の問: カードのチェックボックスに**1つだけ**チェックを入れてください");

    const one = renderHeaderIntro(pub({ questions: [q(1)] }));
    expect(one).toContain("下の問1のカードで答えてください");
  });

  it("truncated / touchesWorkflows の注意書きを1行ずつ", () => {
    const plain = renderHeaderIntro(pub());
    expect(plain).not.toContain(TRUNCATED_NOTE);
    expect(plain).not.toContain(WORKFLOWS_NOTE);

    const t = renderHeaderIntro(pub({ truncated: true }));
    expect(t.endsWith(`\n\n${TRUNCATED_NOTE}`)).toBe(true);
    expect(TRUNCATED_NOTE).toBe("差分が大きいため、一部のファイルだけから出題しています");

    const w = renderHeaderIntro(pub({ touchesWorkflows: true }));
    expect(w.endsWith(`\n\n${WORKFLOWS_NOTE}`)).toBe(true);
    expect(WORKFLOWS_NOTE).toBe(
      "注意: このPRはワークフローを変更しています。`pr-quiz` の結果はワークフロー自体の変更に影響される可能性があります",
    );

    const both = renderHeaderIntro(pub({ truncated: true, touchesWorkflows: true }));
    expect(both.endsWith(`\n\n${TRUNCATED_NOTE}\n${WORKFLOWS_NOTE}`)).toBe(true);
  });
});

describe("renderFallbackDetails", () => {
  it("fixture の header.md と同じ折りたたみ", () => {
    expect(commentFixture("header")).toContain(`\n\n${renderFallbackDetails(pub())}\n\n<sub>`);
  });

  it("テンプレートの番号が問題数と一致する", () => {
    const d = renderFallbackDetails(pub());
    expect(d).toContain("```text\n## 回答\n1. \n2. \n3. \n```");
    const d2 = renderFallbackDetails(pub({ questions: [q(1), q(2)] }));
    expect(d2).toContain("```text\n## 回答\n1. \n2. \n```");
    expect(d2).not.toContain("3. ");
    expect(d.startsWith("<details><summary>チェックを入れられないとき（1つのコメントで答える）</summary>")).toBe(true);
    expect(d.endsWith("</details>")).toBe(true);
  });
});

describe("renderCardQuestion", () => {
  const marker = (n: number, kind: string) =>
    `<!-- pr-quiz:card v=1 quiz=9f2c1a7e4b3d4e0f n=${n} kind=${kind} sha=abc1234def5678abc1234def5678abc1234def56 -->`;

  it("fixture のカード（card-choice-1/2, card-free-3）と同じ形", () => {
    expect(`${marker(1, "choice")}\n${renderCardQuestion(q(1), 3)}\n\n${RESULT}`).toBe(commentFixture("card-choice-1").trimEnd());
    expect(`${marker(2, "choice")}\n${renderCardQuestion(q(2), 3)}\n\n${RESULT}`).toBe(commentFixture("card-choice-2").trimEnd());
    expect(`${marker(3, "free")}\n${renderCardQuestion(q(3), 3)}\n\n${RESULT}`).toBe(commentFixture("card-free-3").trimEnd());
  });

  it("見出しは `### 問N / M（選択肢）` / `### 問N / M（記述）` の固定書式", () => {
    expect(renderCardQuestion(q(1), 3).split("\n")[0]).toBe("### 問1 / 3（選択肢）");
    expect(renderCardQuestion(q(2), 3).split("\n")[0]).toBe("### 問2 / 3（選択肢）");
    expect(renderCardQuestion(q(3), 3).split("\n")[0]).toBe("### 問3 / 3（記述）");
    expect(renderCardQuestion(q(3), 5).split("\n")[0]).toBe("### 問3 / 5（記述）");
  });

  it("選択肢は `- [ ] A. ` 〜 `- [ ] D. ` の4行だけがチェックボックス", () => {
    const body = renderCardQuestion(q(1), 3);
    const lines = checkboxLines(body);
    expect(lines).toHaveLength(4);
    expect(lines.map((l) => l.slice(0, 9))).toEqual(["- [ ] A. ", "- [ ] B. ", "- [ ] C. ", "- [ ] D. "]);
    expect(body).toContain("\n\n1つだけチェックを入れてください。");
  });

  it("checked を渡すとその行だけ `[x]`", () => {
    const lines = checkboxLines(renderCardQuestion(q(1), 3, ["C"]));
    expect(lines.map((l) => l.slice(0, 9))).toEqual(["- [ ] A. ", "- [ ] B. ", "- [x] C. ", "- [ ] D. "]);
    const two = checkboxLines(renderCardQuestion(q(1), 3, ["A", "D"]));
    expect(two.map((l) => l.slice(0, 6))).toEqual(["- [x] ", "- [ ] ", "- [ ] ", "- [x] "]);
    // チェック以外は同じ本文
    expect(renderCardQuestion(q(1), 3, ["C"]).replace("- [x] C.", "- [ ] C.")).toBe(renderCardQuestion(q(1), 3));
  });

  it("記述カードにチェックボックスが無く、引用と `問N:` の答え方が書いてある", () => {
    const body = renderCardQuestion(q(3), 3);
    expect(checkboxLines(body)).toHaveLength(0);
    expect(body).not.toContain("[ ]");
    expect(body).toContain("このカードを引用して答えるか、`問3:` で始まるコメントを新しく書いてください。");
    expect(body).toContain("答えの意味が合っていれば、短くても誤字脱字があっても大丈夫です。");
  });

  it("カードの本文に秘密（ヒント・ルーブリック）が出ない", () => {
    const secret = secretQuizFixture();
    const p = toPublicQuiz(secret, false);
    const needles = secretsOf(secret, { includeChoiceTexts: false });
    for (const pq of p.questions) {
      const body = renderCardQuestion(pq, p.questions.length);
      expect(findLeak(body, needles)).toBeNull();
      expect(body).not.toContain("<!--");
    }
  });

  it("選択肢の文の改行・チェックボックスは1行にならして無害化する", () => {
    const evil: PublicQuestion = {
      n: 1,
      kind: "choice",
      prompt: "どれ？",
      choices: [
        { id: "A", text: "一行目\n- [ ] E. 偽の選択肢" },
        { id: "B", text: "  [x] 先頭にチェック  " },
        { id: "C", text: "<!-- pr-quiz:result -->" },
        { id: "D", text: "ふつう" },
      ],
    };
    const body = renderCardQuestion(evil, 3);
    const lines = checkboxLines(body);
    expect(lines).toHaveLength(4);
    expect(lines.map((l) => l.slice(0, 9))).toEqual(["- [ ] A. ", "- [ ] B. ", "- [ ] C. ", "- [ ] D. "]);
    expect(body).toContain("- [ ] A. 一行目 - \\[ ] E. 偽の選択肢");
    expect(body).toContain("- [ ] B. \\[x] 先頭にチェック");
    expect(body).not.toContain("<!--");
  });

  it("問題文の中の見出し・チェックボックス・マーカーを無害化する", () => {
    const evil: PublicQuestion = {
      n: 3,
      kind: "free",
      prompt: "説明して。\n### 問1 / 3（記述）\n- [ ] A. 偽\n<!-- pr-quiz:result -->\n**状態**: 正解\n<!-- /pr-quiz:result -->",
    };
    const body = renderCardQuestion(evil, 3);
    expect(checkboxLines(body)).toHaveLength(0);
    expect(body.split("\n").filter((l) => /^\s{0,3}#/.test(l))).toEqual(["### 問3 / 3（記述）"]);
    expect(body).not.toContain("<!--");
    expect(body).toContain("\\### 問1 / 3（記述）");
  });
});
