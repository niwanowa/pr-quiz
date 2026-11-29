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
