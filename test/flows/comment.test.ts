import { describe, expect, it } from "vitest";
import { runCommentFlow } from "../../src/flows/comment.js";
import { runPullRequestFlow } from "../../src/flows/pull-request.js";
import { leadMarker, readState, withoutStoreMarker } from "../../src/github/markers.js";
import { LlmError, RateLimitError } from "../../src/shared/errors.js";
import { findLeak, secretsOf } from "../../src/shared/leak.js";
import { BOT_LOGIN } from "../fakes/fake-github.js";
import { commentFixture, eventFixture, modelOutputFixture, secretQuizFixture } from "../fixtures/index.js";
import {
  card,
  cardEditEvent,
  check,
  commentEvent,
  GRADE_FAIL,
  GRADE_PASS,
  header,
  HEAD,
  HEAD2,
  openQuiz,
  PR,
  prEvent,
  resultOf,
  say,
  setup,
  withChecks,
  type Harness,
} from "./harness.js";
import type { IssueCommentEvent } from "../../src/flows/comment.js";

const quiz = secretQuizFixture();
const q1 = quiz.questions[0]!;
const q2 = quiz.questions[1]!;
const q3 = quiz.questions[2]!;

async function ready(opts: Parameters<typeof setup>[0] = {}): Promise<Harness> {
  const h = setup(opts);
  await openQuiz(h);
  h.llm.calls.length = 0;
  return h;
}

function progress(h: Harness): string {
  const b = header(h).body;
  return b.slice(b.indexOf("**進み具合**"), b.indexOf("<details>"));
}

function noSecretsAnywhere(h: Harness) {
  for (const c of h.gh.botComments(PR)) {
    const kind = leadMarker(c.body)?.kind;
    if (kind === "card") {
      // カードの結果欄は外した問のヒントを含みうるので、ヒント以外（ルーブリック）だけを見る
      const rubric = (q3 as { rubric: Array<{ text: string }> }).rubric.map((r) => r.text);
      expect(findLeak(c.body, rubric)).toBeNull();
      expect(findLeak(resultOf(c.body), q1.kind === "choice" ? q1.choices.map((x) => x.text) : [])).toBeNull();
    } else {
      expect(findLeak(withoutStoreMarker(c.body), secretsOf(quiz, { includeChoiceTexts: true }))).toBeNull();
    }
  }
  expect(findLeak(h.logger.text(), secretsOf(quiz, { includeChoiceTexts: true }))).toBeNull();
}

describe("comment flow: カードで答える", () => {
  it("問1だけチェック → 採点しない、カード1が回答済み、進み具合、Status 回答待ち、LLM 0回", async () => {
    const h = await ready();
    const r = await check(h, 1, ["C"]);
    expect(r.outcome).toBe("incomplete");
    expect(h.llm.callCount).toBe(0);
    expect(resultOf(card(h, 1).body)).toBe("**状態**: 回答済み（全問そろうと採点します）");
    expect(resultOf(card(h, 2).body)).toBe("**状態**: 未回答");
    expect(progress(h)).toMatch(/\[問1\]\([^)]*\): 回答済み/);
    expect(progress(h)).toMatch(/\[問2\]\([^)]*\): 未回答/);
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "pending", reason: "partially_answered" });
    // チェック欄はそのまま
    expect(card(h, 1).body).toContain("- [x] C. ");
  });

  it("全問そろう（チェック + 問3:）→ 1回だけ採点。同じ答えにもう一度イベント → 採点しない", async () => {
    const h = await ready();
    await check(h, 1, ["C"]);
    await check(h, 2, ["A"]);
    h.llm.replyJson(GRADE_PASS);
    const { result } = await say(h, commentFixture("answer-prefix"));
    expect(result.outcome).toBe("passed");
    expect(h.llm.callCount).toBe(1);
    // 合格: headSha に success + 合格コメント
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "success", reason: "passed" });
    const pass = h.gh.botComments(PR).filter((c) => leadMarker(c.body)?.kind === "pass");
    expect(pass).toHaveLength(1);
    expect(pass[0]?.body).toContain(`<!-- pr-quiz:pass v=1 quiz=9f2c1a7e4b3d4e00 sha=${HEAD} -->`);
    for (const n of [1, 2, 3]) expect(resultOf(card(h, n).body)).toBe("**結果**: 正解です（1回目の採点）");
    expect(readState(header(h).body).passed).toBe(true);
    noSecretsAnywhere(h);

    // 合格後にチェックを付け替える → 採点しない、success のまま
    const r2 = await check(h, 1, ["A"]);
    expect(r2.outcome).toBe("already_passed");
    expect(h.llm.callCount).toBe(1);
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "success", reason: "passed" });
  });

  it("合格後でも、権限の無い人のチェックは書き戻す（採点はしない）", async () => {
    const h = await ready();
    await check(h, 1, ["C"]);
    await check(h, 2, ["A"]);
    h.llm.replyJson(GRADE_PASS);
    await say(h, commentFixture("answer-prefix"));
    const c = card(h, 2);
    const from = h.gh.humanEdit(c.id, withChecks(c.body, ["B"]), "bob");
    const r = await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c.id)!, from, "bob"));
    expect(r.outcome).toBe("already_passed");
    expect(card(h, 2).body).toContain("- [x] A. ");
    expect(card(h, 2).body).not.toContain("- [x] B. ");
    expect(h.llm.callCount).toBe(1);
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "success", reason: "passed" });
  });

  it("記述カードの本文が書き換えられた → 正規の本文に戻す（記述の答えには影響しない）", async () => {
    const h = await ready();
    const c = card(h, 3);
    const original = c.body;
    const from = h.gh.humanEdit(c.id, c.body.replace("何が変わりますか", "何も変わりませんよね"), "bob");
    await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c.id)!, from, "bob"));
    expect(card(h, 3).body).toBe(original);
  });

  it("同じ答えの組は2回採点しない（付け直し）", async () => {
    const h = await ready();
    await check(h, 1, ["A"]); // 不正解
    await check(h, 2, ["A"]);
    h.llm.replyJson(GRADE_PASS);
    await say(h, commentFixture("answer-prefix"));
    expect(h.llm.callCount).toBe(1);
    const statusCount = h.gh.statuses.length;
    // 同じ A にもう一度チェックし直す（イベントだけ来る）
    const r = await check(h, 1, ["A"]);
    expect(r.outcome).toBe("already_graded");
    expect(h.llm.callCount).toBe(1);
    expect(readState(header(h).body).attempt).toBe(1);
    expect(h.gh.statuses.length).toBeGreaterThanOrEqual(statusCount);
  });

  it("不正解 → 外した問だけ弱いヒント。付け直して再びそろう → 再採点、2回目に外した問はやや強いヒント。正解 → success", async () => {
    const h = await ready();
    await check(h, 1, ["A"]); // 不正解（正解は C）
    await check(h, 2, ["A"]);
    h.llm.replyJson(GRADE_PASS);
    const r1 = await say(h, commentFixture("answer-prefix"));
    expect(r1.result.outcome).toBe("failed_attempt");
    const c1 = resultOf(card(h, 1).body);
    expect(c1).toContain("まだ正解ではありません（1回目の採点）");
    expect(c1).toContain(`ヒント（弱）: ${q1.hints.weak}`);
    expect(c1).not.toContain(q1.hints.stronger);
    expect(c1).toContain("`src/api/books.ts`");
    expect(resultOf(card(h, 2).body)).toBe("**結果**: 正解です（1回目の採点）");
    expect(resultOf(card(h, 3).body)).toBe("**結果**: 正解です（1回目の採点）");
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "pending", reason: "failed_attempt" });
    expect(progress(h)).toMatch(/問1\]\([^)]*\): 要見直し/);
    expect(readState(header(h).body)).toMatchObject({ attempt: 1, fails: { 1: 1 }, passed: false });
    noSecretsAnywhere(h);

    // 付け直してまた外す → 2回目 → やや強いヒント。記述は freeCache で LLM を呼ばない
    const r2 = await check(h, 1, ["B"]);
    expect(r2.outcome).toBe("failed_attempt");
    expect(h.llm.callCount).toBe(1);
    const c1b = resultOf(card(h, 1).body);
    expect(c1b).toContain("（2回目の採点）");
    expect(c1b).toContain(`ヒント（やや強い）: ${q1.hints.stronger}`);
    expect(readState(header(h).body)).toMatchObject({ attempt: 2, fails: { 1: 2 } });

    const r3 = await check(h, 1, ["C"]);
    expect(r3.outcome).toBe("passed");
    expect(h.llm.callCount).toBe(1);
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "success", reason: "passed" });
    noSecretsAnywhere(h);
  });

  it("答えを外して同じ組に戻した → 採点しないが、前回の結果欄（ヒント）を出し直す", async () => {
    const h = await ready();
    await check(h, 1, ["A"]);
    await check(h, 2, ["A"]);
    h.llm.replyJson(GRADE_PASS);
    await say(h, commentFixture("answer-prefix"));
    // 問1のチェックを外す（そろっていない → 回答状況に戻る）
    await check(h, 1, []);
    expect(resultOf(card(h, 1).body)).toBe("**状態**: 未回答");
    // 元の A に戻す → 同じ答えの組。LLM は呼ばない。ヒントが戻る
    const r = await check(h, 1, ["A"]);
    expect(r.outcome).toBe("already_graded");
    expect(h.llm.callCount).toBe(1);
    expect(resultOf(card(h, 1).body)).toContain(`ヒント（弱）: ${q1.hints.weak}`);
    expect(readState(header(h).body)).toMatchObject({ attempt: 1, fails: { 1: 1 } });
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "pending", reason: "failed_attempt" });
  });

  it("不合格のあとチェックを付け替える途中（2つ → 0個）→ 他の問の採点結果（ヒント・足りない観点・正解）を消さない（#2）", async () => {
    const h = await ready();
    await check(h, 1, ["A"]); // 不正解
    await check(h, 2, ["A"]); // 正解
    h.llm.replyJson(GRADE_FAIL);
    const first = await say(h, "問3: よくわからない");
    expect(first.result.outcome).toBe("failed_attempt");
    const graded3 = resultOf(card(h, 3).body);
    expect(graded3).toContain("足りない観点");
    expect(graded3).toContain(`ヒント（弱）: ${q3.hints.weak}`);
    const graded2 = resultOf(card(h, 2).body);
    expect(graded2).toBe("**結果**: 正解です（1回目の採点）");

    // 問1を付け替える途中で一時的に2つチェック（multiple_checked）→ そろっていない
    const r1 = await check(h, 1, ["A", "C"]);
    expect(r1.outcome).toBe("incomplete");
    expect(resultOf(card(h, 1).body)).toContain("チェックは1つだけにしてください");
    expect(resultOf(card(h, 2).body)).toBe(graded2);
    expect(resultOf(card(h, 3).body)).toBe(graded3);

    // さらに一時的に0個（未回答）
    const r2 = await check(h, 1, []);
    expect(r2.outcome).toBe("incomplete");
    expect(resultOf(card(h, 1).body)).toBe("**状態**: 未回答");
    expect(resultOf(card(h, 2).body)).toBe(graded2);
    expect(resultOf(card(h, 3).body)).toBe(graded3);

    // 元の答えに戻す → 同じ答えの組。LLM は呼ばない。記述の「足りない観点」も残っている
    const r3 = await check(h, 1, ["A"]);
    expect(r3.outcome).toBe("already_graded");
    expect(h.llm.callCount).toBe(1);
    expect(resultOf(card(h, 1).body)).toContain(`ヒント（弱）: ${q1.hints.weak}`);
    expect(resultOf(card(h, 2).body)).toBe(graded2);
    expect(resultOf(card(h, 3).body)).toBe(graded3);
    noSecretsAnywhere(h);
  });

  it("不合格のあと、そろっていない間に付け替えたカード自身は「回答済み」になる。ほかの採点済みのカードは残す（#2）", async () => {
    const h = await ready();
    await check(h, 1, ["A"]);
    await check(h, 2, ["A"]);
    h.llm.replyJson(GRADE_FAIL);
    await say(h, "問3: よくわからない");
    const graded3 = resultOf(card(h, 3).body);
    // 問2を外す → 問2だけ未回答
    await check(h, 2, []);
    expect(resultOf(card(h, 2).body)).toBe("**状態**: 未回答");
    // 問2が未回答のまま、問1を A → B に付け替える（1つだけチェック）→ 問1は前回の結果ではなく「回答済み」
    const r = await check(h, 1, ["B"]);
    expect(r.outcome).toBe("incomplete");
    expect(h.llm.callCount).toBe(1);
    expect(resultOf(card(h, 1).body)).toBe("**状態**: 回答済み（全問そろうと採点します）");
    expect(resultOf(card(h, 3).body)).toBe(graded3);
  });

  it("チェック2つ → その問は未回答 + 形式エラー、ほかがそろっていても採点しない", async () => {
    const h = await ready();
    await check(h, 2, ["A"]);
    await say(h, commentFixture("answer-prefix"));
    const r = await check(h, 1, ["A", "C"]);
    expect(r.outcome).toBe("incomplete");
    expect(h.llm.callCount).toBe(0);
    expect(resultOf(card(h, 1).body)).toContain("チェックは1つだけにしてください");
    expect(progress(h)).toMatch(/問1\]\([^)]*\): 形式エラー/);
  });

  it("sender が PR作者でもオーナーでもない（write のある別の人）→ changes.body.from に書き戻し、お知らせ、採点しない", async () => {
    const h = await ready();
    const c = card(h, 1);
    const original = c.body;
    const from = h.gh.humanEdit(c.id, withChecks(c.body, ["C"]), "bob");
    const r = await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c.id)!, from, "bob"));
    expect(r.outcome).toBe("unauthorized_card_restored"); // 書き戻しだけをして終わる（他のカード・Status には触れない）
    const now = card(h, 1).body;
    expect(now).not.toContain("- [x]");
    expect(resultOf(now)).toBe("**状態**: 回答できるのはPR作者かリポジトリのオーナーだけです（編集した人: bob）");
    // 結果欄の外は元のまま
    expect(now.slice(0, now.indexOf("<!-- pr-quiz:result -->"))).toBe(original.slice(0, original.indexOf("<!-- pr-quiz:result -->")));
    expect(h.llm.callCount).toBe(0);
  });

  it("fixture: 別の人のチェック（issue_comment-card-checked-by-other）→ 書き戻し", async () => {
    const h = await ready();
    const c = card(h, 1);
    const ev = eventFixture<IssueCommentEvent>("issue_comment-card-checked-by-other");
    ev.comment.id = c.id;
    // 今の本文も bob のチェックが入った状態にする
    const from = h.gh.humanEdit(c.id, withChecks(c.body, ["C"]), "bob");
    ev.changes = { body: { from } };
    const r = await runCommentFlow(h.ctx, ev);
    expect(r.outcome).toBe("unauthorized_card_restored");
    expect(card(h, 1).body).not.toContain("- [x]");
    expect(resultOf(card(h, 1).body)).toContain("編集した人: bob");
  });

  it("取り消された run の書き戻し漏れ: 最後の編集者が回答者でなければ、別のイベントでも正規の本文に戻す", async () => {
    const h = await ready();
    const c = card(h, 1);
    h.gh.humanEdit(c.id, withChecks(c.body, ["C"]), "bob"); // この run は取り消された想定（イベントを処理しない）
    await check(h, 2, ["A"]);
    expect(card(h, 1).body).not.toContain("- [x]");
    expect(resultOf(card(h, 1).body)).toContain("編集した人: bob");
  });

  it("チェック以外の文が書き換えられた → 正規の本文に戻し、その問は未回答", async () => {
    const h = await ready();
    const c = card(h, 1);
    const tampered = withChecks(c.body, ["C"]).replace("C. ", "C. （書き換えた）");
    const from = h.gh.humanEdit(c.id, tampered, "alice");
    const r = await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c.id)!, from, "alice"));
    expect(r.outcome).toBe("incomplete");
    const now = card(h, 1).body;
    expect(now).not.toContain("（書き換えた）");
    expect(now).not.toContain("- [x]");
    expect(resultOf(now)).toBe("**状態**: カードの本文が変更されたため、この問の回答をリセットしました");
  });

  it("イベントの本文と、取り直した今の本文が違う → 今の本文を使う", async () => {
    const h = await ready();
    await check(h, 2, ["A"]);
    await say(h, commentFixture("answer-prefix"));
    const c = card(h, 1);
    // A にチェック（このイベントを処理する）→ その直後に C へ付け替え（イベントはまだ来ていない）
    const from = h.gh.humanEdit(c.id, withChecks(c.body, ["A"]), "alice");
    const ev = cardEditEvent(h.gh.findComment(c.id)!, from, "alice");
    expect(ev.comment.body).toContain("- [x] A. ");
    h.gh.humanEdit(c.id, withChecks(h.gh.findComment(c.id)!.body, ["C"]), "alice");
    h.llm.replyJson(GRADE_PASS);
    const r = await runCommentFlow(h.ctx, ev);
    // イベントの本文（A = 不正解）ではなく、今の本文（C = 正解）で採点される
    expect(r.outcome).toBe("passed");
    expect(resultOf(card(h, 1).body)).toBe("**結果**: 正解です（1回目の採点）");
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "success", reason: "passed" });
  });

  it("ヘッダーやボットの別コメントの edited、superseded カードの edited → 何もしない", async () => {
    const h = await ready();
    const hd = header(h);
    const writes = h.gh.writeCount;
    const r1 = await runCommentFlow(h.ctx, cardEditEvent(hd, hd.body, "alice"));
    expect(r1.outcome).toBe("not_card");
    // 新しい push で superseded に
    h.gh.pulls.get(PR)!.headSha = HEAD2;
    h.llm.replyJson(modelOutputFixture("valid"));
    await runPullRequestFlow(h.ctx, prEvent("synchronize", HEAD2));
    const old = h.gh.findComment(card(h, 1, HEAD2).id - 4)!; // 古いカード1
    expect(leadMarker(old.body)?.kind).toBe("card-superseded");
    const w2 = h.gh.writeCount;
    const r2 = await runCommentFlow(h.ctx, cardEditEvent(old, old.body, "alice"));
    expect(r2.outcome).toBe("not_card");
    expect(h.gh.writeCount).toBe(w2);
    expect(writes).toBeLessThan(w2);
  });

  it("結果欄を書き換える間に、チェック欄が変わらない（取り直した本文のチェック欄が残る）", async () => {
    const h = await ready();
    await check(h, 1, ["C"]);
    // 2 をチェックした run の最中に（取り直す前に）、人が 1 を B に付け替えた
    const c2 = card(h, 2);
    const from = h.gh.humanEdit(c2.id, withChecks(c2.body, ["A"]), "alice");
    const c1 = card(h, 1);
    const origGet = h.gh.getComment.bind(h.gh);
    let swapped = false;
    h.gh.getComment = async (id) => {
      if (id === c1.id && !swapped) {
        swapped = true;
        h.gh.humanEdit(c1.id, withChecks(card(h, 1).body, ["B"]), "alice");
      }
      return origGet(id);
    };
    await runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c2.id)!, from, "alice"));
    h.gh.getComment = origGet;
    expect(card(h, 1).body).toContain("- [x] B. ");
    expect(card(h, 1).body).not.toContain("- [x] C. ");
  });
});

describe("comment flow: 記述", () => {
  it("カードの引用で答える", async () => {
    const h = await ready();
    await check(h, 1, ["C"]);
    await check(h, 2, ["A"]);
    h.llm.replyJson(GRADE_PASS);
    const { result } = await say(h, commentFixture("answer-quote"));
    expect(result.outcome).toBe("passed");
    expect(h.gh.reactions).toHaveLength(1);
  });

  it("2回投稿 → 新しい方を使う / 自分のコメントを編集 → 編集後の本文", async () => {
    const h = await ready();
    await check(h, 1, ["C"]);
    await check(h, 2, ["A"]);
    h.llm.replyJson(GRADE_FAIL);
    const first = await say(h, "問3: よくわからない");
    expect(first.result.outcome).toBe("failed_attempt");
    expect(resultOf(card(h, 3).body)).toContain("足りない観点");
    expect(resultOf(card(h, 3).body)).toContain(`ヒント（弱）: ${q3.hints.weak}`);
    h.llm.replyWith((req) => {
      expect(req.temperature).toBe(0);
      return GRADE_PASS;
    });
    const second = await say(h, commentFixture("answer-prefix"));
    expect(second.result.outcome).toBe("passed");
    expect(h.llm.callCount).toBe(2);
  });

  it("自分のコメントを編集 → 編集後の本文で採点", async () => {
    const h = await ready();
    await check(h, 1, ["C"]);
    await check(h, 2, ["A"]);
    h.llm.replyJson(GRADE_FAIL);
    const { comment } = await say(h, "問3: よくわからない");
    h.gh.humanEdit(comment.id, commentFixture("answer-prefix"), "alice");
    h.llm.replyJson(GRADE_PASS);
    const r = await runCommentFlow(h.ctx, commentEvent(h.gh.findComment(comment.id)!, "edited"));
    expect(r.outcome).toBe("passed");
  });

  it("選択肢の問に 問1: → ヘッダーのお知らせ、答えにしない", async () => {
    const h = await ready();
    const { result } = await say(h, "問1: C");
    expect(result.outcome).toBe("incomplete");
    expect(header(h).body).toContain("問1 は選択肢です。カードのチェックで答えてください");
    expect(resultOf(card(h, 1).body)).toBe("**状態**: 未回答");
    expect(h.llm.callCount).toBe(0);
  });

  it("普通の会話 → 何もしない（返信もしない）", async () => {
    const h = await ready();
    const writes = h.gh.writeCount;
    const { result } = await say(h, "この問題、ちょっと難しいですね");
    expect(result.outcome).toBe("not_answer");
    expect(h.gh.writeCount).toBe(writes);
  });

  it("記述が空 → カードに「答えが空です」、採点しない", async () => {
    const h = await ready();
    await check(h, 1, ["C"]);
    await check(h, 2, ["A"]);
    const { result } = await say(h, "問3:   ");
    expect(result.outcome).toBe("incomplete");
    expect(resultOf(card(h, 3).body)).toContain("答えが空です");
  });
});

describe("comment flow: フォールバック `## 回答`", () => {
  it("正解 → success、カードの結果欄に「`## 回答` コメントの答えで採点」、カードのチェック欄は変えない", async () => {
    const h = await ready();
    const before1 = card(h, 1).body;
    h.llm.replyJson(GRADE_PASS);
    const { result, comment } = await say(h, commentFixture("answer-fallback"));
    expect(result.outcome).toBe("passed");
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "success", reason: "passed" });
    const now1 = card(h, 1).body;
    expect(resultOf(now1)).toContain("`## 回答` コメント");
    expect(resultOf(now1)).toContain(String(comment.id));
    expect(now1.slice(0, now1.indexOf("<!-- pr-quiz:result -->"))).toBe(before1.slice(0, before1.indexOf("<!-- pr-quiz:result -->")));
  });

  it("fixture のイベント（issue_comment-created-fallback）でも合格", async () => {
    const h = await ready();
    const c = h.gh.seedComment({ pr: PR, body: commentFixture("answer-fallback"), userLogin: "alice" });
    const ev = eventFixture<IssueCommentEvent>("issue_comment-created-fallback");
    ev.comment.id = c.id;
    h.llm.replyJson(GRADE_PASS);
    expect((await runCommentFlow(h.ctx, ev)).outcome).toBe("passed");
  });

  it("`## 回答` があっても、カードのイベントではカードと記述のコメントだけを使う（混ぜない）", async () => {
    const h = await ready();
    await say(h, commentFixture("answer-fallback").replace("1. C", "1. A")); // フォールバックで不合格の組
    h.llm.calls.length = 0;
    const r = await check(h, 1, ["C"]);
    // カードの経路: 問2 のチェックも記述のコメントも無いので、そろっていない
    expect(r.outcome).toBe("incomplete");
    expect(h.llm.callCount).toBe(0);
  });

  it("形式エラー → parse-error コメント、回数に数えない", async () => {
    const h = await ready();
    const { result } = await say(h, "## 回答\n1. E\n3. なにか");
    expect(result.outcome).toBe("parse_error");
    const pe = h.gh.botComments(PR).filter((c) => leadMarker(c.body)?.kind === "parse-error");
    expect(pe).toHaveLength(1);
    expect(pe[0]?.body).toContain("## 回答を読み取れませんでした");
    expect(readState(header(h).body).attempt).toBe(0);
    // もう一度形式エラー → 同じコメントを更新
    await say(h, "## 回答\n1. Z");
    expect(h.gh.botComments(PR).filter((c) => leadMarker(c.body)?.kind === "parse-error")).toHaveLength(1);
  });

  it("今の head SHA のヘッダーが無い `## 回答` → no_quiz のエラーコメント", async () => {
    const h = setup();
    const { result } = await say(h, commentFixture("answer-fallback"));
    expect(result.outcome).toBe("no_quiz");
    const err = h.gh.botComments(PR).find((c) => leadMarker(c.body)?.kind === "error");
    expect(err?.body).toContain("code=no_quiz");
  });
});

describe("comment flow: 誰の回答か・ループ防止", () => {
  it("PR作者でもオーナーでもない / Bot / association が NONE → 無視", async () => {
    const h = await ready();
    const w = h.gh.writeCount;
    expect((await say(h, commentFixture("answer-fallback"), "bob", "COLLABORATOR")).result.outcome).toBe("unauthorized");
    expect((await say(h, commentFixture("answer-fallback"), "alice", "NONE")).result.outcome).toBe("unauthorized");
    const botc = h.gh.seedComment({ pr: PR, body: commentFixture("answer-fallback"), userLogin: "some-app[bot]", userType: "Bot" });
    expect((await runCommentFlow(h.ctx, commentEvent(botc))).outcome).toBe("bot_sender");
    expect(h.gh.writeCount).toBe(w);
    expect(h.llm.callCount).toBe(0);
  });

  it("PR作者ではないがオーナー（個人: login 一致）→ 受け付ける", async () => {
    const h = await ready({ author: "agent-dev" });
    h.llm.replyJson(GRADE_PASS);
    const { result } = await say(h, commentFixture("answer-fallback"), "Alice", "OWNER");
    expect(result.outcome).toBe("passed");
  });

  it("PR作者ではないがオーナー（org: admin）→ 受け付ける。admin でなければ無視", async () => {
    const h = await ready({ repo: "acme/sample", owner: { login: "acme", type: "Organization" }, author: "agent-dev" });
    h.gh.setPermission("carol", "admin");
    h.gh.setPermission("dave", "write");
    h.llm.replyJson(GRADE_PASS);
    expect((await say(h, commentFixture("answer-fallback"), "dave", "MEMBER")).result.outcome).toBe("unauthorized");
    expect((await say(h, commentFixture("answer-fallback"), "carol", "MEMBER")).result.outcome).toBe("passed");
  });

  it("head が進んでいる（今の head SHA のヘッダーが無い）→ 何もしない", async () => {
    const h = await ready();
    h.gh.pulls.get(PR)!.headSha = HEAD2;
    const w = h.gh.writeCount;
    const r = await check(h, 1, ["C"]);
    expect(r.outcome).toBe("no_quiz");
    expect(h.gh.writeCount).toBe(w);
  });

  it("sender.type == Bot のイベント → 何もしない（ループ防止）", async () => {
    const h = await ready();
    const c = card(h, 1);
    const ev = cardEditEvent(c, c.body, BOT_LOGIN, "Bot");
    const before = h.gh.calls.length;
    expect((await runCommentFlow(h.ctx, ev)).outcome).toBe("bot_sender");
    expect(h.gh.calls.length).toBe(before);
  });

  it("回答で429 → レート制限コメント（grade）、pending、exit 2、last を進めない。次のイベントで同じ答えでも採点される", async () => {
    const h = await ready();
    await check(h, 1, ["C"]);
    await check(h, 2, ["A"]);
    h.llm.replyError(new RateLimitError("429", { daily: false, attempts: 4 }));
    const { result } = await say(h, commentFixture("answer-prefix"));
    expect(result.exitCode).toBe(2);
    const rl = h.gh.botComments(PR).find((c) => leadMarker(c.body)?.kind === "ratelimit");
    expect(rl?.body).toContain("phase=grade");
    expect(rl?.body).toContain("どれかのカードのチェックを付け直す");
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "pending", reason: "rate_limited" });
    expect(readState(header(h).body).lastDigest).toBeNull();
    expect(progress(h)).toContain("採点待ち（レート制限）");
    expect(h.gh.statuses.some((s) => s.update.state === "success")).toBe(false);

    h.llm.replyJson(GRADE_PASS);
    const r2 = await check(h, 2, ["A"]); // 同じ答えに付け直す
    expect(r2.outcome).toBe("passed");
    expect(h.gh.findComment(rl!.id)!.body).toContain("state=resolved");
  });

  it("採点で llm_error → エラーコメント（grade）。その後の採点が成功 → 解消に書き換える（#6）", async () => {
    const h = await ready();
    await check(h, 1, ["C"]);
    await check(h, 2, ["A"]);
    h.llm.replyError(new LlmError("gemini: HTTP 503", { httpStatus: 503 }));
    const { result } = await say(h, commentFixture("answer-prefix"));
    expect(result).toEqual({ exitCode: 1, outcome: "error:llm_error" });
    const err = h.gh.botComments(PR).find((c) => leadMarker(c.body)?.kind === "error");
    expect(err?.body).toContain("phase=grade");
    expect(err?.body).toContain("code=llm_error");

    h.llm.replyJson(GRADE_PASS);
    const r2 = await check(h, 2, ["A"]);
    expect(r2.outcome).toBe("passed");
    const resolved = h.gh.findComment(err!.id)!.body;
    expect(leadMarker(resolved)?.fields).toEqual({ phase: "grade", sha: HEAD, code: "llm_error", state: "resolved" });
    expect(resolved).toContain("## pr-quiz を実行できませんでした（解消しました）");
  });

  it("store が壊れている → store_error、pending、exit 1", async () => {
    const h = await ready();
    const hd = header(h);
    h.gh.humanEdit(hd.id, hd.body.replace(/data=([A-Za-z0-9_-]{10})/, "data=AAAAAAAAAA"), BOT_LOGIN);
    const r = await check(h, 1, ["C"]);
    expect(r).toEqual({ exitCode: 1, outcome: "error:store_error" });
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "pending", reason: "error" });
  });

  it("漏えいガード: 結果欄の描画にルーブリック文が混ざる → 投稿しない、leak_guard、pending", async () => {
    const leaky = (q3 as { rubric: Array<{ text: string }> }).rubric[1]!.text;
    const h = await ready();
    const base = h.ctx.ab.renderCardResult;
    h.ctx.ab = { ...h.ctx.ab, renderCardResult: (v) => (v.kind === "answered" ? `${base(v)}\n${leaky}` : base(v)) };
    const r = await check(h, 1, ["C"]);
    expect(r.outcome).toBe("error:leak_guard");
    for (const c of h.gh.botComments(PR)) expect(c.body).not.toContain(leaky);
    expect(h.gh.latestStatus(HEAD)?.update).toEqual({ state: "pending", reason: "error" });
  });

  it("選択肢だけのクイズでキーが無い → LLM を使わず採点できる", async () => {
    const h = setup({ config: { freeTextQuestions: 0 } });
    const base = h.ab.generateQuiz;
    h.ctx.ab = {
      ...h.ctx.ab,
      generateQuiz: async (...args) => {
        const q = await base(...args);
        return { ...q, questions: q.questions.filter((x) => x.kind === "choice") };
      },
    };
    await openQuiz(h);
    h.ctx.llm = null;
    await check(h, 1, ["C"]);
    const r = await check(h, 2, ["A"]);
    expect(r.outcome).toBe("passed");
  });

  it("q2 の固定値の確認（fixture の正解）", () => {
    expect(q2.kind === "choice" && q2.correct).toBe("A");
  });
});
