import { describe, expect, it } from "vitest";
import { prepareDiff } from "../../src/questions/diff.js";
import { checkModelOutput, validateQuiz } from "../../src/questions/validate.js";
import { DEFAULT_CONFIG, type QuizConfig } from "../../src/shared/config.js";
import { findLeak, secretsOf } from "../../src/shared/leak.js";
import type { ChoiceId, ChoiceQuestion, FreeQuestion, SecretQuiz } from "../../src/shared/types.js";
import { diffFixture, modelOutputFixture, secretQuizFixture } from "../fixtures/index.js";

const config: QuizConfig = { ...DEFAULT_CONFIG, skipPaths: [...DEFAULT_CONFIG.skipPaths] };
const diff = prepareDiff(diffFixture("small"), config);

function choiceQ(quiz: SecretQuiz, n: number): ChoiceQuestion {
  const q = quiz.questions[n - 1];
  if (!q || q.kind !== "choice") throw new Error(`問${n} は選択肢ではない`);
  return q;
}

function freeQ(quiz: SecretQuiz, n: number): FreeQuestion {
  const q = quiz.questions[n - 1];
  if (!q || q.kind !== "free") throw new Error(`問${n} は記述ではない`);
  return q;
}

/** fixture を変えて検証し、issues を返す */
function issuesAfter(mutate: (q: SecretQuiz) => void, cfg: QuizConfig = config): string[] {
  const quiz = secretQuizFixture();
  mutate(quiz);
  const issues = validateQuiz(quiz, diff, cfg);
  // issues に秘密の文そのものを入れない（ログと作り直しのプロンプトに使う）
  expect(findLeak(issues.join("\n"), secretsOf(quiz, { includeChoiceTexts: true }))).toBeNull();
  return issues;
}

function expectIssue(issues: string[], pattern: RegExp): void {
  expect(issues.some((s) => pattern.test(s)), `issues: ${JSON.stringify(issues)}`).toBe(true);
}

describe("validateQuiz", () => {
  it("fixture の SecretQuiz は問題なし（リーダーの追加チェックも通る）", () => {
    expect(validateQuiz(secretQuizFixture(), diff, config)).toEqual([]);
  });

  it("問題数違い", () => {
    expectIssue(issuesAfter(() => {}, { ...config, questionCount: 4 }), /問題数が違います/);
    expectIssue(issuesAfter((q) => q.questions.splice(1, 1)), /問題数が違います/);
  });

  it("記述が2問", () => {
    const issues = issuesAfter((q) => {
      const c = choiceQ(q, 2);
      const free: FreeQuestion = {
        n: 2,
        kind: "free",
        prompt: c.prompt,
        lookAt: c.lookAt,
        hints: c.hints,
        rubric: [
          { id: "p1", text: "空配列でも保存の関数まで処理が進む", required: true },
          { id: "p2", text: "取得するたびに上書きで記録される", required: false },
        ],
      };
      q.questions[1] = free;
    });
    expectIssue(issues, /記述の問の数が違います（期待 1、実際 2）/);
  });

  it("記述が最後でない", () => {
    expectIssue(
      issuesAfter((q) => {
        const [a, b, c] = q.questions;
        q.questions = [c!, a!, b!].map((x, i) => ({ ...x, n: i + 1 }));
      }),
      /記述の問は最後に置いてください/,
    );
  });

  it("正解が0個（正解の記号が選択肢に無い）", () => {
    expectIssue(
      issuesAfter((q) => {
        choiceQ(q, 1).correct = "E" as ChoiceId;
      }),
      /問1: 正解の記号が選択肢にありません/,
    );
    expectIssue(
      issuesAfter((q) => {
        (choiceQ(q, 1) as { correct?: ChoiceId }).correct = undefined;
      }),
      /問1: 正解の記号が選択肢にありません/,
    );
  });

  it("選択肢が3つ / 5つ", () => {
    expectIssue(issuesAfter((q) => choiceQ(q, 1).choices.pop()), /問1: 選択肢は4つにしてください（3つ）/);
    expectIssue(
      issuesAfter((q) => choiceQ(q, 1).choices.push({ id: "E" as ChoiceId, text: "設定を読み直して再接続する" })),
      /問1: 選択肢は4つにしてください（5つ）/,
    );
  });

  it("選択肢の重複（正規化して同じも重複）", () => {
    expectIssue(
      issuesAfter((q) => {
        const cs = choiceQ(q, 2).choices;
        cs[3]!.text = `${cs[2]!.text}。`;
      }),
      /問2: 選択肢の文が重複しています/,
    );
  });

  it("「すべて正しい」「どれでもない」のたぐい", () => {
    expectIssue(issuesAfter((q) => (choiceQ(q, 1).choices[3]!.text = "上のすべてが正しい")), /すべて正しい/);
    expectIssue(issuesAfter((q) => (choiceQ(q, 1).choices[3]!.text = "どれでもない")), /どれでもない/);
    expectIssue(issuesAfter((q) => (choiceQ(q, 1).choices[3]!.text = "上記のいずれでもない")), /どれでもない/);
  });

  it("ヒントに「B」（全角も）", () => {
    expectIssue(
      issuesAfter((q) => (choiceQ(q, 1).hints.weak = "B の動きと、関数の後ろの流れを確認してください。")),
      /問1: hints\.weak に選択肢の記号/,
    );
    expectIssue(
      issuesAfter((q) => (choiceQ(q, 2).hints.stronger = "Ｃを選ぶ前に、保存の順番を追ってください。")),
      /問2: hints\.stronger に選択肢の記号/,
    );
  });

  it("ヒントに識別子の中の英字は OK（readCache, API など）", () => {
    expect(
      issuesAfter((q) => (choiceQ(q, 1).hints.weak = "API を呼ぶ前に readCache で何を見ているかを確認してください。")),
    ).toEqual([]);
  });

  it("ヒントに「選択肢」「正解は」「ではない」（「でない」は可）", () => {
    expectIssue(
      issuesAfter((q) => (choiceQ(q, 1).hints.weak = "選択肢を比べながら、関数の冒頭を見てください。")),
      /問1: hints\.weak に「選択肢」があります/,
    );
    expectIssue(
      issuesAfter((q) => (choiceQ(q, 1).hints.stronger = "正解は関数の冒頭にあります。")),
      /問1: hints\.stronger に「正解は」があります/,
    );
    expectIssue(
      issuesAfter((q) => (freeQ(q, 3).hints.weak = "通信の速さの話ではないので、保存の場所を見てください。")),
      /問3: hints\.weak に「ではない」があります/,
    );
    expect(
      issuesAfter((q) => (freeQ(q, 3).hints.weak = "src/cache.ts の保存先が空でないときに何が起きるかを考えてみてください。")),
    ).toEqual([]);
  });

  it("ヒントに選択肢の文（別の問の選択肢でも）", () => {
    expectIssue(
      issuesAfter(
        (q) => (choiceQ(q, 1).hints.weak = "src/api/books.ts で、保存済みの結果があれば通信をしない動きを確認してください。"),
      ),
      /問1: hints\.weak が選択肢の文と10文字以上重なっています/,
    );
    expectIssue(
      issuesAfter((q) => (freeQ(q, 3).hints.stronger = "APIの結果が1件以上あった場合とそうでない場合を比べてください。")),
      /問3: hints\.stronger が選択肢の文と10文字以上重なっています/,
    );
  });

  it("ヒントにルーブリックの文", () => {
    expectIssue(
      issuesAfter((q) => (freeQ(q, 3).hints.stronger = "2回目はネットワーク通信をせずに済む理由を追ってください。")),
      /問3: hints\.stronger がルーブリックの文と10文字以上重なっています/,
    );
  });

  it("ヒントが問題文と重なる", () => {
    expectIssue(
      issuesAfter((q) => (choiceQ(q, 2).hints.weak = "呼ばれるのは、どんなときですかを考えるため、呼び出しの場所を見てください。")),
      /問2: hints\.weak が問題文と10文字以上重なっています/,
    );
  });

  it("ヒントが別の問のヒントと重なる", () => {
    expectIssue(
      issuesAfter((q) => (freeQ(q, 3).hints.weak = "通信のあとに置かれた代入と保存の順番を見てください。")),
      /問3: hints\.weak が別の問のヒントと10文字以上重なっています/,
    );
  });

  it("weak == stronger、weak と stronger が10文字以上重なる", () => {
    expectIssue(
      issuesAfter((q) => {
        const h = choiceQ(q, 1).hints;
        h.stronger = h.weak;
      }),
      /問1: hints\.weak と hints\.stronger が同じです/,
    );
    expectIssue(
      issuesAfter((q) => {
        const h = choiceQ(q, 1).hints;
        h.stronger = "関数の冒頭に増えた分岐が何を条件にしているか、戻り値と合わせて追ってください。";
      }),
      /問1: hints\.weak と hints\.stronger が10文字以上重なっています/,
    );
  });

  it("ヒントが空", () => {
    expectIssue(issuesAfter((q) => (choiceQ(q, 1).hints.weak = "  ")), /問1: hints\.weak が空です/);
  });

  it("差分に無い lookAt、lookAt の件数", () => {
    expectIssue(issuesAfter((q) => (choiceQ(q, 1).lookAt = ["src/api/users.ts"])), /問1: lookAt に差分に無いパスがあります/);
    expectIssue(issuesAfter((q) => (choiceQ(q, 1).lookAt = [])), /問1: lookAt は1〜3件にしてください（0件）/);
    expectIssue(
      issuesAfter((q) => (choiceQ(q, 1).lookAt = ["src/cache.ts", "src/api/books.ts", "src/cache.ts", "src/api/books.ts"])),
      /問1: lookAt は1〜3件にしてください（4件）/,
    );
  });

  it("required の無いルーブリック、ルーブリックの点数", () => {
    expectIssue(
      issuesAfter((q) => freeQ(q, 3).rubric.forEach((r) => (r.required = false))),
      /問3: ルーブリックに required: true の点がありません/,
    );
    expectIssue(
      issuesAfter((q) => freeQ(q, 3).rubric.splice(1)),
      /問3: ルーブリックは2〜4点にしてください（1点）/,
    );
  });

  it("ルーブリックの文が問題文・選択肢の文と重なる", () => {
    expectIssue(
      issuesAfter((q) => (freeQ(q, 3).rubric[2]!.text = "APIの結果が空の配列だった場合も保存される")),
      /問3: ルーブリックの3点目が選択肢の文と10文字以上重なっています/,
    );
    expectIssue(
      issuesAfter((q) => (freeQ(q, 3).rubric[2]!.text = "同じユーザーの本の一覧は2回目に通信しない")),
      /問3: ルーブリックの3点目が問題文と10文字以上重なっています/,
    );
  });

  it("問番号が1から順でない", () => {
    expectIssue(issuesAfter((q) => (q.questions[2]!.n = 4)), /問番号は1から順に振ってください/);
  });
});

describe("checkModelOutput", () => {
  it("3.1 の形なら型付きで返す", () => {
    const r = checkModelOutput(modelOutputFixture("valid"));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.output.questions.map((q) => q.kind)).toEqual(["choice", "choice", "free"]);
    }
  });

  it("正解が0個 / 2個", () => {
    const zero = modelOutputFixture("valid") as { questions: Array<{ choices?: Array<{ correct: boolean }> }> };
    zero.questions[0]!.choices!.forEach((c) => (c.correct = false));
    const r0 = checkModelOutput(zero);
    expect(r0.ok).toBe(false);
    if (!r0.ok) expectIssue(r0.issues, /1番目の問: 正解（correct: true）はちょうど1つにしてください（0つ）/);

    const two = modelOutputFixture("valid") as { questions: Array<{ choices?: Array<{ correct: boolean }> }> };
    two.questions[1]!.choices![2]!.correct = true;
    const r2 = checkModelOutput(two);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expectIssue(r2.issues, /2番目の問: 正解（correct: true）はちょうど1つにしてください（2つ）/);
  });

  it("選択肢が3つ / 5つ", () => {
    const three = modelOutputFixture("valid") as { questions: Array<{ choices?: unknown[] }> };
    three.questions[0]!.choices!.pop();
    const r3 = checkModelOutput(three);
    expect(r3.ok).toBe(false);
    if (!r3.ok) expectIssue(r3.issues, /選択肢は4つにしてください（3つ）/);

    const five = modelOutputFixture("valid") as { questions: Array<{ choices?: unknown[] }> };
    five.questions[0]!.choices!.push({ text: "もう一つ", correct: false });
    const r5 = checkModelOutput(five);
    expect(r5.ok).toBe(false);
    if (!r5.ok) expectIssue(r5.issues, /選択肢は4つにしてください（5つ）/);
  });

  it("形が違う（questions が無い、kind が不正、hints が無い）", () => {
    expect(checkModelOutput(null).ok).toBe(false);
    expect(checkModelOutput({ foo: 1 }).ok).toBe(false);
    expect(checkModelOutput("PASS").ok).toBe(false);
    const bad = modelOutputFixture("valid") as { questions: Array<Record<string, unknown>> };
    bad.questions[0]!.kind = "multi";
    delete bad.questions[1]!.hints;
    const r = checkModelOutput(bad);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expectIssue(r.issues, /1番目の問: kind は choice か free/);
      expectIssue(r.issues, /2番目の問: hints\.weak と hints\.stronger/);
    }
  });
});
