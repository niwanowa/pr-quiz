import { describe, expect, it } from "vitest";
import { runPullRequestFlow } from "../../src/flows/pull-request.js";
import { leadMarker, readState, withoutStoreMarker } from "../../src/github/markers.js";
import { LlmError, QuizValidationError, RateLimitError } from "../../src/shared/errors.js";
import { findLeak, secretsOf } from "../../src/shared/leak.js";
import { httpError } from "../fakes/fake-github.js";
import { eventFixture, modelOutputFixture, secretQuizFixture } from "../fixtures/index.js";
import { card, header, HEAD, HEAD2, openQuiz, PR, prEvent, setup } from "./harness.js";
import type { PullRequestEvent } from "../../src/flows/pull-request.js";

const quiz = secretQuizFixture();

function successStatuses(h: ReturnType<typeof setup>) {
  return h.gh.statuses.filter((s) => s.update.state === "success");
}

describe("pull_request flow: 出題", () => {
  it("opened → ヘッダー（マーカー + state + 暗号ブロック）と問の数だけのカード、リンク、pending、秘密なし", async () => {
    const h = setup();
    const r = await openQuiz(h);
    expect(r).toEqual({ exitCode: 0, outcome: "quiz_posted" });
    expect(h.llm.callCount).toBe(1);

    const bot = h.gh.botComments(PR);
    expect(bot).toHaveLength(4);
    const hd = header(h);
    expect(hd.body.startsWith("<!-- pr-quiz:quiz v=1 id=9f2c1a7e4b3d4e00 sha=" + HEAD + " count=3 -->")).toBe(true);
    expect(hd.body).toContain("<!-- pr-quiz:state v=1 attempt=0 last=- fails=- free=- passed=0 -->");
    expect(hd.body.trimEnd().split("\n").pop()).toMatch(/^<!-- pr-quiz:store v=1 data=[A-Za-z0-9_-]+ -->$/);
    for (const n of [1, 2, 3]) {
      const c = card(h, n);
      expect(hd.body).toContain(`[問${n}](${c.htmlUrl})`);
      expect(c.body).not.toContain("pr-quiz:store");
      expect(c.body).not.toContain("pr-quiz:state");
      expect(c.body).toContain("<!-- pr-quiz:result -->\n**状態**: 未回答\n<!-- /pr-quiz:result -->");
      expect(findLeak(c.body, secretsOf(quiz, { includeChoiceTexts: false }))).toBeNull();
    }
    expect(findLeak(withoutStoreMarker(hd.body), secretsOf(quiz, { includeChoiceTexts: true }))).toBeNull();
    expect(findLeak(h.logger.text(), secretsOf(quiz, { includeChoiceTexts: true }))).toBeNull();

    const st = h.gh.latestStatus(HEAD);
    expect(st?.update).toEqual({ state: "pending", reason: "awaiting_answer", questionCount: 3 });
    expect(st?.targetUrl).toBe(hd.htmlUrl);
    expect(successStatuses(h)).toHaveLength(0);
  });

  it("ワークフローを変える差分 → マーカーに wf=1、ヘッダーに注意書き", async () => {
    const h = setup({ diff: "workflow-change" });
    await openQuiz(h);
    const hd = header(h);
    expect(leadMarker(hd.body)?.fields.wf).toBe("1");
    expect(hd.body).toContain("注意: このPRはワークフローを変更しています");
  });

  it("カードの投稿が途中で失敗 → pending のまま。再実行で足りないカードだけ足す", async () => {
    const h = setup();
    h.llm.replyJson(modelOutputFixture("valid"));
    // 1つ目の createComment（ヘッダー）と2つ目（問1）は通し、3つ目（問2）で失敗させる
    const orig = h.gh.createComment.bind(h.gh);
    let n = 0;
    h.gh.createComment = async (pr, body) => {
      n++;
      if (n === 3) throw httpError(502, "bad gateway");
      return orig(pr, body);
    };
    const r1 = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r1.exitCode).toBe(1);
    expect(h.gh.latestStatus(HEAD)?.update.state).toBe("pending");
    expect(h.gh.botComments(PR).some((c) => c.body.includes("code=internal"))).toBe(true);
    h.gh.createComment = orig;

    const r2 = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r2.outcome).toBe("cards_added");
    expect(h.llm.callCount).toBe(1); // 作り直さない
    const cards = h.gh.botComments(PR).filter((c) => leadMarker(c.body)?.kind === "card");
    expect(cards.map((c) => leadMarker(c.body)?.fields.n).sort()).toEqual(["1", "2", "3"]);
    expect(header(h).body).toContain(`[問2](${card(h, 2).htmlUrl})`);
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "pending", reason: "awaiting_answer", questionCount: 3 });
  });

  it("同じSHAの再実行 → 二重投稿しない", async () => {
    const h = setup();
    await openQuiz(h);
    const before = h.gh.botComments(PR).length;
    const r = await runPullRequestFlow(h.ctx, prEvent("reopened"));
    expect(r.outcome).toBe("already_posted");
    expect(h.gh.botComments(PR)).toHaveLength(before);
    expect(h.llm.callCount).toBe(1);
  });

  it("synchronize → 古いヘッダーとカードが superseded、暗号ブロックとチェック欄が消える、新SHAに pending", async () => {
    const h = setup();
    await openQuiz(h);
    const oldHeader = header(h);
    const oldCard = card(h, 1);
    h.gh.pulls.get(PR)!.headSha = HEAD2;
    h.llm.replyJson(modelOutputFixture("valid"));
    const r = await runPullRequestFlow(h.ctx, prEvent("synchronize", HEAD2));
    expect(r.outcome).toBe("quiz_posted");

    const oh = h.gh.findComment(oldHeader.id)!;
    expect(leadMarker(oh.body)?.kind).toBe("quiz-superseded");
    expect(oh.body).not.toContain("pr-quiz:store");
    expect(oh.body).toContain("commit `def5678`");
    const oc = h.gh.findComment(oldCard.id)!;
    expect(leadMarker(oc.body)?.kind).toBe("card-superseded");
    expect(oc.body).not.toMatch(/- \[[ xX]\]/);
    expect(header(h, HEAD2)).toBeDefined();
    expect(h.gh.latestStatus(HEAD2)?.update.state).toBe("pending");
  });

  it("ドラフト → pending（draft）、LLM 0回", async () => {
    const h = setup();
    h.gh.pulls.get(PR)!.draft = true;
    const r = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r.outcome).toBe("draft");
    expect(h.llm.callCount).toBe(0);
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "pending", reason: "draft" });
  });

  it("説明対象なし → success（no_meaningful_change）、LLM 0回", async () => {
    const h = setup({ diff: "lock-only" });
    const r = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r.outcome).toBe("no_meaningful_change");
    expect(h.llm.callCount).toBe(0);
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "success", reason: "no_meaningful_change" });
  });

  it("他のラベルの labeled → 何もしない", async () => {
    const h = setup();
    const r = await runPullRequestFlow(h.ctx, prEvent("labeled", HEAD, { label: { name: "bug" } }));
    expect(r.outcome).toBe("ignored_label");
    expect(h.gh.calls).toHaveLength(0);
  });

  it("quiz-skip（オーナー）→ success + skip コメント、LLM 0回", async () => {
    const h = setup();
    h.gh.pulls.get(PR)!.labels = ["quiz-skip"];
    h.gh.addLabelEvent(PR, { label: "quiz-skip", actor: "alice", actorType: "User", event: "labeled", createdAt: "2026-12-10T03:00:00Z" });
    const r = await runPullRequestFlow(h.ctx, prEvent("labeled", HEAD, { label: { name: "quiz-skip" } }));
    expect(r.outcome).toBe("owner_skip");
    expect(h.llm.callCount).toBe(0);
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "success", reason: "owner_skip", actor: "alice" });
    const skip = h.gh.botComments(PR).find((c) => leadMarker(c.body)?.kind === "skip");
    expect(skip?.body).toContain("リポジトリのオーナー（alice）");
    // 2回目でもコメントは1つ
    await runPullRequestFlow(h.ctx, prEvent("synchronize"));
    expect(h.gh.botComments(PR).filter((c) => leadMarker(c.body)?.kind === "skip")).toHaveLength(1);
  });

  it("quiz-skip（他人）→ 注意を1回 + 通常出題", async () => {
    const h = setup();
    h.gh.pulls.get(PR)!.labels = ["quiz-skip"];
    h.gh.addLabelEvent(PR, { label: "quiz-skip", actor: "bob", actorType: "User", event: "labeled", createdAt: "2026-12-10T03:00:00Z" });
    h.llm.replyJson(modelOutputFixture("valid"));
    const r = await runPullRequestFlow(h.ctx, prEvent("labeled", HEAD, { label: { name: "quiz-skip" } }));
    expect(r.outcome).toBe("quiz_posted");
    const denied = h.gh.botComments(PR).filter((c) => leadMarker(c.body)?.kind === "skip-denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]?.body).toContain("付けた人: bob");
    expect(successStatuses(h)).toHaveLength(0);
    await runPullRequestFlow(h.ctx, prEvent("synchronize"));
    expect(h.gh.botComments(PR).filter((c) => leadMarker(c.body)?.kind === "skip-denied")).toHaveLength(1);
  });

  it("quiz-skip が外れた（unlabeled）→ 今のSHAのクイズがあれば pending を貼り直す", async () => {
    const h = setup();
    await openQuiz(h);
    const r = await runPullRequestFlow(h.ctx, prEvent("unlabeled", HEAD, { label: { name: "quiz-skip" } }));
    expect(r.outcome).toBe("already_posted");
    expect(h.gh.latestStatus(HEAD)?.update.state).toBe("pending");
  });

  it("出題で429 → レート制限コメント、pending、exit 2、success 無し。その後成功 → resolved", async () => {
    const h = setup();
    h.llm.replyError(new RateLimitError("429", { daily: false, attempts: 4 }));
    const r = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r.exitCode).toBe(2);
    const rl = h.gh.botComments(PR).filter((c) => leadMarker(c.body)?.kind === "ratelimit");
    expect(rl).toHaveLength(1);
    expect(rl[0]?.body).toContain(`<!-- pr-quiz:ratelimit v=1 phase=generate sha=${HEAD} state=open -->`);
    expect(rl[0]?.body).toContain("4回、間をあけて再試行しましたが通りませんでした");
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "pending", reason: "rate_limited" });

    // もう一度 429 → 同じコメントを更新（増えない）
    h.llm.replyError(new RateLimitError("429", { daily: true, attempts: 1 }));
    await runPullRequestFlow(h.ctx, prEvent("opened"));
    const rl2 = h.gh.botComments(PR).filter((c) => leadMarker(c.body)?.kind === "ratelimit");
    expect(rl2).toHaveLength(1);
    expect(rl2[0]?.body).toContain("1日の無料枠の上限に達しました");

    await openQuiz(h);
    const resolved = h.gh.findComment(rl[0]!.id)!;
    expect(resolved.body).toContain("state=resolved");
    expect(resolved.body).toContain("Gemini API のレート制限（解消しました）");
    expect(successStatuses(h)).toHaveLength(0);
  });

  it("出題で llm_error（503 x4）→ エラーコメント。その後の再実行で出題に成功 → 解消に書き換える（#6）", async () => {
    const h = setup();
    h.llm.replyError(new LlmError("gemini: HTTP 503", { httpStatus: 503 }));
    const r = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r).toEqual({ exitCode: 1, outcome: "error:llm_error" });
    const errs = h.gh.botComments(PR).filter((c) => leadMarker(c.body)?.kind === "error");
    expect(errs).toHaveLength(1);
    expect(errs[0]?.body).toContain("HTTP 503");
    expect(errs[0]?.body).toContain("**pending のまま**");

    await openQuiz(h);
    const resolved = h.gh.findComment(errs[0]!.id)!;
    expect(leadMarker(resolved.body)).toEqual({
      kind: "error",
      fields: { phase: "generate", sha: HEAD, code: "llm_error", state: "resolved" },
    });
    expect(resolved.body).toContain("## pr-quiz を実行できませんでした（解消しました）");
    expect(resolved.body).toContain("その後の再実行で処理できました。");
    expect(resolved.body).not.toContain("pending のまま");
    expect(resolved.body).not.toContain("Re-run jobs");
    expect(h.gh.botComments(PR).filter((c) => leadMarker(c.body)?.kind === "error")).toHaveLength(1);
    expect(successStatuses(h)).toHaveLength(0);
  });

  it("llm_error 以外のエラーコメントは、出題に成功しても書き換えない", async () => {
    const h = setup();
    h.gh.failNext("getDiff", new Error("boom"));
    await runPullRequestFlow(h.ctx, prEvent("opened"));
    const internal = h.gh.botComments(PR).find((c) => leadMarker(c.body)?.fields.code === "internal")!;
    const before = internal.body;
    await openQuiz(h);
    expect(h.gh.findComment(internal.id)!.body).toBe(before);
  });

  it("シークレット未設定 → エラーコメント、pending、exit 1、LLM 0回", async () => {
    const h = setup({ noLlm: true });
    const r = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r).toEqual({ exitCode: 1, outcome: "error:missing_secret" });
    const err = h.gh.botComments(PR).find((c) => leadMarker(c.body)?.kind === "error");
    expect(err?.body).toContain("`GEMINI_API_KEY` が設定されていません");
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "pending", reason: "error" });

    const h2 = setup({ storeKey: undefined });
    await runPullRequestFlow(h2.ctx, prEvent("opened"));
    expect(h2.gh.botComments(PR)[0]?.body).toContain("`QUIZ_STORE_KEY` が設定されていません");
    expect(h2.llm.callCount).toBe(0);

    const h3 = setup({ storeKey: Buffer.alloc(16, 1).toString("base64") });
    await runPullRequestFlow(h3.ctx, prEvent("opened"));
    expect(h3.gh.botComments(PR)[0]?.body).toContain("`QUIZ_STORE_KEY` の形式が正しくありません");
  });

  it("検証に落ちた・LLMエラー → エラーコメント（固定文言）、pending、exit 1", async () => {
    const h = setup({
      ab: {
        generateQuiz: async () => {
          throw new QuizValidationError("bad", ["ヒントに正解の文が入っている"]);
        },
      },
    });
    const r = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r.outcome).toBe("error:invalid_quiz");
    const body = h.gh.botComments(PR)[0]!.body;
    expect(body).toContain("問題の自動チェックに2回落ちました");
    expect(body).not.toContain("ヒントに正解の文");

    const h2 = setup();
    h2.llm.replyError(new LlmError("gemini: HTTP 400", { httpStatus: 400 }));
    const r2 = await runPullRequestFlow(h2.ctx, prEvent("opened"));
    expect(r2.outcome).toBe("error:llm_error");
    expect(h2.gh.botComments(PR)[0]!.body).toContain("HTTP 400");
  });

  it("予期しない例外 → エラーコメント（例外文は出さない）、pending、exit 1", async () => {
    const h = setup();
    h.gh.failNext("getDiff", new Error("SECRET-ish stack trace text"));
    const r = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r).toEqual({ exitCode: 1, outcome: "error:internal" });
    const body = h.gh.botComments(PR)[0]!.body;
    expect(body).toContain("code=internal");
    expect(body).not.toContain("SECRET-ish");
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "pending", reason: "error" });
    expect(successStatuses(h)).toHaveLength(0);
  });

  it("漏えいガード: カードの描画にルーブリック文が混ざる → 投稿しない、leak_guard、pending", async () => {
    const leaky = (quiz.questions[2] as { rubric: Array<{ text: string }> }).rubric[0]!.text;
    const base = setup().ab;
    const h = setup({
      ab: {
        renderCardQuestion: (q, total, checked) => `${base.renderCardQuestion(q, total, checked)}\n\n${leaky}`,
      },
    });
    const r = await openQuiz(h);
    expect(r.outcome).toBe("error:leak_guard");
    const bodies = h.gh.botComments(PR).map((c) => c.body);
    expect(bodies).toHaveLength(1); // エラーコメントだけ。ヘッダーもカードも投稿していない
    expect(bodies[0]).toContain("code=leak_guard");
    expect(bodies[0]).not.toContain(leaky);
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "pending", reason: "error" });
  });

  it("出題中に head が進んだ → 投稿しない", async () => {
    const h = setup();
    h.llm.replyWith(() => {
      h.gh.pulls.get(PR)!.headSha = HEAD2;
      return modelOutputFixture("valid");
    });
    const r = await runPullRequestFlow(h.ctx, prEvent("opened"));
    expect(r.outcome).toBe("stale");
    expect(h.gh.botComments(PR)).toHaveLength(0);
  });

  it("フォーク（pull_request）→ 書き込み0回、LLM 0回、::error の文言とサマリー、exit 1", async () => {
    const h = setup();
    const ev = eventFixture<PullRequestEvent>("pull_request-fork-opened");
    const r = await runPullRequestFlow(h.ctx, ev);
    expect(r).toEqual({ exitCode: 1, outcome: "fork" });
    expect(h.gh.writeCount).toBe(0);
    expect(h.gh.calls).toHaveLength(0);
    expect(h.llm.callCount).toBe(0);
    expect(h.io.errors).toEqual([
      { title: "pr-quiz", message: "フォークからのPRにはシークレットが渡らないため、クイズを実行できません。" },
    ]);
    expect(h.io.summaries.join("\n")).toContain("フォークからのPRにはシークレットが渡らないため、クイズを実行できません。");
  });

  it("state は初期値（attempt=0）で、暗号ブロックは復号できる", async () => {
    const h = setup();
    await openQuiz(h);
    expect(readState(header(h).body)).toEqual({ attempt: 0, lastDigest: null, fails: {}, freeCache: [], passed: false });
  });
});
