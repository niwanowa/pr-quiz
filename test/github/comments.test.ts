import { describe, expect, it } from "vitest";
import {
  allowedHintsFor,
  errorComment,
  forkComment,
  LeakGuard,
  llmErrorResolvedComment,
  passComment,
  rateLimitComment,
  rateLimitResolvedComment,
  skipComment,
  skipDeniedComment,
  supersededCardBody,
  supersededHeaderBody,
} from "../../src/github/comments.js";
import { leadMarker } from "../../src/github/markers.js";
import { LeakError } from "../../src/shared/errors.js";
import type { ErrorCode } from "../../src/shared/types.js";
import { secretQuizFixture } from "../fixtures/index.js";

const SHA = "abc1234def5678abc1234def5678abc1234def56";
const NEW = "def5678abc1234def5678abc1234def5678abc12";
const quiz = secretQuizFixture();
const q1 = quiz.questions[0]!;
const q3 = quiz.questions[2]! as Extract<(typeof quiz.questions)[number], { kind: "free" }>;

describe("comments の本文", () => {
  it("429: マーカー、phase ごとの次にやること、日次枠、解消", () => {
    const g = rateLimitComment({ phase: "generate", sha: SHA, model: "gemini-4-hydrogen", runUrl: "u", attempts: 4, daily: false });
    expect(g.startsWith(`<!-- pr-quiz:ratelimit v=1 phase=generate sha=${SHA} state=open -->\n## Gemini API のレート制限で止まっています`)).toBe(true);
    expect(g).toContain("出題中に Gemini API が 429（リクエストが多すぎる）を返しました。4回、間をあけて再試行しましたが通りませんでした");
    expect(g).toContain("**pending のまま**");
    expect(g).toContain("（またはもう一度push）");
    const gr = rateLimitComment({ phase: "grade", sha: SHA, model: "m", runUrl: "u", attempts: 4, daily: true });
    expect(gr).toContain("1日の無料枠の上限に達しました");
    expect(gr).toContain("どれかのカードのチェックを付け直す（同じ答えでもかまいません）");
    const r = rateLimitResolvedComment("grade", SHA, "m", "u");
    expect(leadMarker(r)?.fields.state).toBe("resolved");
    expect(r).toContain("## Gemini API のレート制限（解消しました）\n\nその後の再実行で処理できました。");
  });

  it("エラー: code ごとの固定文言。例外メッセージを入れる口が無い", () => {
    const codes: ErrorCode[] = ["missing_secret", "invalid_quiz", "llm_error", "store_error", "no_quiz", "leak_guard", "internal"];
    for (const code of codes) {
      const b = errorComment({ phase: "generate", sha: SHA, code, runUrl: "u" });
      expect(leadMarker(b)).toEqual({ kind: "error", fields: { phase: "generate", sha: SHA, code } });
      expect(b).toContain("## pr-quiz を実行できませんでした");
      expect(b).toContain("**pending のまま**");
    }
    expect(errorComment({ phase: "generate", sha: SHA, code: "missing_secret", detail: { kind: "missing_secret", name: "QUIZ_STORE_KEY" }, runUrl: "u" }))
      .toContain("- 理由: `QUIZ_STORE_KEY` が設定されていません");
    expect(errorComment({ phase: "grade", sha: SHA, code: "llm_error", detail: { kind: "http", status: 403 }, runUrl: "u" }))
      .toContain("HTTP 403");
  });

  it("llm_error の解消: state=resolved、見出しと1行の本文、pending と Re-run の文言なし（#6）", () => {
    const r = llmErrorResolvedComment("generate", SHA, "u");
    expect(leadMarker(r)).toEqual({ kind: "error", fields: { phase: "generate", sha: SHA, code: "llm_error", state: "resolved" } });
    expect(r).toContain("## pr-quiz を実行できませんでした（解消しました）\n\nその後の再実行で処理できました。");
    expect(r).not.toContain("pending");
    expect(r).not.toContain("Re-run jobs");
  });

  it("quiz-skip: actor を差し込む。オーナー以外・判定失敗の1行", () => {
    const s = skipComment(SHA, "alice");
    expect(s).toContain(`<!-- pr-quiz:skip v=1 sha=${SHA} by=alice -->`);
    expect(s).toContain("リポジトリのオーナー（alice）が `quiz-skip` ラベルを付けたため、commit `abc1234` の `pr-quiz` を success にしました。");
    expect(skipDeniedComment(SHA, { kind: "not_owner", actor: "bob" })).toContain(
      "`quiz-skip` はリポジトリのオーナーが付けたときだけ有効です（付けた人: bob）。通常どおり出題します。",
    );
    expect(skipDeniedComment(SHA, { kind: "owner_check_failed" })).toContain("オーナー判定ができなかったため、quiz-skip は無効です。");
    expect(leadMarker(skipDeniedComment(SHA, { kind: "owner_check_failed" }))?.kind).toBe("skip-denied");
    // login に Markdown やマーカーを壊す文字が入っていても落とす
    expect(skipComment(SHA, "a b<!--")).toContain("by=ab");
  });

  it("無効化・合格・フォーク", () => {
    expect(supersededHeaderBody(quiz.quizId, SHA, NEW)).toBe(
      `<!-- pr-quiz:quiz-superseded v=1 id=${quiz.quizId} sha=${SHA} by=${NEW} -->\n## PR理解度クイズ（無効）\n\n新しいpush（commit \`def5678\`）があったため、この問題は無効になりました。新しい問題は下のコメントです。\n`,
    );
    const sc = supersededCardBody(quiz.quizId, 1, 3, NEW);
    expect(sc).toContain("### 問1 / 3（無効）");
    expect(sc).not.toMatch(/- \[[ x]\]/);
    expect(passComment(quiz.quizId, SHA, "## 合格", "u")).toBe(`<!-- pr-quiz:pass v=1 quiz=${quiz.quizId} sha=${SHA} -->\n## 合格\n\n<sub>pr-quiz · [run](u)</sub>\n`);
    const f = forkComment(SHA, "u");
    expect(f).toContain(`<!-- pr-quiz:fork v=1 sha=${SHA} -->`);
    expect(f).toContain("**pending のまま**");
  });
});

describe("LeakGuard", () => {
  const guard = new LeakGuard(quiz);

  it("一般のコメント: 選択肢の文・ヒント・ルーブリックが入ったら LeakError", () => {
    expect(() => guard.general("ふつうの文章です。問題ありません。", "x")).not.toThrow();
    expect(() => guard.general(`答え: ${q1.kind === "choice" ? q1.choices[2]!.text : ""}`, "x")).toThrow(LeakError);
    expect(() => guard.general(`メモ ${q3.rubric[0]!.text}`, "x")).toThrow(LeakError);
    expect(() => guard.general(`ヒント ${q1.hints.weak}`, "x")).toThrow(LeakError);
  });

  it("暗号ブロックは検査しない", () => {
    expect(() => guard.general("<!-- pr-quiz:store v=1 data=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA -->", "x")).not.toThrow();
  });

  it("カード: 選択肢の文はよい。結果欄に選択肢の文は不可。許したヒントだけよい", () => {
    const choiceText = q1.kind === "choice" ? q1.choices[2]!.text : "";
    expect(() => guard.card(`- [ ] C. ${choiceText}\n${q1.hints.weak}`, q1.hints.weak, allowedHintsFor(1, 1), "c")).not.toThrow();
    expect(() => guard.card(`x`, q1.hints.stronger, allowedHintsFor(1, 1), "c")).toThrow(LeakError);
    expect(() => guard.card(`x`, q1.hints.stronger, allowedHintsFor(1, 2), "c")).not.toThrow();
    expect(() => guard.card(`x`, `正解は ${choiceText}`, [], "c")).toThrow(LeakError);
    expect(() => guard.card(`x`, q3.rubric[1]!.text, allowedHintsFor(3, 2), "c")).toThrow(LeakError);
  });

  it("LeakError のメッセージに見つかった文を入れない", () => {
    try {
      guard.general(q3.rubric[0]!.text, "header");
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain(q3.rubric[0]!.text.slice(0, 6));
    }
  });

  it("quiz が無いときは何もしない", () => {
    expect(() => new LeakGuard(null).general(q3.rubric[0]!.text, "x")).not.toThrow();
  });

  it("allowedHintsFor", () => {
    expect(allowedHintsFor(2, null)).toEqual([]);
    expect(allowedHintsFor(2, 1)).toEqual([{ n: 2, level: 1 }]);
    expect(allowedHintsFor(2, 2)).toEqual([{ n: 2, level: 1 }, { n: 2, level: 2 }]);
  });
});
