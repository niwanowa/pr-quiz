// issue_comment（created / edited）のフロー。SPEC 2.3 / 2.3.1 / 2.3.2 / 2.4 / 2.7 / 2.10。
// - 毎回コメントの今の状態から答えを組み立て直す。イベントは「誰が、どのコメントを変えたか」の確認にだけ使う
// - sender.type == Bot のイベントは何もしない（ループ防止）
// - 全問そろって、答えの組が前回の採点と違うときだけ1回採点する。合格後は採点しない
// - ボットはカードの結果欄だけを書き換える（書き戻し・正規化のときだけ本文全体）
import { RateLimitError } from "../shared/errors.js";
import type { IssueComment, PullInfo } from "../shared/ports.js";
import { toPublicQuiz } from "../shared/public.js";
import type {
  AnswerSheet,
  CardProblemCode,
  CardResultView,
  ChoiceCardState,
  FreeAnswerCandidate,
  ProgressValue,
  PublicQuiz,
  QuizState,
  SecretQuiz,
} from "../shared/types.js";
import {
  blankResultSection,
  buildCardBody,
  buildHeaderBody,
  replaceResultSection,
  resultSectionOf,
} from "../github/cards.js";
import { allowedHintsFor, errorComment, LeakGuard, parseErrorComment, passComment } from "../github/comments.js";
import {
  BOT_LOGIN,
  findCards,
  findCurrentHeader,
  isTrustedBot,
  leadMarker,
  readCard,
  readHeader,
  readState,
  type CardRef,
  type HeaderRef,
} from "../github/markers.js";
import { isAuthorizedResponder, isBotActor, type Actor } from "../github/owner.js";
import { openQuiz } from "../store/crypto.js";
import type { ChoicePublicQuestion } from "./ab-contract.js";
import {
  commentUrl,
  errName,
  handleFailure,
  missingLlm,
  normalizeNewlines,
  readStoreKey,
  resolveTransientFailures,
  upsertBotComment,
} from "./common.js";
import type { FlowContext, FlowResult } from "./context.js";

/** フローが読む issue_comment イベントの部分 */
export interface IssueCommentEvent {
  action: string;
  changes?: { body?: { from?: string } };
  issue: { number: number; pull_request?: unknown };
  comment: {
    id: number;
    body: string | null;
    user: { login: string; type: string } | null;
    author_association: string;
    created_at: string;
    html_url?: string;
  };
  sender: { login: string; type: string };
}

type Route = "card" | "fallback" | "free";

const ignore = (outcome: string): FlowResult => ({ exitCode: 0, outcome });

/** カード1枚ぶんの、この run での扱い */
interface CardPlan {
  ref: CardRef;
  /** 本文全体を置き換える（書き戻し・正規化）。null なら結果欄だけ */
  override: string | null;
  problem: { code: CardProblemCode; sender?: string } | null;
}

export async function runCommentFlow(ctx: FlowContext, event: IssueCommentEvent): Promise<FlowResult> {
  const { port, logger, config } = ctx;
  if (event.action !== "created" && event.action !== "edited") return ignore("ignored_action");
  if (event.issue.pull_request === undefined || event.issue.pull_request === null) return ignore("not_pull");
  const sender: Actor = { login: event.sender.login, type: event.sender.type };
  if (isBotActor(sender)) return ignore("bot_sender");

  const pr = event.issue.number;
  const ec = event.comment;
  const ecUser: Actor = { login: ec.user?.login ?? "", type: ec.user?.type ?? "User" };
  const ecBody = ec.body ?? "";
  const isBotComment = ecUser.login === BOT_LOGIN && ecUser.type === "Bot";

  let route: Route;
  if (isBotComment) {
    if (event.action !== "edited") return ignore("bot_comment_created");
    const lead = leadMarker(ecBody);
    // 編集でカードの先頭マーカーが消された・書き換えられたときは、編集前の本文で判定する（あとで正規の本文に戻す）
    const fromLead = leadMarker(event.changes?.body?.from ?? "");
    // ヘッダー・無効化済みカード・ボットの別コメント → 何もしない
    if (lead?.kind !== "card" && fromLead?.kind !== "card") return ignore("not_card");
    route = "card";
  } else {
    if (isBotActor(ecUser)) return ignore("bot_comment");
    route = ctx.ab.isFallbackAnswer(ecBody) ? "fallback" : "free";
  }

  let sha = "";
  let guard = new LeakGuard(null);
  let targetUrl: string | undefined;
  try {
    const pull = await port.getPull(pr);
    if (pull.state === "closed") return ignore("closed");
    sha = pull.headSha;

    // 2.3-2 誰の操作か
    const senderOk = await isAuthorizedResponder(sender, pull.authorLogin, ctx.owner, port, { logger });
    if (route !== "card") {
      const authorOk = await isAuthorizedResponder(ecUser, pull.authorLogin, ctx.owner, port, {
        association: ec.author_association,
        logger,
      });
      if (!authorOk || !senderOk) {
        logger.info("回答を受け付ける人ではないので無視します", { pr });
        return ignore("unauthorized");
      }
    }

    // 2.3-4 今の head SHA 用のヘッダー
    const comments = await port.listComments(pr);
    const header = findCurrentHeader(comments, sha);
    if (header === null) {
      if (route === "fallback") {
        await postNoQuiz(ctx, pr, sha, comments);
      }
      logger.info("今の commit 用のクイズがありません", { pr, route });
      return ignore("no_quiz");
    }
    targetUrl = commentUrl(ctx, pr, header.comment);

    let eventCard: CardRef | null = null;
    let adoptCard = false;
    if (route === "card") {
      const current = comments.find((c) => c.id === ec.id);
      eventCard = current === undefined ? null : readCard(current);
      const from = event.changes?.body?.from;
      if (current !== undefined && from !== undefined) {
        // 編集前の本文のマーカーを正とする。マーカーが消された・値（quiz / sha / n / kind）を書き換えられたカードは、
        // 編集前の本文からどのカードかを決め、今の本文は改ざんとして扱う
        const before = readCard({ ...current, body: from });
        const same =
          eventCard !== null &&
          before !== null &&
          eventCard.quizId === before.quizId &&
          eventCard.n === before.n &&
          eventCard.kind === before.kind &&
          eventCard.sha.toLowerCase() === before.sha.toLowerCase();
        // 編集前がカードでなかった（無効化済みカードや他のボットのコメントにマーカーを貼った）→ 何もしない（2.3-3 a）
        if (before === null) return ignore("not_card_before");
        if (!same) {
          eventCard = { ...before, comment: current };
          adoptCard = true;
        }
      }
      if (eventCard === null || eventCard.quizId !== header.quizId || eventCard.sha.toLowerCase() !== sha.toLowerCase()) {
        return ignore("other_quiz_card");
      }
    }

    // 2.3-5 復号と state
    const key = readStoreKey(ctx.storeKeyB64);
    const quiz = openQuiz(header.storeData ?? "", { repo: ctx.repo, pr, headSha: sha, quizId: header.quizId }, key);
    guard = new LeakGuard(quiz);
    const pub = toPublicQuiz(quiz, header.touchesWorkflows);
    const state = readState(header.comment.body, logger);

    if (route === "free") {
      const current = comments.find((c) => c.id === ec.id);
      const body = current?.body ?? ecBody;
      if (ctx.ab.matchFreeAnswer(body, pub).kind === "not_answer") return ignore("not_answer");
    }

    const run = new AnswerRun(ctx, pull, header, quiz, pub, state, comments, guard, targetUrl);
    if (adoptCard && eventCard !== null) run.adoptCard(eventCard);

    // 2.3-7 合格済み: 採点しない。権限の無い人の編集・本文の変更の書き戻し（2.3-3 a）だけは行う
    if (state.passed) {
      if (route === "card" && eventCard !== null) {
        await run.readCards({ card: eventCard, event, senderOk });
        if (await run.stillCurrent()) {
          await run.flushFreeRestore();
          await run.writeOverridesOnly();
          // 正当なチェックの付け替え: その問の結果欄を「合格済み」にする（2.4 / 3.6.2）
          await run.writeLockedIfUntouched(eventCard.n);
        }
      }
      await port.setStatus(quiz.headSha, { state: "success", reason: "passed" }, targetUrl);
      logger.info("合格済みなので採点しません", { pr });
      return ignore("already_passed");
    }

    // 記述カードの編集（チェック欄が無いので、人が変えてよいところは無い）・権限の無い人のカードの編集:
    // 書き戻し・正規化だけをして終わる（採点・他のカード・ヘッダー・Status には触れない）
    if (route === "card" && eventCard !== null && (eventCard.kind === "free" || !senderOk)) {
      await run.readCards({ card: eventCard, event, senderOk });
      if (!(await run.stillCurrent())) return ignore("stale");
      await run.flushFreeRestore();
      await run.writeOverridesOnly();
      logger.info("カードの編集を元に戻しました", { pr, n: eventCard.n, kind: eventCard.kind, authorized: senderOk });
      return ignore(eventCard.kind === "free" ? "free_card_restored" : "unauthorized_card_restored");
    }

    // 2.3-6 答えをそろえる
    let sheet: AnswerSheet;
    let notices: string[] = [];
    if (route === "fallback") {
      const current = comments.find((c) => c.id === ec.id);
      const body = current?.body ?? ecBody;
      const parsed = ctx.ab.parseAnswerComment(body, pub);
      if (parsed === null) return ignore("not_answer");
      await react(ctx, ec.id, event.action);
      if (!parsed.ok) {
        const pe = parseErrorComment(quiz.quizId, ctx.ab.renderParseErrorBody(parsed.problems, pub));
        guard.general(pe, "parse-error comment");
        await upsertBotComment(ctx, pr, comments, "parse-error", { quiz: quiz.quizId }, pe);
        return ignore("parse_error");
      }
      sheet = ctx.ab.sheetFromFallback(pub, parsed, ec.id);
    } else {
      if (route === "free") await react(ctx, ec.id, event.action);
      const cardStep = await run.readCards(route === "card" ? { card: eventCard!, event, senderOk } : null);
      const picks = ctx.ab.pickFreeAnswer(await run.freeCandidates(), pub, header.comment.createdAt);
      const seen = new Set<string>();
      for (const nt of picks.notices) {
        const k = `${nt.code}:${nt.n}`;
        if (seen.has(k)) continue;
        seen.add(k);
        notices.push(ctx.ab.renderNotice(nt.code, nt.n));
      }
      notices = notices.slice(-3);
      sheet = ctx.ab.buildAnswerSheet(pub, cardStep.states, picks.picks, cardStep.extraProblems);
    }

    // 2.10 書く前に、まだ今の head SHA の有効なクイズか確かめる
    if (!(await run.stillCurrent())) return ignore("stale");
    await run.flushFreeRestore();

    // 2.3-8 / 9 そろっていない
    if (!sheet.complete) {
      await run.writeProgress(sheet, notices);
      await port.setStatus(quiz.headSha, { state: "pending", reason: "partially_answered" }, targetUrl);
      return ignore("incomplete");
    }

    // 同じ答えの組はもう採点した
    const digestKey = ctx.ab.digestKey(sheet.digest);
    if (state.lastDigest !== null && digestKey === state.lastDigest) {
      await run.writeOverridesOnly();
      // 途中で答えを外して戻した場合など、結果欄が「回答済み」に変わっていることがあるので、前回の結果を出し直す
      const restored = await run.restoreLastResults(sheet, notices);
      if (restored) {
        await port.setStatus(quiz.headSha, { state: "pending", reason: "failed_attempt" }, targetUrl);
      }
      logger.info("同じ答えの組はもう採点したので、採点しません", { pr, restored });
      return ignore("already_graded");
    }

    // 2.3-10 採点
    await port.setStatus(quiz.headSha, { state: "pending", reason: "grading" }, targetUrl);
    let grade;
    try {
      grade = await ctx.ab.gradeAnswers(quiz, sheet, state, ctx.llm ?? missingLlm(config.model));
    } catch (err) {
      // 採点の間に新しい push で無効化されていたら、無効化済みのヘッダーを書き戻さない（2.10）
      if (err instanceof RateLimitError && (await run.stillCurrent())) {
        // last を進めない（同じ答えでも次のイベントで採点される）。カードの結果欄は変えない
        await run.writeHeader(new Map(pub.questions.map((q) => [q.n, "grading_rate_limited" as ProgressValue])), notices, state);
      }
      throw err;
    }
    // 採点（LLM）には時間がかかるので、書く前にもう一度確かめる（新しい push で無効化されたヘッダーと暗号ブロックを復活させない）
    if (!(await run.stillCurrent())) return ignore("stale");
    const outcome = ctx.ab.applyGrade(quiz, sheet, state, grade);

    // 2.3-11 結果を書く（state を先に。カードが途中で失敗しても、同じ答えで二重に採点しない）
    const progress = new Map<number, ProgressValue>();
    for (const q of pub.questions) {
      const v = outcome.cards.get(q.n);
      progress.set(q.n, v === undefined ? "answered" : progressOf(v));
    }
    run.precheckResults(outcome.cards);
    await run.writeHeader(progress, notices, outcome.state);
    await run.writeCards(outcome.cards);
    await resolveTransientFailures(ctx, pr, comments, "grade", quiz.headSha, quiz.model);

    if (grade.passed && outcome.state.passed) {
      // 2.3-12 合格
      const body = passComment(quiz.quizId, quiz.headSha, ctx.ab.renderPassBody(pub), ctx.runUrl);
      guard.general(body, "pass comment");
      await upsertBotComment(ctx, pr, comments, "pass", { quiz: quiz.quizId, sha: quiz.headSha }, body);
      await port.setStatus(quiz.headSha, { state: "success", reason: "passed" }, targetUrl);
      logger.info("合格しました", { pr, attempt: outcome.state.attempt });
      return { exitCode: 0, outcome: "passed" };
    }
    // 2.3-13 不合格
    await port.setStatus(quiz.headSha, { state: "pending", reason: "failed_attempt" }, targetUrl);
    logger.info("不合格でした", { pr, attempt: outcome.state.attempt });
    return { exitCode: 0, outcome: "failed_attempt" };
  } catch (err) {
    return handleFailure(ctx, err, {
      pr,
      sha: sha === "" ? "unknown" : sha,
      phase: "grade",
      guard,
      model: config.model,
      ...(targetUrl !== undefined ? { targetUrl } : {}),
    });
  }
}

function progressOf(v: CardResultView): ProgressValue {
  switch (v.kind) {
    case "unanswered": return "unanswered";
    case "answered": return "answered";
    case "problem": return "problem";
    case "pass": return "pass";
    case "fail": return "fail";
    case "locked": return "locked";
  }
}

async function react(ctx: FlowContext, commentId: number, action: string): Promise<void> {
  if (action !== "created") return;
  try {
    await ctx.port.addReaction(commentId, "eyes");
  } catch (err) {
    ctx.logger.warn("リアクションを付けられませんでした", { error: errName(err) });
  }
}

async function postNoQuiz(ctx: FlowContext, pr: number, sha: string, comments: IssueComment[]): Promise<void> {
  const body = errorComment({ phase: "grade", sha, code: "no_quiz", runUrl: ctx.runUrl });
  await upsertBotComment(ctx, pr, comments, "error", { phase: "grade", sha, code: "no_quiz" }, body);
}

class NoCallError extends Error {}
/** 前回の結果の作り直しで使う。呼ばれたら（freeCache に当たらなかったら）作り直しをやめる */
const NO_CALL_LLM = {
  model: "none",
  async generateJson(): Promise<unknown> {
    throw new NoCallError("llm must not be called");
  },
};

/** 1回の run の中で、カードとヘッダーを読み書きする */
class AnswerRun {
  private readonly plans = new Map<number, CardPlan>();
  private cards: Map<number, CardRef>;
  private readonly links = new Map<number, string>();
  /** 記述カードを正規の本文に戻す書き込み（stillCurrent のあとで書く） */
  private freeRestore: { id: number; body: string; n: number } | null = null;
  /** この run のイベントで人がチェックを付け替えた選択肢カードの問番号（readCards で決める） */
  private touchedChoice: number | null = null;

  constructor(
    private readonly ctx: FlowContext,
    private readonly pull: PullInfo,
    private readonly header: HeaderRef,
    private readonly quiz: SecretQuiz,
    private readonly pub: PublicQuiz,
    private readonly state: QuizState,
    private readonly comments: IssueComment[],
    private readonly guard: LeakGuard,
    private readonly targetUrl: string,
  ) {
    this.cards = findCards(comments, quiz.quizId);
    for (const [n, c] of this.cards) this.links.set(n, commentUrl(ctx, pull.number, c.comment));
  }

  /** マーカーが壊されたカードを、この run のカードとして扱う */
  adoptCard(ref: CardRef): void {
    // 改ざんされたマーカーのまま別の問として拾われていないよう、このコメントを除いて引き直してから登録する
    this.cards = findCards(this.comments.filter((c) => c.id !== ref.comment.id), this.quiz.quizId);
    this.cards.set(ref.n, ref);
    this.links.clear();
    for (const [n, c] of this.cards) this.links.set(n, commentUrl(this.ctx, this.pull.number, c.comment));
  }

  /** 今の state で、その問の結果欄に出ていてよいヒントの段階（外した回数から） */
  private shownHintLevel(n: number): 1 | 2 | null {
    const f = this.state.fails[n] ?? 0;
    return f >= 2 ? 2 : f === 1 ? 1 : null;
  }

  /** 正規の本文のカード（チェックなし） */
  private canonical(n: number, resultInner: string): string {
    const q = this.pub.questions.find((x) => x.n === n);
    if (q === undefined) throw new Error(`question ${n} not found`);
    return buildCardBody({
      quizId: this.quiz.quizId,
      sha: this.quiz.headSha,
      q,
      total: this.pub.questions.length,
      resultInner,
      renderCardQuestion: this.ctx.ab.renderCardQuestion,
    });
  }

  private blank(body: string): string {
    return normalizeNewlines(blankResultSection(body));
  }

  private authorized(login: string): Promise<boolean> {
    const actor: Actor = { login, type: /\[bot\]$/i.test(login) ? "Bot" : "User" };
    return isAuthorizedResponder(actor, this.pull.authorLogin, this.ctx.owner, this.ctx.port, { logger: this.ctx.logger });
  }

  /**
   * 選択肢カードを、取り直した今の本文から読む（2.3-6）。
   * - イベントのカード: sender が回答者でなければ changes.body.from に書き戻す。チェック以外も変わっていたら正規化（2.3-3 a）
   * - 毎回: 本文が正規の形でなければ正規化、最後の編集者が回答者でなければ正規の本文に戻す（2.10）
   */
  async readCards(
    ev: { card: CardRef; event: IssueCommentEvent; senderOk: boolean } | null,
  ): Promise<{ states: Map<number, ChoiceCardState>; extraProblems: Array<{ n: number; code: CardProblemCode }> }> {
    const states = new Map<number, ChoiceCardState>();
    const extraProblems: Array<{ n: number; code: CardProblemCode }> = [];

    // 記述カードの編集（権限の無い人、またはチェック欄の無いカードの本文の変更）→ 正規の本文に戻す。
    // 記述の答えはコメントから拾うので、この問を未回答にはしない
    if (ev !== null && ev.card.kind === "free") {
      const ref = this.cards.get(ev.card.n);
      // イベントのコメントそのものがこの問のカードであるときだけ（別のコメントの編集で本物のカードを書き換えない）
      if (ref !== undefined && ref.comment.id === ev.card.comment.id) {
        const n = ev.card.n;
        const canonicalBlank = this.blank(this.canonical(n, ""));
        const from = ev.event.changes?.body?.from;
        // 記述カードは人が変えてよいところが無い。結果欄を含めて編集前と違えば戻す
        if (
          !ev.senderOk ||
          from === undefined ||
          normalizeNewlines(from) !== normalizeNewlines(ref.comment.body) ||
          this.ctx.ab.classifyCardEdit(canonicalBlank, this.blank(ref.comment.body)) !== "no_change"
        ) {
          // 結果欄は、編集前の本文が正規の形ならそこから取る。そうでなければ未回答に戻す（改ざんされた文を再投稿しない）
          const fromOk = from !== undefined && this.ctx.ab.classifyCardEdit(canonicalBlank, this.blank(from)) === "no_change";
          const inner =
            (fromOk ? resultSectionOf(from) : null) ??
            this.ctx.ab.renderCardResult({ kind: "unanswered" }, { n });
          const restored = this.canonical(n, inner);
          if (restored !== ref.comment.body) {
            // 出ていてよいヒント（外した回数の段階まで）を許して検査する。書くのは stillCurrent のあと
            this.guard.card(restored, inner, allowedHintsFor(n, this.shownHintLevel(n)), `card ${n}`);
            this.freeRestore = { id: ref.comment.id, body: restored, n };
          }
        }
      }
    }

    for (const q of this.pub.questions) {
      if (q.kind !== "choice") continue;
      const ref = this.cards.get(q.n);
      if (ref === undefined) {
        states.set(q.n, { status: "unanswered" });
        continue;
      }
      const body = ref.comment.body;
      const canonicalBlank = this.blank(this.canonical(q.n, ""));
      let plan: CardPlan = { ref, override: null, problem: null };

      if (ev !== null && ev.card.n === q.n && ev.card.comment.id === ref.comment.id) {
        this.touchedChoice = q.n;
        const from = ev.event.changes?.body?.from;
        if (!ev.senderOk) {
          // 書き戻す先: 編集前の本文が正規の形（チェックだけの違い）ならそれ、違えば正規の本文
          const restore =
            from !== undefined && this.ctx.ab.classifyCardEdit(canonicalBlank, this.blank(from)) !== "tampered"
              ? from
              : this.canonical(q.n, "");
          plan = { ref, override: restore, problem: { code: "unauthorized", sender: ev.event.sender.login } };
        } else if (
          from !== undefined &&
          this.ctx.ab.classifyCardEdit(normalizeNewlines(from), normalizeNewlines(ev.event.comment.body ?? "")) === "tampered"
        ) {
          plan = { ref, override: this.canonical(q.n, ""), problem: { code: "tampered" } };
        }
      }

      if (plan.problem === null) {
        if (resultSectionOf(body) === null || this.ctx.ab.classifyCardEdit(canonicalBlank, this.blank(body)) === "tampered") {
          plan = { ref, override: this.canonical(q.n, ""), problem: { code: "tampered" } };
        }
      }

      if (plan.problem === null) {
        const st = this.ctx.ab.parseChoiceCard(body, q as ChoicePublicQuestion);
        if (st.status !== "unanswered") {
          const editor = await this.ctx.port.lastEditorLogin(ref.comment.id);
          if (editor !== null && editor !== BOT_LOGIN && !(await this.authorized(editor))) {
            plan = { ref, override: this.canonical(q.n, ""), problem: { code: "unauthorized", sender: editor } };
          }
        }
        if (plan.problem === null) states.set(q.n, st);
      }

      if (plan.problem !== null) {
        extraProblems.push({ n: q.n, code: plan.problem.code });
        states.set(q.n, { status: "unanswered" });
        this.ctx.logger.info("カードを未回答として扱います", { n: q.n, code: plan.problem.code });
      }
      this.plans.set(q.n, plan);
    }
    return { states, extraProblems };
  }

  /** 記述の答えの候補（2.3.1）: ヘッダー以降、回答者が書いた、`## 回答` でない人のコメント */
  async freeCandidates(): Promise<FreeAnswerCandidate[]> {
    const headerAt = Date.parse(this.header.comment.createdAt);
    const out: FreeAnswerCandidate[] = [];
    for (const c of this.comments) {
      if (isTrustedBot(c) || c.userType === "Bot") continue;
      if (this.ctx.ab.isFallbackAnswer(c.body)) continue;
      if (Date.parse(c.createdAt) < headerAt) continue;
      const ok = await isAuthorizedResponder(
        { login: c.userLogin, type: c.userType },
        this.pull.authorLogin,
        this.ctx.owner,
        this.ctx.port,
        { association: c.authorAssociation, logger: this.ctx.logger },
      );
      if (ok) out.push({ commentId: c.id, createdAt: c.createdAt, body: c.body });
    }
    return out;
  }

  /** 記述カードを正規の本文に戻す（readCards で決めたもの。stillCurrent のあとで呼ぶ） */
  async flushFreeRestore(): Promise<void> {
    if (this.freeRestore === null) return;
    const r = this.freeRestore;
    this.freeRestore = null;
    await this.ctx.port.updateComment(r.id, r.body);
    this.ctx.logger.info("記述カードを正規の本文に戻しました", { n: r.n });
  }

  /** 合格後の正当なチェックの付け替え: 書き戻し・正規化の対象でなければ、その問の結果欄を「合格済み」にする */
  async writeLockedIfUntouched(n: number): Promise<void> {
    const plan = this.plans.get(n);
    if (plan === undefined || plan.problem !== null) return;
    const views = new Map<number, CardResultView>([[n, { kind: "locked" }]]);
    this.precheckResults(views);
    await this.writeCards(views);
  }

  async stillCurrent(): Promise<boolean> {
    const fresh = await this.ctx.port.getPull(this.pull.number);
    if (fresh.state === "closed" || fresh.headSha.toLowerCase() !== this.quiz.headSha.toLowerCase()) return false;
    const h = readHeader(await this.ctx.port.getComment(this.header.comment.id));
    return h !== null && h.quizId === this.quiz.quizId;
  }

  /**
   * そろっていないとき: 各カードの結果欄（未回答・回答済み・形式エラー）とヘッダーの進み具合。
   * すでに採点結果（**結果**）が出ていて、今も答えがあるカードは結果欄を書き換えない（#2）。
   * チェックの付け替えでは一時的に0個・2個を通るので、そのたびに他の問のヒント・足りない観点・正解が消えないように。
   * ただし、このイベントで付け替えた選択肢カード自身は、答えが前回の採点と違いうるので「回答済み」にする
   */
  async writeProgress(sheet: AnswerSheet, notices: string[]): Promise<void> {
    const problems = new Map<number, CardProblemCode>();
    for (const p of sheet.problems) if (!problems.has(p.n)) problems.set(p.n, p.code);
    const views = new Map<number, CardResultView>();
    const progress = new Map<number, ProgressValue>();
    for (const q of this.pub.questions) {
      const code = problems.get(q.n);
      if (code !== undefined) {
        const sender = this.plans.get(q.n)?.problem?.sender;
        views.set(q.n, sender !== undefined ? { kind: "problem", code, sender } : { kind: "problem", code });
        progress.set(q.n, "problem");
      } else if (sheet.answers.has(q.n)) {
        if (q.n !== this.touchedChoice && this.hasGradedResult(q.n)) {
          // 結果欄はそのまま。ヘッダーの進み具合は、そろっていないときの値（回答済み）にする
          progress.set(q.n, "answered");
          continue;
        }
        views.set(q.n, { kind: "answered" });
        progress.set(q.n, "answered");
      } else {
        views.set(q.n, { kind: "unanswered" });
        progress.set(q.n, "unanswered");
      }
    }
    this.precheckResults(views);
    await this.writeHeader(progress, notices, this.state);
    await this.writeCards(views);
  }

  /** そのカードの結果欄に、すでに採点結果（**結果**）が出ているか */
  private hasGradedResult(n: number): boolean {
    const ref = this.cards.get(n);
    if (ref === undefined) return false;
    const inner = resultSectionOf(ref.comment.body);
    return inner !== null && inner.includes("**結果**");
  }

  /**
   * 同じ答えの組をもう採点したとき、LLM を呼ばずに前回の結果欄を作り直す。
   * 記述の答えが freeCache に無い（= LLM が要る）ときは何もしない（false）。
   * state は進めない（前回の採点の前の state に巻き戻して applyGrade し、カードの結果だけを使う）。
   */
  async restoreLastResults(sheet: AnswerSheet, notices: string[]): Promise<boolean> {
    for (const [n, a] of sheet.answers) {
      if (a.kind !== "free") continue;
      const hash = this.ctx.ab.freeAnswerHash(a.text);
      if (!this.state.freeCache.some((f) => f.n === n && f.answerHash === hash)) return false;
    }
    let grade;
    try {
      grade = await this.ctx.ab.gradeAnswers(this.quiz, sheet, this.state, NO_CALL_LLM);
    } catch (err) {
      if (err instanceof NoCallError) return false;
      throw err;
    }
    if (grade.passed) return false;
    const fails: Record<number, number> = { ...this.state.fails };
    for (const g of grade.perQuestion) {
      if (!g.passed) fails[g.n] = Math.max(0, (fails[g.n] ?? 0) - 1);
    }
    const before: QuizState = { ...this.state, attempt: Math.max(0, this.state.attempt - 1), fails, lastDigest: null };
    const outcome = this.ctx.ab.applyGrade(this.quiz, sheet, before, grade);
    const progress = new Map<number, ProgressValue>();
    for (const q of this.pub.questions) {
      const v = outcome.cards.get(q.n);
      progress.set(q.n, v === undefined ? "answered" : progressOf(v));
    }
    // すでに採点結果（**結果**）が出ているカードは書き換えない。
    // freeCache は合否しか持たないので、作り直すと記述の「足りない観点」が「そのほか」に変わってしまうため
    const views = new Map<number, CardResultView>();
    for (const [n, v] of outcome.cards) {
      if (this.hasGradedResult(n)) continue;
      views.set(n, v);
    }
    this.precheckResults(views);
    await this.writeHeader(progress, notices, this.state);
    await this.writeCards(views);
    return true;
  }

  /** 採点しないとき: 書き戻し・正規化だけを書く */
  async writeOverridesOnly(): Promise<void> {
    const views = new Map<number, CardResultView>();
    for (const [n, plan] of this.plans) {
      if (plan.override === null || plan.problem === null) continue;
      const v: CardResultView = plan.problem.sender !== undefined
        ? { kind: "problem", code: plan.problem.code, sender: plan.problem.sender }
        : { kind: "problem", code: plan.problem.code };
      views.set(n, v);
    }
    if (views.size === 0) return;
    this.precheckResults(views);
    await this.writeCards(views);
  }

  /** 書く前に、結果欄の中身を全部漏えいチェックする（途中で止まって半端に書かないため） */
  precheckResults(views: Map<number, CardResultView>): void {
    for (const [n, v] of views) {
      const inner = this.ctx.ab.renderCardResult(v, { n });
      this.guard.card(this.canonical(n, inner), inner, allowedHintsFor(n, v.kind === "fail" ? v.hintLevel : null), `card ${n}`);
    }
  }

  async writeHeader(progress: Map<number, ProgressValue>, notices: string[], state: QuizState): Promise<void> {
    const body = buildHeaderBody({
      pub: this.pub,
      intro: this.ctx.ab.renderHeaderIntro(this.pub),
      progress: this.ctx.ab.renderProgress(this.pub, progress, notices, this.links),
      fallbackDetails: this.ctx.ab.renderFallbackDetails(this.pub),
      model: this.quiz.model,
      runUrl: this.ctx.runUrl,
      state,
      // 暗号ブロックはそのまま写す
      storeData: this.header.storeData ?? "",
    });
    this.guard.general(body, "header");
    if (body === this.header.comment.body) return;
    await this.ctx.port.updateComment(this.header.comment.id, body);
  }

  /**
   * 各カードの結果欄を書く。直前に API で本文を取り直し、結果欄だけを置き換える（チェック欄は取り直した本文のまま）。
   * 書き戻し・正規化の対象のカードだけは本文全体を置き換える。
   */
  async writeCards(views: Map<number, CardResultView>): Promise<void> {
    for (const q of this.pub.questions) {
      const view = views.get(q.n);
      const ref = this.cards.get(q.n);
      if (view === undefined || ref === undefined) continue;
      const inner = this.ctx.ab.renderCardResult(view, { n: q.n });
      const plan = this.plans.get(q.n);
      let current: string;
      let next: string;
      if (plan !== undefined && plan.override !== null) {
        current = ref.comment.body;
        next = replaceResultSection(plan.override, inner) ?? this.canonical(q.n, inner);
      } else {
        const fresh = await this.ctx.port.getComment(ref.comment.id);
        const card = readCard(fresh);
        if (card === null || card.quizId !== this.quiz.quizId) continue;
        current = fresh.body;
        next = replaceResultSection(fresh.body, inner) ?? this.canonical(q.n, inner);
      }
      if (next === current) continue;
      this.guard.card(next, inner, allowedHintsFor(q.n, view.kind === "fail" ? view.hintLevel : null), `card ${q.n}`);
      await this.ctx.port.updateComment(ref.comment.id, next);
    }
  }

  get headerUrl(): string {
    return this.targetUrl;
  }
}
