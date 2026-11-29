// レビュー1回目の指摘への対応を固定する統合テスト（リーダー）。
import { describe, expect, it } from "vitest";
import { normalizeEditorLogin } from "../../src/github/client.js";
import { extractJson, GeminiClient } from "../../src/llm/gemini.js";
import { generateQuiz } from "../../src/questions/generate.js";
import { GENERATE_JSON_SCHEMA } from "../../src/questions/schema.js";
import { FREE_GRADE_JSON_SCHEMA } from "../../src/grade/schema.js";
import { prepareDiff } from "../../src/questions/diff.js";
import { DEFAULT_CONFIG } from "../../src/shared/config.js";
import { LlmError } from "../../src/shared/errors.js";
import { FakeClock } from "../fakes/fake-github.js";
import { diffFixture, geminiFixture, TEST_GEMINI_KEY } from "../fixtures/index.js";

const JSON_SCHEMA_TYPES = new Set(["object", "array", "string", "boolean", "integer", "number", "null"]);

function collectTypes(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => collectTypes(n, out));
  else if (node !== null && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "type" && typeof v === "string") out.push(v);
      else collectTypes(v, out);
    }
  }
  return out;
}

describe("レビュー #3: 応答スキーマは JSON Schema の小文字の type（responseJsonSchema で送るため）", () => {
  for (const [name, schema] of [
    ["GENERATE_JSON_SCHEMA", GENERATE_JSON_SCHEMA],
    ["FREE_GRADE_JSON_SCHEMA", FREE_GRADE_JSON_SCHEMA],
  ] as const) {
    it(name, () => {
      const types = collectTypes(schema);
      expect(types.length).toBeGreaterThan(0);
      for (const t of types) expect(JSON_SCHEMA_TYPES.has(t), t).toBe(true);
      expect(JSON.stringify(schema)).not.toContain("additionalProperties");
    });
  }

  it("GeminiClient は既定で responseJsonSchema に入れて送る", () => {
    const c = new GeminiClient({ apiKey: TEST_GEMINI_KEY, model: "m", retry: DEFAULT_CONFIG.retry, clock: new FakeClock() });
    const body = c.requestBody({ system: "s", user: "u", jsonSchema: GENERATE_JSON_SCHEMA, temperature: 0.4, maxOutputTokens: 10 });
    expect((body.generationConfig as Record<string, unknown>).responseJsonSchema).toBe(GENERATE_JSON_SCHEMA);
  });
});

describe("レビュー #4: 応答 JSON の不正は出題の作り直し枠で1回やり直す", () => {
  it("extractJson: JSON 不正・空は httpStatus 無し、安全ブロックは 200", () => {
    const notJson = (() => { try { extractJson(geminiFixture("200-not-json")); } catch (e) { return e; } })();
    expect(notJson).toBeInstanceOf(LlmError);
    expect((notJson as LlmError).httpStatus).toBeUndefined();
    const blocked = (() => { try { extractJson(geminiFixture("200-safety-blocked")); } catch (e) { return e; } })();
    expect((blocked as LlmError).httpStatus).toBe(200);
  });

  it("本物の GeminiClient + generateQuiz: 1回目が JSON 不正 → 2回目で出題できる", async () => {
    const bodies = [geminiFixture("200-not-json"), geminiFixture("generate-200")];
    let calls = 0;
    const llm = new GeminiClient({
      apiKey: TEST_GEMINI_KEY,
      model: DEFAULT_CONFIG.model,
      retry: DEFAULT_CONFIG.retry,
      clock: new FakeClock(),
      fetch: async () => new Response(JSON.stringify(bodies[calls++]), { status: 200, headers: { "content-type": "application/json" } }),
    });
    const diff = prepareDiff(diffFixture("small"), DEFAULT_CONFIG);
    const quiz = await generateQuiz(
      { repo: "alice/sample", pr: 12, headSha: "a".repeat(40), title: "t", body: "", diff },
      llm,
      DEFAULT_CONFIG,
      { randomId: () => "9f2c1a7e4b3d4e0f", now: () => new Date("2026-12-10T03:00:00Z") },
    );
    expect(calls).toBe(2);
    expect(quiz.questions).toHaveLength(3);
  });
});

describe("レビュー #2: GraphQL の Bot の login を REST の形にそろえる", () => {
  it("Bot は [bot] を付ける、User はそのまま、null は null", () => {
    expect(normalizeEditorLogin({ __typename: "Bot", login: "github-actions" })).toBe("github-actions[bot]");
    expect(normalizeEditorLogin({ __typename: "Bot", login: "github-actions[bot]" })).toBe("github-actions[bot]");
    expect(normalizeEditorLogin({ __typename: "User", login: "bob" })).toBe("bob");
    expect(normalizeEditorLogin({ login: "bob" })).toBe("bob");
    expect(normalizeEditorLogin(null)).toBeNull();
    expect(normalizeEditorLogin({ __typename: "Bot", login: "" })).toBeNull();
  });
});

// ---- フロー（A/B 本物）でのレビュー指摘の固定 ----
import { abDeps } from "../../src/cli/deps.js";
import { runCommentFlow } from "../../src/flows/comment.js";
import { runPullRequestFlow } from "../../src/flows/pull-request.js";
import { findCurrentHeader, leadMarker } from "../../src/github/markers.js";
import { omittedPatchLine, omittedPatchPaths } from "../../src/github/omitted.js";
import { openQuiz as openStore, parseStoreKey } from "../../src/store/crypto.js";
import type { ChoiceQuestion, SecretQuiz } from "../../src/shared/types.js";
import { modelOutputFixture, TEST_STORE_KEY_B64 } from "../fixtures/index.js";
import {
  card, cardEditEvent, check, GRADE_FAIL, GRADE_PASS, HEAD, PR, prEvent, resultOf, say, setup, type Harness,
} from "../flows/harness.js";

async function openReal(): Promise<{ h: Harness; quiz: SecretQuiz }> {
  const h = setup({ ab: abDeps });
  h.llm.replyJson(modelOutputFixture("valid"));
  await runPullRequestFlow(h.ctx, prEvent("opened"));
  const ref = findCurrentHeader(h.gh.botComments(PR), HEAD)!;
  const quiz = openStore(ref.storeData!, { repo: "alice/sample", pr: PR, headSha: HEAD, quizId: ref.quizId }, parseStoreKey(TEST_STORE_KEY_B64));
  h.llm.calls.length = 0;
  return { h, quiz };
}
const cq = (quiz: SecretQuiz, n: number) => quiz.questions.find((q) => q.n === n) as ChoiceQuestion;
const errorComments = (h: Harness) => h.gh.botComments(PR).filter((c) => leadMarker(c.body)?.kind === "error");

describe("レビュー #1: patch が省略された大きなファイルを「変更なし」にしない", () => {
  const big = (path: string) =>
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${omittedPatchLine(path, 12000, 3)}\n`;

  it("印の往復（改行や引用符を含むパスも）", () => {
    const raw = big("src/big.ts") + big('weird "name".ts');
    expect(omittedPatchPaths(raw)).toEqual(["src/big.ts", 'weird "name".ts']);
  });

  it("対象のファイルだけが省略 → success にせず、エラーコメントと pending、exit 1", async () => {
    const h = setup({ ab: abDeps });
    h.gh.setDiff(PR, big("src/big.ts"));
    const r = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r.exitCode).toBe(1);
    expect(h.gh.statuses.some((s) => s.update.state === "success")).toBe(false);
    expect(h.gh.latestStatus(HEAD)?.update).toMatchObject({ state: "pending", reason: "error" });
    expect(errorComments(h)).toHaveLength(1);
    expect(h.llm.callCount).toBe(0);
  });

  it("省略されたのが skipPaths（package-lock.json）だけ → これまでどおり「変更なし」", async () => {
    const h = setup({ ab: abDeps });
    h.gh.setDiff(PR, big("package-lock.json"));
    const r = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r.exitCode).toBe(0);
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "success", reason: "no_meaningful_change" });
  });
});

describe("レビュー #5: ヒントが出ている記述カードの改ざんを、漏えいガードで止めずに戻す", () => {
  async function failFreeOnce() {
    const { h, quiz } = await openReal();
    await check(h, 1, [cq(quiz, 1).correct]);
    await check(h, 2, [cq(quiz, 2).correct]);
    h.llm.replyJson(GRADE_FAIL);
    await say(h, "問3: 2回目は通信しない。");
    expect(resultOf(card(h, 3).body)).toContain("ヒント（弱）");
    return { h, quiz };
  }

  it("PR作者が問題文を書き換えた → 正規の本文に戻し、結果欄（弱いヒント）は残す。エラーにしない", async () => {
    const { h } = await failFreeOnce();
    const c = card(h, 3);
    const before = c.body;
    const from = h.gh.humanEdit(c.id, c.body.replace("### 問3 / 3（記述）", "### 問3 / 3（記述）書き換え"), "alice");
    const r = await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c.id)!, from, "alice"));
    expect(r.exitCode).toBe(0);
    expect(card(h, 3).body).toBe(before);
    expect(errorComments(h)).toHaveLength(0);
  });

  it("権限の無い人が結果欄だけを書き換えた → 編集前の本文に戻す", async () => {
    const { h } = await failFreeOnce();
    const c = card(h, 3);
    const before = c.body;
    const from = h.gh.humanEdit(c.id, c.body.replace("まだ正解ではありません", "正解です"), "bob");
    const r = await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c.id)!, from, "bob"));
    expect(r.exitCode).toBe(0);
    expect(card(h, 3).body).toBe(before);
    expect(errorComments(h)).toHaveLength(0);
  });
});

describe("レビュー #6: フォールバックの見出しのゆれ", () => {
  for (const [name, head] of [
    ["空白なし `##回答`", "##回答"],
    ["全角 `＃＃ 回答`", "＃＃ 回答"],
  ] as const) {
    it(name, async () => {
      const { h, quiz } = await openReal();
      h.llm.replyJson(GRADE_PASS);
      const { result } = await say(h, `${head}\n1. ${cq(quiz, 1).correct}\n2. ${cq(quiz, 2).correct}\n3. 2回目は保存した結果を返すので通信しない。`);
      expect(result.outcome).toBe("passed");
    });
  }

  it("テンプレートをコードフェンスごと貼った", async () => {
    const { h, quiz } = await openReal();
    h.llm.replyJson(GRADE_PASS);
    const body = "```text\n## 回答\n1. " + cq(quiz, 1).correct + "\n2. " + cq(quiz, 2).correct + "\n3. 2回目は保存した結果を返すので通信しない。\n```";
    const { result } = await say(h, body);
    expect(result.outcome).toBe("passed");
  });
});

describe("レビュー #7: カードの先頭マーカーを消す編集も戻す", () => {
  it("権限の無い人がマーカー行を消した → 編集前の本文に戻す", async () => {
    const { h } = await openReal();
    const c = card(h, 1);
    const before = c.body;
    const from = h.gh.humanEdit(c.id, c.body.split("\n").slice(1).join("\n"), "bob");
    const r = await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c.id)!, from, "bob"));
    expect(r.exitCode).toBe(0);
    expect(h.gh.findComment(c.id)!.body.replace(resultOf(h.gh.findComment(c.id)!.body), "")).toBe(before.replace(resultOf(before), ""));
    expect(resultOf(h.gh.findComment(c.id)!.body)).toContain("回答できるのはPR作者かリポジトリのオーナーだけです");
  });

  it("PR作者がマーカー行を消した → 正規の本文に戻し、その問は未回答", async () => {
    const { h, quiz } = await openReal();
    const c = card(h, 1);
    const edited = c.body.split("\n").slice(1).join("\n").replace(`- [ ] ${cq(quiz, 1).correct}. `, `- [x] ${cq(quiz, 1).correct}. `);
    const from = h.gh.humanEdit(c.id, edited, "alice");
    await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c.id)!, from, "alice"));
    const now = h.gh.findComment(c.id)!.body;
    expect(leadMarker(now)?.kind).toBe("card");
    expect(now.match(/^- \[x\] /gim)).toBeNull();
    expect(resultOf(now)).toContain("カードの本文が変更されたため");
  });
});

describe("レビュー #9: 合格後にチェックを付け替えたカードは「合格済み」", () => {
  it("採点しない・success のまま・結果欄が合格済み", async () => {
    const { h, quiz } = await openReal();
    await check(h, 1, [cq(quiz, 1).correct]);
    await check(h, 2, [cq(quiz, 2).correct]);
    h.llm.replyJson(GRADE_PASS);
    expect((await say(h, "問3: 2回目は保存した結果を返すので通信しない。空でも保存される。")).result.outcome).toBe("passed");
    const wrong = cq(quiz, 1).choices.find((c) => c.id !== cq(quiz, 1).correct)!.id;
    const r = await check(h, 1, [wrong]);
    expect(r.outcome).toBe("already_passed");
    expect(h.llm.callCount).toBe(1);
    expect(resultOf(card(h, 1).body)).toContain("合格済みです");
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "success", reason: "passed" });
  });
});

// ---- レビュー2回目の指摘 ----
import { HEAD2 } from "../flows/harness.js";

describe("レビュー2 #1: 切り詰めで落ちた省略ファイルも「変更なし」にしない", () => {
  it("小さな変更（2行）+ 切り詰めで落ちる patch 省略ファイル → success にしない", async () => {
    const h = setup({ ab: abDeps, config: { maxDiffChars: 2000 } });
    const long = "x".repeat(1900);
    const small = `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const a = "${long}";\n+const a = "${long}!";\n`;
    const huge = `diff --git a/src/huge.ts b/src/huge.ts\n--- a/src/huge.ts\n+++ b/src/huge.ts\n${omittedPatchLine("src/huge.ts", 12000, 0)}\n`;
    h.gh.setDiff(PR, small + huge);
    const r = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r.exitCode).toBe(1);
    expect(h.gh.statuses.some((s) => s.update.state === "success")).toBe(false);
  });
});

describe("レビュー2 #2: 採点中に新しい push があったら書かない", () => {
  it("LLM の応答中に head が進む → stale、無効化されたヘッダーを書き戻さない、success にしない", async () => {
    const { h, quiz } = await openReal();
    await check(h, 1, [cq(quiz, 1).correct]);
    await check(h, 2, [cq(quiz, 2).correct]);
    const headerId = findCurrentHeader(h.gh.botComments(PR), HEAD)!.comment.id;
    h.llm.replyWith(() => {
      // 出題側が新しい push で古いヘッダーを無効化した想定
      h.gh.pulls.get(PR)!.headSha = HEAD2;
      const hc = h.gh.findComment(headerId)!;
      hc.body = `<!-- pr-quiz:quiz-superseded v=1 id=${quiz.quizId} sha=${HEAD} by=${HEAD2} -->\n## PR理解度クイズ（無効）`;
      return GRADE_PASS;
    });
    const { result } = await say(h, "問3: 2回目は保存した結果を返すので通信しない。空でも保存される。");
    expect(result.outcome).toBe("stale");
    expect(h.gh.findComment(headerId)!.body).toContain("pr-quiz:quiz-superseded");
    expect(h.gh.findComment(headerId)!.body).not.toContain("pr-quiz:store");
    expect(h.gh.statuses.some((s) => s.update.state === "success")).toBe(false);
  });
});

describe("レビュー2 #3: カードのマーカーの値を書き換えても戻す", () => {
  it("問1カードの n=1 を n=2 にした → 問1カードを正規の本文に戻し、問2カードは変えない", async () => {
    const { h } = await openReal();
    const c1 = card(h, 1);
    const c2before = card(h, 2).body;
    const before = c1.body;
    const from = h.gh.humanEdit(c1.id, c1.body.replace(" n=1 ", " n=2 "), "bob");
    const r = await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c1.id)!, from, "bob"));
    expect(r.exitCode).toBe(0);
    const now = h.gh.findComment(c1.id)!.body;
    expect(leadMarker(now)?.fields.n).toBe("1");
    expect(now.replace(resultOf(now), "")).toBe(before.replace(resultOf(before), ""));
    expect(card(h, 2).body).toBe(c2before);
  });

  it("quiz= を書き換えた → 戻す（カードが消えない）", async () => {
    const { h, quiz } = await openReal();
    const c1 = card(h, 1);
    const from = h.gh.humanEdit(c1.id, c1.body.replace(`quiz=${quiz.quizId}`, "quiz=0000000000000000"), "alice");
    await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c1.id)!, from, "alice"));
    expect(leadMarker(h.gh.findComment(c1.id)!.body)?.fields.quiz).toBe(quiz.quizId);
  });
});

describe("レビュー2 #4: 記述カードの編集では採点しない・結果欄だけの改ざんも戻す", () => {
  it("全問そろっていて未採点でも、権限の無い人の記述カード編集では LLM を呼ばない", async () => {
    const { h, quiz } = await openReal();
    await check(h, 1, [cq(quiz, 1).correct]);
    await check(h, 2, [cq(quiz, 2).correct]);
    // 採点が 429 で止まった想定: 記述の答えはあるが、まだ採点していない
    h.llm.replyError(new (await import("../../src/shared/errors.js")).RateLimitError("rl", { daily: false, attempts: 4 }));
    await say(h, "問3: 2回目は保存した結果を返すので通信しない。");
    const calls = h.llm.callCount;
    const c3 = card(h, 3);
    const from = h.gh.humanEdit(c3.id, c3.body.replace("（記述）", "（記述）!"), "bob");
    const r = await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c3.id)!, from, "bob"));
    expect(r.outcome).toBe("free_card_restored");
    expect(h.llm.callCount).toBe(calls);
    expect(card(h, 3).body).not.toContain("（記述）!");
  });

  it("PR作者が記述カードの結果欄だけを書き換えた → 戻す", async () => {
    const { h } = await openReal();
    const c3 = card(h, 3);
    const before = c3.body;
    const from = h.gh.humanEdit(c3.id, c3.body.replace("**状態**: 未回答", "**結果**: 正解です（1回目の採点）"), "alice");
    await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c3.id)!, from, "alice"));
    expect(card(h, 3).body).toBe(before);
  });
});

describe("レビュー2 #5: ネットワーク障害は「JSON 不正」として作り直さない", () => {
  it("fetch が常に失敗 → maxAttempts 回で LlmError（QuizValidationError にしない、2周目もしない）", async () => {
    let calls = 0;
    const llm = new GeminiClient({
      apiKey: TEST_GEMINI_KEY,
      model: DEFAULT_CONFIG.model,
      retry: DEFAULT_CONFIG.retry,
      clock: new FakeClock(),
      fetch: async () => {
        calls++;
        throw new TypeError("fetch failed");
      },
    });
    const diff = prepareDiff(diffFixture("small"), DEFAULT_CONFIG);
    const err = await generateQuiz(
      { repo: "alice/sample", pr: 12, headSha: "a".repeat(40), title: "t", body: "", diff },
      llm,
      DEFAULT_CONFIG,
      { randomId: () => "9f2c1a7e4b3d4e0f", now: () => new Date("2026-12-10T03:00:00Z") },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).invalidOutput).toBe(false);
    expect(calls).toBe(DEFAULT_CONFIG.retry.maxAttempts);
  });
});

describe("レビュー2 #6: 権限の無い人のチェックで、他のカードのヒントを消さない", () => {
  it("不合格のあと bob が問1をチェック → 問1だけ書き戻し、問2・問3の結果欄と Status は変えない", async () => {
    const { h, quiz } = await openReal();
    const q1 = cq(quiz, 1);
    await check(h, 1, [q1.choices.find((c) => c.id !== q1.correct)!.id]);
    await check(h, 2, [cq(quiz, 2).correct]);
    h.llm.replyJson(GRADE_FAIL);
    await say(h, "問3: 2回目は通信しない。");
    const c2 = card(h, 2).body;
    const c3 = card(h, 3).body;
    const statusCount = h.gh.statuses.length;
    const c1 = card(h, 1);
    const from = h.gh.humanEdit(c1.id, c1.body.replace(/- \[[xX ]\] /g, "- [ ] ").replace(`- [ ] ${q1.correct}. `, `- [x] ${q1.correct}. `), "bob");
    const r = await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c1.id)!, from, "bob"));
    expect(r.outcome).toBe("unauthorized_card_restored");
    expect(card(h, 2).body).toBe(c2);
    expect(card(h, 3).body).toBe(c3);
    expect(h.gh.statuses.length).toBe(statusCount);
    expect(resultOf(card(h, 1).body)).toContain("編集した人: bob");
  });
});

// ---- レビュー3回目（最終）の指摘 ----
describe("レビュー3 #1: カードでなかったボットのコメントにマーカーを貼る編集は無視する", () => {
  it("parse-error コメントに問1カードのマーカーを貼る → 何もしない、本物の問1カードはそのまま", async () => {
    const { h, quiz } = await openReal();
    await check(h, 1, [cq(quiz, 1).correct]);
    await say(h, "## 回答\n1. E"); // parse-error コメントを出させる
    const pe = h.gh.botComments(PR).find((c) => leadMarker(c.body)?.kind === "parse-error")!;
    const realCard1 = card(h, 1).body;
    const marker = realCard1.split("\n")[0]!;
    const from = h.gh.humanEdit(pe.id, `${marker}\n${pe.body}`, "bob");
    const ev = cardEditEvent(h.gh.findComment(pe.id)!, from, "bob");
    const r = await runCommentFlow(h.ctx, ev);
    expect(r.outcome).toBe("not_card_before");
    expect(card(h, 1).body).toBe(realCard1);
  });
});

describe("レビュー3 #2: patch が省略されたファイルがあれば、一部からの出題と明示する", () => {
  it("省略ファイル + 通常の変更 → 出題し、truncated の注意書きを出す", async () => {
    const h = setup({ ab: abDeps });
    const huge = `diff --git a/src/huge.ts b/src/huge.ts\n--- a/src/huge.ts\n+++ b/src/huge.ts\n${omittedPatchLine("src/huge.ts", 12000, 0)}\n`;
    h.gh.setDiff(PR, (await import("../fixtures/index.js")).diffFixture("small") + huge);
    h.llm.replyJson(modelOutputFixture("valid"));
    const r = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r.exitCode).toBe(0);
    const ref = findCurrentHeader(h.gh.botComments(PR), HEAD)!;
    expect(ref.comment.body).toContain("一部のファイルだけから出題しています");
    const quiz = openStore(ref.storeData!, { repo: "alice/sample", pr: PR, headSha: HEAD, quizId: ref.quizId }, parseStoreKey(TEST_STORE_KEY_B64));
    expect(quiz.truncated).toBe(true);
  });
});
