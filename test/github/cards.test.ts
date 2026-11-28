import { describe, expect, it } from "vitest";
import {
  blankResultSection,
  buildCardBody,
  buildHeaderBody,
  replaceResultSection,
  resultSectionOf,
} from "../../src/github/cards.js";
import { initialState, lastMarker, leadMarker, readState } from "../../src/github/markers.js";
import { findLeak, secretsOf } from "../../src/shared/leak.js";
import { toPublicQuiz } from "../../src/shared/public.js";
import { commentFixture, secretQuizFixture } from "../fixtures/index.js";
import { stubAb } from "../flows/ab-stubs.js";

const quiz = secretQuizFixture();
const pub = toPublicQuiz(quiz, false);
const ab = stubAb();

function card(n: number, inner = "**状態**: 未回答") {
  const q = pub.questions.find((x) => x.n === n)!;
  return buildCardBody({
    quizId: quiz.quizId,
    sha: quiz.headSha,
    q,
    total: 3,
    resultInner: inner,
    renderCardQuestion: ab.renderCardQuestion,
  });
}

describe("cards", () => {
  it("カードの組み立てが fixture と同じ形（マーカー + 問題 + 結果欄）", () => {
    expect(card(1).trimEnd()).toBe(commentFixture("card-choice-1").trimEnd());
    expect(card(2).trimEnd()).toBe(commentFixture("card-choice-2").trimEnd());
    expect(card(3).trimEnd()).toBe(commentFixture("card-free-3").trimEnd());
  });

  it("カードに暗号ブロックや秘密が入らない", () => {
    for (const n of [1, 2, 3]) {
      const body = card(n);
      expect(body).not.toContain("pr-quiz:store");
      expect(body).not.toContain("pr-quiz:state");
      expect(findLeak(body, secretsOf(quiz, { includeChoiceTexts: false }))).toBeNull();
    }
  });

  it("replaceResultSection は結果欄の外（チェック欄）を1文字も変えない", () => {
    const checked = card(1).replace("- [ ] C. ", "- [x] C. ").replace(/\n/g, "\r\n");
    const next = replaceResultSection(checked, "**結果**: 正解です（1回目の採点）")!;
    const cut = (s: string) => s.slice(0, s.lastIndexOf("<!-- pr-quiz:result -->"));
    expect(cut(next)).toBe(cut(checked));
    expect(next.slice(next.lastIndexOf("<!-- /pr-quiz:result -->"))).toBe(checked.slice(checked.lastIndexOf("<!-- /pr-quiz:result -->")));
    expect(resultSectionOf(next)).toBe("**結果**: 正解です（1回目の採点）");
  });

  it("問題文に結果欄の印が混ざっていても、最後の結果欄だけを置き換える", () => {
    const tricky = card(1).replace("fetchBooks()", "<!-- pr-quiz:result --> fetchBooks()");
    const next = replaceResultSection(tricky, "X")!;
    expect(next).toContain("<!-- pr-quiz:result --> fetchBooks()");
    expect(resultSectionOf(next)).toBe("X");
  });

  it("結果欄の印が無いカードは null（呼び出し側で正規の本文に戻す）", () => {
    const broken = card(1).replace("<!-- /pr-quiz:result -->", "");
    expect(replaceResultSection(broken, "x")).toBeNull();
    expect(resultSectionOf(broken)).toBeNull();
    expect(replaceResultSection("no markers", "x")).toBeNull();
  });

  it("blankResultSection は結果欄の違いを消す", () => {
    expect(blankResultSection(card(1, "A"))).toBe(blankResultSection(card(1, "B")));
  });

  it("ヘッダー: 並びと state / store が末尾。書き換えで暗号ブロックがそのまま残る", () => {
    const progress = ab.renderProgress(pub, new Map([[1, "unanswered"], [2, "answered"], [3, "unanswered"]]), [], new Map([[1, "https://x/1"]]));
    const body = buildHeaderBody({
      pub,
      intro: ab.renderHeaderIntro(pub),
      progress,
      fallbackDetails: ab.renderFallbackDetails(pub),
      model: quiz.model,
      runUrl: "https://github.com/alice/sample/actions/runs/1",
      state: initialState(),
      storeData: "FAKE_SAMPLE_NOT_A_REAL_CIPHERTEXT",
    });
    const lines = body.trimEnd().split("\n");
    expect(lines[0]).toBe(`<!-- pr-quiz:quiz v=1 id=${quiz.quizId} sha=${quiz.headSha} count=3 -->`);
    expect(lines.at(-1)).toBe("<!-- pr-quiz:store v=1 data=FAKE_SAMPLE_NOT_A_REAL_CIPHERTEXT -->");
    expect(lines.at(-2)).toBe("<!-- pr-quiz:state v=1 attempt=0 last=- fails=- free=- passed=0 -->");
    expect(lines.at(-3)).toBe("<sub>pr-quiz · gemini-4-hydrogen · commit abc1234 · [run](https://github.com/alice/sample/actions/runs/1)</sub>");
    expect(body.indexOf("**進み具合**")).toBeLessThan(body.indexOf("<details>"));

    const rewritten = buildHeaderBody({
      pub,
      intro: ab.renderHeaderIntro(pub),
      progress,
      fallbackDetails: ab.renderFallbackDetails(pub),
      model: quiz.model,
      runUrl: "https://github.com/alice/sample/actions/runs/2",
      state: { ...initialState(), attempt: 1 },
      storeData: lastMarker(body, "store")!.fields.data!,
    });
    expect(lastMarker(rewritten, "store")).toEqual(lastMarker(body, "store"));
    expect(readState(rewritten).attempt).toBe(1);
    expect(leadMarker(rewritten)?.fields.wf).toBeUndefined();
    expect(leadMarker(buildHeaderBody({ ...{ pub: { ...pub, touchesWorkflows: true } }, intro: "", progress: "", fallbackDetails: "", model: "m", runUrl: "u", state: initialState(), storeData: "x" }))?.fields.wf).toBe("1");
  });
});
