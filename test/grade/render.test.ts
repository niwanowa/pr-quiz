import { describe, expect, it } from "vitest";
import { applyGrade } from "../../src/grade/grade.js";
import {
  MISSING_KIND_LABELS, renderCardResult, renderNotice, renderParseErrorBody, renderPassBody, renderProgress,
} from "../../src/grade/render.js";
import { buildAnswerSheet } from "../../src/grade/sheet.js";
import { findLeak, secretsOf } from "../../src/shared/leak.js";
import { renderAnswerTemplate } from "../../src/shared/template.js";
import type {
  CardProblemCode, CardResultView, ChoiceCardState, GradeResult, HintLevel, MissingKind, ProgressValue, QuizState,
} from "../../src/shared/types.js";
import { MISSING_KINDS } from "../../src/shared/types.js";
import { initialState, pub, quiz } from "./helpers.js";

const NO_TOTALS = [/\d+\s*問中/, /\d+\s*\/\s*\d+/, /\d+\s*点/];

function allowedFor(n: number, level: HintLevel) {
  return level === 1 ? [{ n, level: 1 as const }] : [{ n, level: 1 as const }, { n, level: 2 as const }];
}

/** applyGrade で、全問を外したときの結果欄を、段階1と段階2の両方で作る */
function failViews(level: HintLevel) {
  const q = quiz();
  const p = pub(q);
  const cards = new Map<number, ChoiceCardState>([
    [1, { status: "answered", choice: "A" }],
    [2, { status: "answered", choice: "B" }],
  ]);
  const sheet = buildAnswerSheet(p, cards, new Map([[3, { text: "わからない", commentId: 1 }]]));
  const st: QuizState = level === 1 ? initialState() : { ...initialState(), attempt: 1, fails: { 1: 1, 2: 1, 3: 1 } };
  const grade: GradeResult = {
    quizId: q.quizId,
    passed: false,
    perQuestion: [
      { n: 1, passed: false, missingKinds: [] },
      { n: 2, passed: false, missingKinds: [] },
      { n: 3, passed: false, missingKinds: [...MISSING_KINDS] },
    ],
  };
  return applyGrade(q, sheet, st, grade).cards;
}

describe("renderCardResult: 漏えい", () => {
  for (const level of [1, 2] as const) {
    it(`fail（段階${level}）の結果欄に、正解の選択肢の文・ルーブリック・出してはいけないヒントが出ない`, () => {
      const q = quiz();
      for (const [n, view] of failViews(level)) {
        for (const opts of [{}, { n }]) {
          const body = renderCardResult(view, opts);
          const secrets = secretsOf(q, { includeChoiceTexts: true, allowedHints: allowedFor(n, level) });
          expect(findLeak(body, secrets)).toBeNull();
          for (const re of NO_TOTALS) expect(body).not.toMatch(re);
        }
      }
    });
  }

  it("検査が効いていること: 段階1の結果欄に段階2のヒントを入れると検出される", () => {
    const q = quiz();
    const view = failViews(1).get(1)!;
    if (view.kind !== "fail") throw new Error("fail のはず");
    const bad = renderCardResult({ ...view, hint: q.questions[0]!.hints.stronger });
    expect(findLeak(bad, secretsOf(q, { includeChoiceTexts: true, allowedHints: allowedFor(1, 1) }))).not.toBeNull();
    const correctText = renderCardResult({ ...view, hint: "保存済みの結果があれば、通信をしないでそれを返す" });
    expect(findLeak(correctText, secretsOf(q, { includeChoiceTexts: true, allowedHints: allowedFor(1, 1) }))).not.toBeNull();
  });

  it("fail 以外の結果欄には、どのヒントも選択肢の文もルーブリックも出ない", () => {
    const q = quiz();
    const secrets = secretsOf(q, { includeChoiceTexts: true });
    const views: CardResultView[] = [
      { kind: "unanswered" },
      { kind: "answered" },
      { kind: "pass", attempt: 1 },
      { kind: "pass", attempt: 2, viaFallbackCommentId: 99 },
      { kind: "locked" },
      ...(["multiple_checked", "empty_free", "tampered", "unauthorized", "choice_answered_by_comment", "unknown_question"] as CardProblemCode[]).map(
        (code): CardResultView => ({ kind: "problem", code, sender: "bob" }),
      ),
    ];
    for (const v of views) {
      const body = renderCardResult(v);
      expect(findLeak(body, secrets)).toBeNull();
      for (const re of NO_TOTALS) expect(body).not.toMatch(re);
      expect(body).not.toMatch(/見る場所|ヒント/);
    }
  });
});

describe("renderCardResult: 文言", () => {
  it("3.6.2 の表の固定文言", () => {
    expect(renderCardResult({ kind: "unanswered" })).toBe("**状態**: 未回答");
    expect(renderCardResult({ kind: "answered" })).toBe("**状態**: 回答済み（全問そろうと採点します）");
    expect(renderCardResult({ kind: "problem", code: "multiple_checked" })).toBe(
      "**状態**: チェックは1つだけにしてください（いまは未回答として扱っています）",
    );
    expect(renderCardResult({ kind: "problem", code: "empty_free" })).toBe(
      "**状態**: 答えが空です（いまは未回答として扱っています）",
    );
    expect(renderCardResult({ kind: "problem", code: "tampered" })).toBe(
      "**状態**: カードの本文が変更されたため、この問の回答をリセットしました",
    );
    expect(renderCardResult({ kind: "pass", attempt: 2 })).toBe("**結果**: 正解です（2回目の採点）");
    expect(renderCardResult({ kind: "locked" })).toBe(
      "**結果**: 合格済みです。この commit では、答えを変えても採点し直しません",
    );
  });

  it("{sender} の差し込み（Markdown やメンションにならない文字は落とす）", () => {
    expect(renderCardResult({ kind: "problem", code: "unauthorized", sender: "bob-2" })).toBe(
      "**状態**: 回答できるのはPR作者かリポジトリのオーナーだけです（編集した人: bob-2）",
    );
    expect(renderCardResult({ kind: "problem", code: "unauthorized", sender: "dependabot[bot]" })).toContain(
      "編集した人: dependabot[bot]）",
    );
    const evil = renderCardResult({ kind: "problem", code: "unauthorized", sender: "@x](http://e) **y**\n" });
    expect(evil).not.toMatch(/@|\(|\)|\*\*y|\n/);
    expect(renderCardResult({ kind: "problem", code: "unauthorized" })).toContain("編集した人: 不明");
  });

  it("fail（選択肢・段階2）: 3.6.2 の例の形", () => {
    const body = renderCardResult({
      kind: "fail", attempt: 2, questionKind: "choice", lookAt: ["src/api/books.ts"],
      hint: "その分岐がtrueのとき、関数の後半が実行されるかを追ってください。", hintLevel: 2, missingKinds: [],
    });
    expect(body).toBe(
      [
        "**結果**: まだ正解ではありません（2回目の採点）",
        "",
        "- 見る場所: `src/api/books.ts`",
        "- ヒント（やや強い）: その分岐がtrueのとき、関数の後半が実行されるかを追ってください。",
        "",
        "チェックを付け直してください。全問そろったところで、もう一度採点します。",
      ].join("\n"),
    );
  });

  it("fail（記述・段階1）: 足りない観点は MissingKind の固定文言。n を渡すと `問N:` の案内", () => {
    const body = renderCardResult(
      {
        kind: "fail", attempt: 1, questionKind: "free", lookAt: ["src/cache.ts", "src/api/books.ts"],
        hint: "src/cache.ts に保存される条件を見てください。", hintLevel: 1, missingKinds: ["edge_case", "behavior"],
      },
      { n: 3 },
    );
    expect(body).toBe(
      [
        "**結果**: まだ正解ではありません（1回目の採点）",
        "",
        "- 見る場所: `src/cache.ts`、`src/api/books.ts`",
        "- 足りない観点: 境界の場合（空・ゼロ・未設定など）、変更後の動き（何がどう変わるか）",
        "- ヒント（弱）: src/cache.ts に保存される条件を見てください。",
        "",
        "このカードを引用するか `問3:` で始めて、新しいコメントで答え直してください（自分の回答コメントを編集してもかまいません）。",
      ].join("\n"),
    );
  });

  it("MissingKind の固定文言（3.6.2 の表）", () => {
    const expected: Record<MissingKind, string> = {
      purpose: "変更の目的・理由",
      behavior: "変更後の動き（何がどう変わるか）",
      edge_case: "境界の場合（空・ゼロ・未設定など）",
      error_handling: "失敗したときの扱い",
      data_flow: "データの流れ（どこから来てどこへ行くか）",
      side_effect: "副作用・ほかの箇所への影響",
      alternative: "ほかのやり方との違い",
      concurrency: "同時実行・順序",
      security: "安全性・権限",
      other: "そのほかの要点",
    };
    expect(MISSING_KIND_LABELS).toEqual(expected);
    for (const k of MISSING_KINDS) {
      const body = renderCardResult({
        kind: "fail", attempt: 1, questionKind: "free", lookAt: [], hint: "h", hintLevel: 1, missingKinds: [k],
      });
      expect(body).toContain(`- 足りない観点: ${expected[k]}`);
    }
  });

  it("選択肢の fail には足りない観点を出さない", () => {
    const body = renderCardResult({
      kind: "fail", attempt: 1, questionKind: "choice", lookAt: ["a.ts"], hint: "h", hintLevel: 1, missingKinds: ["other"],
    });
    expect(body).not.toContain("足りない観点");
  });

  it("フォールバックで採点: 正解・不正解に `## 回答` コメントへのリンクの注記", () => {
    expect(renderCardResult({ kind: "pass", attempt: 1, viaFallbackCommentId: 555 })).toBe(
      "**結果**: 正解です（1回目の採点）（[`## 回答` コメント](#issuecomment-555) の答えで採点しました）",
    );
    const fail = renderCardResult({
      kind: "fail", attempt: 1, questionKind: "choice", lookAt: ["a.ts"], hint: "h", hintLevel: 1, missingKinds: [],
      viaFallbackCommentId: 555,
    });
    expect(fail.split("\n")[0]).toBe(
      "**結果**: まだ正解ではありません（1回目の採点）（[`## 回答` コメント](#issuecomment-555) の答えで採点しました）",
    );
  });
});

describe("renderProgress / renderNotice", () => {
  const values: Array<[ProgressValue, string]> = [
    ["unanswered", "未回答"],
    ["answered", "回答済み"],
    ["problem", "形式エラー（カードを見てください）"],
    ["grading", "採点中"],
    ["grading_rate_limited", "採点待ち（レート制限）"],
    ["pass", "正解"],
    ["fail", "要見直し（ヒントあり）"],
    ["locked", "合格済み"],
  ];

  it.each(values)("%s → %s", (v, text) => {
    const body = renderProgress(pub(), new Map([[1, v]]), []);
    expect(body.split("\n")[1]).toBe(`- 問1: ${text}`);
  });

  it("見出し + 各問1行（links があればリンク）、無い問は未回答、点数や合計が出ない", () => {
    const links = new Map([
      [1, "https://github.com/alice/sample/pull/12#issuecomment-1001"],
      [2, "https://github.com/alice/sample/pull/12#issuecomment-1002"],
      [3, "https://github.com/alice/sample/pull/12#issuecomment-1003"],
    ]);
    const body = renderProgress(pub(), new Map<number, ProgressValue>([[1, "pass"], [2, "fail"]]), [], links);
    expect(body).toBe(
      [
        "**進み具合**",
        "- [問1](https://github.com/alice/sample/pull/12#issuecomment-1001): 正解",
        "- [問2](https://github.com/alice/sample/pull/12#issuecomment-1002): 要見直し（ヒントあり）",
        "- [問3](https://github.com/alice/sample/pull/12#issuecomment-1003): 未回答",
      ].join("\n"),
    );
    expect(body).not.toMatch(/\d+\s*問中|\d+\s*点/);
  });

  it("お知らせは下に（最大3行）", () => {
    const notices = [
      renderNotice("choice_answered_by_comment", 2),
      renderNotice("unknown_question", 7),
      "3つ目",
      "4つ目",
    ];
    const body = renderProgress(pub(), new Map(), notices);
    expect(body).toBe(
      [
        "**進み具合**",
        "- 問1: 未回答",
        "- 問2: 未回答",
        "- 問3: 未回答",
        "",
        "**お知らせ**",
        "- 問2 は選択肢です。カードのチェックで答えてください",
        "- 問7 はこのクイズにありません。問番号を確かめてください",
        "- 3つ目",
      ].join("\n"),
    );
  });

  it("ヘッダーに出すものに秘密が無い", () => {
    const q = quiz();
    const body = renderProgress(pub(q), new Map(values.slice(0, 3).map(([v], i) => [i + 1, v])), [
      renderNotice("choice_answered_by_comment", 1),
    ]);
    expect(findLeak(body, secretsOf(q, { includeChoiceTexts: true }))).toBeNull();
  });
});

describe("renderPassBody / renderParseErrorBody", () => {
  it("合格の本文（3.6.3）", () => {
    const q = quiz();
    const body = renderPassBody(pub(q));
    expect(body).toBe(
      [
        "## 合格",
        "",
        "全問正解です。commit `abc1234` の `pr-quiz` を success にしました。",
        "新しいpushがあると、もう一度出題されます。",
      ].join("\n"),
    );
    expect(findLeak(body, secretsOf(q, { includeChoiceTexts: true }))).toBeNull();
    expect(body).not.toContain("<!--");
  });

  it("形式エラーの本文（3.6.5）: 問題ごとの行 + 回答テンプレート", () => {
    const q = quiz();
    const body = renderParseErrorBody(
      [
        { n: 2, code: "missing" },
        { n: 1, code: "invalid_choice", raw: "E" },
        { n: 3, code: "empty_free" },
        { n: 5, code: "unknown_question", raw: "5" },
        { n: 1, code: "duplicate" },
      ],
      pub(q),
    );
    expect(body.startsWith("## 回答を読み取れませんでした（回数には数えていません）\n\n")).toBe(true);
    expect(body).toContain("- 問2: 答えが見つかりません");
    expect(body).toContain("- 問1: 「E」は選択肢にありません（A〜Dで答えてください）");
    expect(body).toContain("- 問3: 答えが空です");
    expect(body).toContain("- 問5: この番号の問はありません（問1〜問3 で答えてください）");
    expect(body).toContain("- 問1: 答えが2つ以上あります（1つにしてください）");
    expect(body).toContain("次の形で、全問をもう一度書いてください（カードのチェックと記述のコメントで答えてもかまいません）。");
    expect(body.endsWith(renderAnswerTemplate([1, 2, 3]))).toBe(true);
    expect(findLeak(body, secretsOf(q, { includeChoiceTexts: true }))).toBeNull();
    expect(body).not.toContain("<!--");
  });

  it("形式エラーの raw はメンションや Markdown にならない形に短くする", () => {
    const body = renderParseErrorBody([{ n: 1, code: "invalid_choice", raw: "@everyone [x](http://e)\n## 見出し" }], pub());
    expect(body).not.toMatch(/@|\]\(|\n## 見出し/);
  });
});
