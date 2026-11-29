// 統合テスト（リーダー）: フローに A（出題）と B（採点）の本物の関数を詰め、
// FakeGitHub + FakeLlm だけで、出題 → 回答 → 不合格とヒント → 答え直し → 合格 を通す。
// C のフローテストは A/B を差し替えている（test/flows/ab-stubs.ts）ので、ここで本物どうしの約束を確かめる。
import { describe, expect, it } from "vitest";
import { abDeps } from "../../src/cli/deps.js";
import { runCommentFlow } from "../../src/flows/comment.js";
import { runPullRequestFlow } from "../../src/flows/pull-request.js";
import { findCurrentHeader, leadMarker, readState, withoutStoreMarker } from "../../src/github/markers.js";
import { openQuiz as openStore, parseStoreKey } from "../../src/store/crypto.js";
import { findLeak, secretsOf } from "../../src/shared/leak.js";
import type { ChoiceQuestion, SecretQuiz } from "../../src/shared/types.js";
import { modelOutputFixture, TEST_STORE_KEY_B64 } from "../fixtures/index.js";
import {
  card,
  cardEditEvent,
  check,
  GRADE_FAIL,
  GRADE_PASS,
  HEAD,
  header,
  PR,
  prEvent,
  resultOf,
  say,
  setup,
  withChecks,
  type Harness,
} from "../flows/harness.js";

async function open(): Promise<{ h: Harness; quiz: SecretQuiz }> {
  const h = setup({ ab: abDeps });
  h.llm.replyJson(modelOutputFixture("valid"));
  const r = await runPullRequestFlow(h.ctx, prEvent("opened"));
  expect(r.exitCode).toBe(0);
  const ref = findCurrentHeader(h.gh.botComments(PR), HEAD);
  if (ref === null || ref.storeData === null) throw new Error("header with store not found");
  const quiz = openStore(
    ref.storeData,
    { repo: "alice/sample", pr: PR, headSha: HEAD, quizId: ref.quizId },
    parseStoreKey(TEST_STORE_KEY_B64),
  );
  h.llm.calls.length = 0;
  return { h, quiz };
}

function choiceQ(quiz: SecretQuiz, n: number): ChoiceQuestion {
  const q = quiz.questions.find((x) => x.n === n);
  if (q?.kind !== "choice") throw new Error(`q${n} is not choice`);
  return q;
}

function wrongOf(q: ChoiceQuestion): string {
  return q.choices.find((c) => c.id !== q.correct)!.id;
}

/** 秘密がどこにも出ていない（カード全体・結果欄・ヘッダーなど・ログ） */
function assertNoLeaks(h: Harness, quiz: SecretQuiz) {
  for (const c of h.gh.botComments(PR)) {
    const m = leadMarker(c.body);
    if (m?.kind === "card") {
      const n = Number(m.fields.n);
      const res = resultOf(c.body);
      const shownLevel = res.includes("ヒント（やや強い）") ? 2 : res.includes("ヒント（弱") ? 1 : 0;
      const allowed =
        shownLevel === 0
          ? []
          : shownLevel === 1
            ? [{ n, level: 1 as const }]
            : [
                { n, level: 1 as const },
                { n, level: 2 as const },
              ];
      const cardOnly = c.body.replace(res, "");
      expect(findLeak(cardOnly, secretsOf(quiz, { includeChoiceTexts: false })), `card ${n}`).toBeNull();
      expect(findLeak(res, secretsOf(quiz, { includeChoiceTexts: true, allowedHints: allowed })), `result ${n}`).toBeNull();
    } else {
      expect(findLeak(withoutStoreMarker(c.body), secretsOf(quiz, { includeChoiceTexts: true }))).toBeNull();
    }
  }
  expect(findLeak(h.logger.text(), secretsOf(quiz, { includeChoiceTexts: true }))).toBeNull();
}

describe("e2e（A/B 本物）: 出題", () => {
  it("ヘッダー1つ + カード3枚、pending、秘密は暗号ブロックの中だけ", async () => {
    const { h, quiz } = await open();
    const bots = h.gh.botComments(PR);
    expect(bots.filter((c) => leadMarker(c.body)?.kind === "quiz")).toHaveLength(1);
    expect(bots.filter((c) => leadMarker(c.body)?.kind === "card")).toHaveLength(3);
    expect(quiz.questions.map((q) => q.kind)).toEqual(["choice", "choice", "free"]);
    expect(h.gh.latestStatus(HEAD)?.update).toMatchObject({ state: "pending", reason: "awaiting_answer" });
    // カードの見出しとチェック欄の固定書式
    expect(card(h, 1).body).toContain("### 問1 / 3（選択肢）");
    expect(card(h, 3).body).toContain("### 問3 / 3（記述）");
    expect(card(h, 1).body.match(/^- \[ \] [A-D]\. /gm)).toHaveLength(4);
    // ヘッダーの並び（3.6.1）
    const hb = header(h).body;
    const order = ["## PR理解度クイズ（3問）", "**進み具合**", "<details>", "<sub>", "pr-quiz:state", "pr-quiz:store"];
    const idx = order.map((s) => hb.indexOf(s));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
    expect(hb).toContain("答えの意味が合っていれば、短くても誤字脱字があっても大丈夫です");
    assertNoLeaks(h, quiz);
  });

  it("同じ SHA の再実行では二重投稿しない", async () => {
    const { h } = await open();
    const before = h.gh.botComments(PR).length;
    const r = await runPullRequestFlow(h.ctx, prEvent("reopened"));
    expect(r.exitCode).toBe(0);
    expect(h.gh.botComments(PR)).toHaveLength(before);
    expect(h.llm.callCount).toBe(0);
  });
});

describe("e2e（A/B 本物）: カードで答える", () => {
  it("不合格 → 外した問だけ弱いヒント → 答え直し → 合格（記述は freeCache で LLM を呼び直さない）", async () => {
    const { h, quiz } = await open();
    const q1 = choiceQ(quiz, 1);
    const q2 = choiceQ(quiz, 2);

    // 問1だけ → 採点しない
    const r0 = await check(h, 1, [wrongOf(q1)]);
    expect(r0.exitCode).toBe(0);
    expect(h.llm.callCount).toBe(0);
    expect(h.gh.latestStatus(HEAD)?.update).toMatchObject({ state: "pending", reason: "partially_answered" });

    await check(h, 2, [q2.correct]);
    h.llm.replyJson(GRADE_PASS);
    const { result: r1 } = await say(h, "問3: 2回目は保存した結果を返すので通信しない。空の一覧でも保存される。");
    expect(r1.outcome).toBe("failed_attempt");
    expect(h.llm.callCount).toBe(1);
    expect(h.gh.latestStatus(HEAD)?.update).toMatchObject({ state: "pending", reason: "failed_attempt" });

    const res1 = resultOf(card(h, 1).body);
    expect(res1).toContain("まだ正解ではありません");
    expect(res1).toContain("ヒント（弱）");
    expect(res1).toContain(q1.hints.weak);
    expect(res1).not.toContain(q1.hints.stronger);
    expect(resultOf(card(h, 2).body)).toContain("正解です");
    expect(resultOf(card(h, 2).body)).not.toContain("ヒント");
    expect(resultOf(card(h, 3).body)).toContain("正解です");
    expect(readState(header(h).body)).toMatchObject({ attempt: 1, passed: false, fails: { 1: 1 } });
    assertNoLeaks(h, quiz);

    // もう一度外す → やや強いヒント
    const other = q1.choices.find((c) => c.id !== q1.correct && c.id !== wrongOf(q1))!.id;
    const r2 = await check(h, 1, [other]);
    expect(r2.outcome).toBe("failed_attempt");
    expect(h.llm.callCount).toBe(1); // 記述は同じ答え → freeCache
    expect(resultOf(card(h, 1).body)).toContain("ヒント（やや強い）");
    expect(resultOf(card(h, 1).body)).toContain(q1.hints.stronger);
    assertNoLeaks(h, quiz);

    // 正解に付け直す → 合格
    const r3 = await check(h, 1, [q1.correct]);
    expect(r3.outcome).toBe("passed");
    expect(h.llm.callCount).toBe(1);
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "success", reason: "passed" });
    expect(h.gh.botComments(PR).some((c) => leadMarker(c.body)?.kind === "pass")).toBe(true);
    expect(readState(header(h).body).passed).toBe(true);

    // 合格後に付け替えても採点しない、success のまま
    const statuses = h.gh.statuses.length;
    await check(h, 1, [wrongOf(q1)]);
    expect(h.llm.callCount).toBe(1);
    expect(h.gh.statuses.slice(statuses).every((s) => s.update.state !== "pending")).toBe(true);
    assertNoLeaks(h, quiz);
  });

  it("チェック2つ → 未回答 + 形式エラー、そろっていても採点しない", async () => {
    const { h, quiz } = await open();
    const q1 = choiceQ(quiz, 1);
    await check(h, 1, [q1.correct, wrongOf(q1)]);
    await check(h, 2, [choiceQ(quiz, 2).correct]);
    await say(h, "問3: 2回目は通信しない。空でも保存される。");
    expect(h.llm.callCount).toBe(0);
    expect(resultOf(card(h, 1).body)).toContain("チェックは1つだけにしてください");
  });

  it("PR作者でもオーナーでもない人のチェック → 書き戻し、お知らせ、採点しない", async () => {
    const { h, quiz } = await open();
    const c = card(h, 1);
    const original = c.body;
    const from = h.gh.humanEdit(c.id, withChecks(c.body, [choiceQ(quiz, 1).correct]), "bob");
    const r = await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c.id)!, from, "bob"));
    expect(r.exitCode).toBe(0);
    const now = card(h, 1).body;
    expect(now.match(/^- \[x\] /gim)).toBeNull();
    expect(resultOf(now)).toContain("回答できるのはPR作者かリポジトリのオーナーだけです");
    expect(resultOf(now)).toContain("bob");
    expect(now.replace(resultOf(now), "")).toBe(original.replace(resultOf(original), ""));
  });

  it("チェック以外の文を書き換えた → 正規の本文に戻し、その問は未回答", async () => {
    const { h, quiz } = await open();
    const c = card(h, 1);
    const tampered = withChecks(c.body, [choiceQ(quiz, 1).correct]).replace("### 問1 / 3（選択肢）", "### 問1 / 3（選択肢）改");
    const from = h.gh.humanEdit(c.id, tampered, "alice");
    await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c.id)!, from, "alice"));
    const now = card(h, 1).body;
    expect(now).not.toContain("改");
    expect(now.match(/^- \[x\] /gim)).toBeNull();
    expect(resultOf(now)).toContain("カードの本文が変更されたため");
  });
});

describe("e2e（A/B 本物）: 記述の引用とフォールバック", () => {
  it("カードの引用で記述に答えられる", async () => {
    const { h, quiz } = await open();
    await check(h, 1, [choiceQ(quiz, 1).correct]);
    await check(h, 2, [choiceQ(quiz, 2).correct]);
    const quoted = card(h, 3)
      .body.split("\n")
      .filter((l) => !l.startsWith("<!--"))
      .slice(0, 3)
      .map((l) => `> ${l}`)
      .join("\n");
    h.llm.replyJson(GRADE_PASS);
    const { result } = await say(h, `${quoted}\n\n2回目は保存済みの結果を返すので通信しない。空の一覧でも保存される。`);
    expect(result.outcome).toBe("passed");
    expect(h.llm.callCount).toBe(1);
    const req = h.llm.calls[0]!;
    expect(req.temperature).toBe(0);
    expect(req.user).toContain("2回目は保存済みの結果を返すので通信しない");
    expect(req.user).not.toContain("### 問3 / 3");
  });

  it("記述が不合格 → 記述カードに「足りない観点」と弱いヒント", async () => {
    const { h, quiz } = await open();
    await check(h, 1, [choiceQ(quiz, 1).correct]);
    await check(h, 2, [choiceQ(quiz, 2).correct]);
    h.llm.replyJson(GRADE_FAIL);
    const { result } = await say(h, "問3: 2回目は通信しない。");
    expect(result.outcome).toBe("failed_attempt");
    const res = resultOf(card(h, 3).body);
    expect(res).toContain("足りない観点: 境界の場合（空・ゼロ・未設定など）");
    expect(res).toContain("ヒント（弱）");
    assertNoLeaks(h, quiz);
  });

  it("`## 回答` のフォールバックで合格できる（カードのチェック欄は変えない）", async () => {
    const { h, quiz } = await open();
    const before = [1, 2].map((n) => card(h, n).body.match(/^- \[[ xX]\] [A-D]\. .*$/gm)?.join("\n"));
    h.llm.replyJson(GRADE_PASS);
    const { result } = await say(
      h,
      `## 回答\n1. ${choiceQ(quiz, 1).correct}\n2. ${choiceQ(quiz, 2).correct}\n3. 2回目は保存した結果を返すので通信しない。\n   空の一覧でも保存される。`,
    );
    expect(result.outcome).toBe("passed");
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "success", reason: "passed" });
    const after = [1, 2].map((n) => card(h, n).body.match(/^- \[[ xX]\] [A-D]\. .*$/gm)?.join("\n"));
    expect(after).toEqual(before);
    expect(resultOf(card(h, 1).body)).toContain("## 回答");
  });

  it("`## 回答` の形式エラー → parse-error コメント、回数に数えない", async () => {
    const { h } = await open();
    await say(h, "## 回答\n1. E\n3. なにか");
    expect(h.gh.botComments(PR).some((c) => leadMarker(c.body)?.kind === "parse-error")).toBe(true);
    expect(readState(header(h).body).attempt).toBe(0);
    expect(h.llm.callCount).toBe(0);
  });
});
