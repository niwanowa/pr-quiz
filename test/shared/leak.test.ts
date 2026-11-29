import { describe, expect, it } from "vitest";
import { findLeak, normalizeForLeak, secretFragments, secretsOf } from "../../src/shared/leak.js";
import { toPublicQuiz } from "../../src/shared/public.js";
import { commentFixture, secretQuizFixture } from "../fixtures/index.js";

describe("normalizeForLeak", () => {
  it("NFKC・小文字・空白と句読点と記号を除く", () => {
    expect(normalizeForLeak("ＡＢＣ　ｄｅｆ、。！")).toBe("abcdef");
    expect(normalizeForLeak("**太字** `code`\n- 箇条")).toBe("太字code箇条");
  });
});

describe("findLeak", () => {
  it("10文字以上の共通部分があれば、その needle を返す", () => {
    const needle = "保存済みの結果があれば通信しない";
    expect(findLeak("答え: 保存済みの結果があれば、もう一度", [needle])).toBe(needle);
  });

  it("9文字までの共通部分は漏えいにしない", () => {
    expect(findLeak("保存済みの結果が", ["保存済みの結果があれば通信しない"])).toBeNull();
  });

  it("全角・半角、大文字小文字、空白、句読点、Markdown の記号の違いを吸収する", () => {
    const needle = "Cache を使って API を呼ばない";
    expect(findLeak("**ｃａｃｈｅを使って**、ａｐｉを呼ばない", [needle])).toBe(needle);
  });

  it("minLen を変えられる", () => {
    expect(findLeak("abcdef", ["xxcdefyy"], 4)).toBe("xxcdefyy");
    expect(findLeak("abcdef", ["xxcdefyy"], 5)).toBeNull();
  });

  it("needle が minLen より短いと判定しない（SPEC: minLen 文字以上の共通部分）", () => {
    expect(findLeak("これはキャッシュです", ["キャッシュ"])).toBeNull();
  });

  it("空の haystack・空の needle 一覧", () => {
    expect(findLeak("", ["保存済みの結果があれば通信しない"])).toBeNull();
    expect(findLeak("保存済みの結果があれば通信しない", [])).toBeNull();
  });
});

describe("secretFragments", () => {
  it("ファイルパスと識別子と文末の定型句で区切る", () => {
    const parts = secretFragments(
      "src/api/books.ts で、関数の冒頭に増えた分岐が何を条件にしているかを確認してください。",
    );
    expect(parts.join("|")).not.toContain("src/api/books.ts");
    expect(parts.join("|")).not.toContain("ください");
    expect(parts.some((p) => p.includes("関数の冒頭に増えた分岐"))).toBe(true);
  });

  it("camelCase・snake_case・fn()・バッククォートを外す", () => {
    const parts = secretFragments("readCache と write_cache と fetchBooks() と `x + y` を比べる");
    const joined = parts.join("|");
    expect(joined).not.toMatch(/readCache|write_cache|fetchBooks|x \+ y/);
    expect(joined).toContain("を比べる");
  });

  it("ふつうの英単語は残す", () => {
    expect(secretFragments("API が undefined のとき").join("|")).toContain("API が undefined のとき");
  });
});

describe("secretsOf", () => {
  it("ヒントとルーブリックを含み、includeChoiceTexts で選択肢の文を足す", () => {
    const q = secretQuizFixture();
    const without = secretsOf(q, { includeChoiceTexts: false }).join("\n");
    const withChoices = secretsOf(q, { includeChoiceTexts: true }).join("\n");
    expect(without).toContain("関数の冒頭に増えた分岐が何を条件にしている");
    expect(without).toContain("2回目はネットワーク通信をせず");
    expect(without).not.toContain("保存済みの結果があれば");
    expect(withChoices).toContain("保存済みの結果があれば");
  });

  it("allowedHints の (n, level) のヒントだけを除く", () => {
    const q = secretQuizFixture();
    const s = secretsOf(q, { includeChoiceTexts: true, allowedHints: [{ n: 1, level: 1 }] }).join("\n");
    expect(s).not.toContain("関数の冒頭に増えた分岐が何を条件にしている");
    expect(s).toContain("関数の後半の処理まで進むかど"); // 問1 の stronger は残る
    expect(s).toContain("通信のあとに置かれた代入と保存"); // 問2 の weak は残る
  });

  it("フィクスチャのカード本文（選択肢あり）は includeChoiceTexts:false で漏えい無し", () => {
    const q = secretQuizFixture();
    for (const name of ["card-choice-1", "card-choice-2", "card-free-3"] as const) {
      expect(findLeak(commentFixture(name), secretsOf(q, { includeChoiceTexts: false }))).toBeNull();
    }
  });

  it("フィクスチャのヘッダー本文は includeChoiceTexts:true で漏えい無し", () => {
    const q = secretQuizFixture();
    expect(findLeak(commentFixture("header"), secretsOf(q, { includeChoiceTexts: true }))).toBeNull();
  });

  it("ヒントを出した結果欄に、別の問の定型の言い回しが重なっても誤検出しない", () => {
    const q = secretQuizFixture();
    const q2 = q.questions[1]!;
    const body = [
      "**結果**: まだ正解ではありません（2回目の採点）",
      "",
      `- 見る場所: \`${q2.lookAt.join("`, `")}\``,
      `- ヒント（やや強い）: ${q2.hints.stronger}`,
      "",
      "チェックを付け直してください。全問そろったところで、もう一度採点します。",
    ].join("\n");
    const secrets = secretsOf(q, {
      includeChoiceTexts: true,
      allowedHints: [
        { n: 2, level: 1 },
        { n: 2, level: 2 },
      ],
    });
    expect(findLeak(body, secrets)).toBeNull();
  });

  it("結果欄に正解の選択肢の文が入れば検出する", () => {
    const q = secretQuizFixture();
    const body = "**結果**: 正解は「保存済みの結果があれば、通信をしないでそれを返す」でした";
    expect(findLeak(body, secretsOf(q, { includeChoiceTexts: true }))).not.toBeNull();
  });

  it("ルーブリックの文が入れば検出する", () => {
    const q = secretQuizFixture();
    const pub = JSON.stringify(toPublicQuiz(q, false));
    expect(findLeak(pub + "1回目の結果が空の一覧でも保存される", secretsOf(q, { includeChoiceTexts: false }))).not.toBeNull();
  });
});
