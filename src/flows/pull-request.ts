// pull_request（opened / reopened / synchronize / ready_for_review / labeled / unlabeled）のフロー。
// SPEC 2.1 / 2.5 / 2.6 / 2.7 / 2.8(a)。
// success を出すのは owner_skip / no_meaningful_change / （再実行時の）passed だけ。
import { toPublicQuiz } from "../shared/public.js";
import type { IssueComment, PullInfo } from "../shared/ports.js";
import type { ProgressValue, PublicQuiz, SecretQuiz } from "../shared/types.js";
import { PrQuizError, StoreError } from "../shared/errors.js";
import picomatch from "picomatch";
import { omittedPatchPaths } from "../github/omitted.js";
import { buildCardBody, buildHeaderBody, HEADER_MAX_CHARS, resultSectionOf } from "../github/cards.js";
import {
  forkSummary,
  FORK_ERROR_MESSAGE,
  FORK_ERROR_TITLE,
  LeakGuard,
  skipComment,
  skipDeniedComment,
  supersededCardBody,
  supersededHeaderBody,
} from "../github/comments.js";
import {
  findBotComment,
  findCards,
  findCurrentHeader,
  findHeaders,
  initialState,
  readState,
  type HeaderRef,
} from "../github/markers.js";
import { isOwnerSkip } from "../github/skip.js";
import { openQuiz, sealQuiz } from "../store/crypto.js";
import {
  commentUrl,
  errName,
  handleFailure,
  readStoreKey,
  resolveTransientFailures,
  SecretError,
  upsertBotComment,
} from "./common.js";
import type { FlowContext, FlowResult } from "./context.js";

/** フローが読む pull_request イベントの部分 */
export interface PullRequestEvent {
  action: string;
  number?: number;
  label?: { name?: string };
  pull_request: {
    number: number;
    head: { sha: string; ref?: string; repo: { full_name: string } | null };
    base: { repo: { full_name: string } };
  };
}

export function isForkPull(ev: PullRequestEvent["pull_request"]): boolean {
  const head = ev.head.repo?.full_name ?? "";
  return head.toLowerCase() !== ev.base.repo.full_name.toLowerCase();
}

export async function runPullRequestFlow(ctx: FlowContext, event: PullRequestEvent): Promise<FlowResult> {
  const { port, logger, config } = ctx;
  const prEv = event.pull_request;
  const pr = prEv.number;

  // 2.8 (a) フォーク: 書き込み API も LLM も呼ばない
  if (isForkPull(prEv)) {
    ctx.io.errorAnnotation(FORK_ERROR_TITLE, FORK_ERROR_MESSAGE);
    ctx.io.appendSummary(forkSummary());
    logger.error("フォークからのPRのため、クイズを実行できません", { pr });
    return { exitCode: 1, outcome: "fork" };
  }

  // labeled / unlabeled は quiz-skip だけを扱う
  if ((event.action === "labeled" || event.action === "unlabeled") && event.label?.name !== config.skipLabel) {
    logger.info("quiz-skip 以外のラベルなので何もしません", { pr });
    return { exitCode: 0, outcome: "ignored_label" };
  }

  let sha = prEv.head.sha;
  let guard = new LeakGuard(null);
  let targetUrl: string | undefined;
  try {
    const pull = await port.getPull(pr);
    if (pull.state === "closed") return { exitCode: 0, outcome: "closed" };
    sha = pull.headSha;
    if (pull.headRepo.toLowerCase() !== pull.baseRepo.toLowerCase()) {
      ctx.io.errorAnnotation(FORK_ERROR_TITLE, FORK_ERROR_MESSAGE);
      ctx.io.appendSummary(forkSummary());
      return { exitCode: 1, outcome: "fork" };
    }

    // 2.1-2 ドラフト
    if (pull.draft && config.skipDrafts) {
      await port.setStatus(sha, { state: "pending", reason: "draft" }, ctx.runUrl);
      return { exitCode: 0, outcome: "draft" };
    }

    // 2.6 quiz-skip
    let comments: IssueComment[] | null = null;
    if (pull.labels.includes(config.skipLabel)) {
      const events = await port.listLabelEvents(pr);
      const decision = await isOwnerSkip(pull, events, ctx.owner, port, config, logger);
      if (decision.kind === "owner") {
        comments = await port.listComments(pr);
        const body = skipComment(sha, decision.actor);
        new LeakGuard(null).general(body, "skip comment");
        const id = await upsertBotComment(ctx, pr, comments, "skip", { sha }, body);
        await port.setStatus(
          sha,
          { state: "success", reason: "owner_skip", actor: decision.actor },
          commentUrl(ctx, pr, id),
        );
        logger.info("quiz-skip（オーナー）で通しました", { pr });
        return { exitCode: 0, outcome: "owner_skip" };
      }
      if (decision.kind !== "not_labeled") {
        comments = await port.listComments(pr);
        if (findBotComment(comments, "skip-denied", { sha }) === null) {
          const body = skipDeniedComment(
            sha,
            decision.kind === "not_owner" ? { kind: "not_owner", actor: decision.actor } : { kind: "owner_check_failed" },
          );
          await port.createComment(pr, body);
        }
        logger.info("quiz-skip は無効です。通常どおり出題します", { pr, reason: decision.kind });
      }
    }

    // 2.1-4 シークレット
    if (ctx.llm === null) throw new SecretError("GEMINI_API_KEY", false);
    const key = readStoreKey(ctx.storeKeyB64);

    // 2.1-5 / 6 差分（PR側のコードは checkout しない。API の diff だけ）
    const raw = await port.getDiff(pr);
    const prepared = ctx.ab.prepareDiff(raw, config);
    comments = await port.listComments(pr);

    // patch が省略されたファイル（大きすぎる差分）が出題の対象に残っているなら、「変更なし」にしない（fail-open 防止）
    // 切り詰め前の差分で判定する（切り詰めで落ちたファイルも、変更が無いことにはならない）
    const isSkipped = config.skipPaths.length === 0 ? () => false : picomatch(config.skipPaths, { dot: true });
    const omittedKept = omittedPatchPaths(raw).filter((f) => !isSkipped(f));
    if (omittedKept.length > 0) {
      logger.warn("差分が大きすぎて一部のファイルの内容を取得できませんでした", { pr, files: omittedKept.length });
      if (!prepared.meaningful) {
        throw new PrQuizError("internal", "diff unavailable: patch omitted for large files");
      }
    }

    if (!prepared.meaningful) {
      await supersedeOld(ctx, pr, comments, sha, null);
      await port.setStatus(sha, { state: "success", reason: "no_meaningful_change" }, ctx.runUrl);
      logger.info("説明対象の変更がないため success にしました", { pr, changedLines: prepared.changedLines });
      return { exitCode: 0, outcome: "no_meaningful_change" };
    }

    // 2.1-7 同じ SHA の有効なヘッダーがある（再実行・reopen）→ 作り直さない
    const existing = findCurrentHeader(comments, sha);
    let alsoSupersede: string | null = null;
    if (existing !== null) {
      let quiz: SecretQuiz | null = null;
      try {
        quiz = openQuiz(existing.storeData ?? "", { repo: ctx.repo, pr, headSha: sha, quizId: existing.quizId }, key);
      } catch (err) {
        if (!(err instanceof StoreError)) throw err;
        logger.warn("既存のクイズの暗号ブロックを読めないため、作り直します", { pr });
      }
      if (quiz !== null) {
        guard = new LeakGuard(quiz);
        targetUrl = commentUrl(ctx, pr, existing.comment);
        return await resumeExisting(ctx, pull, existing, quiz, comments, guard);
      }
      alsoSupersede = existing.quizId;
    }

    // 2.1-8 古いクイズを無効にする
    await supersedeOld(ctx, pr, comments, sha, alsoSupersede);

    // 2.1-9 出題
    const quiz = await ctx.ab.generateQuiz(
      {
        repo: ctx.repo,
        pr,
        headSha: sha,
        title: pull.title,
        body: pull.body.slice(0, 2000),
        // patch が省略されたファイルがあれば、一部のファイルだけから出題したことをヘッダーとプロンプトに出す
        diff: omittedKept.length > 0 ? { ...prepared, truncated: true } : prepared,
      },
      ctx.llm,
      config,
      { randomId: () => ctx.randomId(), now: () => ctx.clock.now() },
    );
    guard = new LeakGuard(quiz);

    // 2.10 書く前に、まだ今の head SHA か確かめる（出題の run 同士の競合）
    const fresh = await port.getPull(pr);
    if (fresh.state === "closed" || fresh.headSha !== sha) {
      logger.info("出題中に head が進んだため、投稿しません", { pr });
      return { exitCode: 0, outcome: "stale" };
    }

    const headerId = await postQuiz(ctx, pull, quiz, prepared.touchesWorkflows, key, guard);
    targetUrl = commentUrl(ctx, pr, headerId);
    await resolveTransientFailures(ctx, pr, comments, "generate", sha, quiz.model);
    logger.info("出題しました", { pr, questions: quiz.questions.length });
    return { exitCode: 0, outcome: "quiz_posted" };
  } catch (err) {
    return handleFailure(ctx, err, {
      pr,
      sha,
      phase: "generate",
      guard,
      model: config.model,
      ...(targetUrl !== undefined ? { targetUrl } : {}),
    });
  }
}

function unansweredProgress(pub: PublicQuiz): Map<number, ProgressValue> {
  return new Map(pub.questions.map((q) => [q.n, "unanswered" as ProgressValue]));
}

function headerBody(
  ctx: FlowContext,
  pub: PublicQuiz,
  quiz: SecretQuiz,
  progress: Map<number, ProgressValue>,
  links: Map<number, string>,
  state: ReturnType<typeof initialState>,
  storeData: string,
): string {
  const body = buildHeaderBody({
    pub,
    intro: ctx.ab.renderHeaderIntro(pub),
    progress: ctx.ab.renderProgress(pub, progress, [], links),
    fallbackDetails: ctx.ab.renderFallbackDetails(pub),
    model: quiz.model,
    runUrl: ctx.runUrl,
    state,
    storeData,
  });
  if (body.length > HEADER_MAX_CHARS) {
    throw new Error("header is too long");
  }
  return body;
}

function cardBody(ctx: FlowContext, pub: PublicQuiz, n: number, guard: LeakGuard): string {
  const q = pub.questions.find((x) => x.n === n);
  if (q === undefined) throw new Error(`question ${n} not found`);
  const inner = ctx.ab.renderCardResult({ kind: "unanswered" });
  const body = buildCardBody({
    quizId: pub.quizId,
    sha: pub.headSha,
    q,
    total: pub.questions.length,
    resultInner: inner,
    renderCardQuestion: ctx.ab.renderCardQuestion,
  });
  guard.card(body, resultSectionOf(body) ?? inner, [], `card ${n}`);
  return body;
}

/** 2.1-10 ヘッダー → カード（問1から順に）→ ヘッダーにカードへのリンク → Status pending */
async function postQuiz(
  ctx: FlowContext,
  pull: PullInfo,
  quiz: SecretQuiz,
  touchesWorkflows: boolean,
  key: Buffer,
  guard: LeakGuard,
): Promise<number> {
  const { port } = ctx;
  const pr = pull.number;
  const pub = toPublicQuiz(quiz, touchesWorkflows);
  const storeData = sealQuiz(quiz, key);
  const state = initialState();
  const progress = unansweredProgress(pub);

  // 先に全部の本文を作って漏えいチェックを通す（途中で止まって半端に投稿しないため）
  const first = headerBody(ctx, pub, quiz, progress, new Map(), state, storeData);
  guard.general(first, "header");
  const cards = pub.questions.map((q) => ({ n: q.n, body: cardBody(ctx, pub, q.n, guard) }));

  const headerId = await port.createComment(pr, first);
  const links = new Map<number, string>();
  for (const c of cards) {
    const id = await port.createComment(pr, c.body);
    links.set(c.n, commentUrl(ctx, pr, id));
  }
  const withLinks = headerBody(ctx, pub, quiz, progress, links, state, storeData);
  guard.general(withLinks, "header");
  await port.updateComment(headerId, withLinks);
  await port.setStatus(
    quiz.headSha,
    { state: "pending", reason: "awaiting_answer", questionCount: pub.questions.length },
    commentUrl(ctx, pr, headerId),
  );
  return headerId;
}

/** 再実行・reopen: 足りないカードだけ足し、Status を貼り直す */
async function resumeExisting(
  ctx: FlowContext,
  pull: PullInfo,
  header: HeaderRef,
  quiz: SecretQuiz,
  comments: IssueComment[],
  guard: LeakGuard,
): Promise<FlowResult> {
  const { port } = ctx;
  const pr = pull.number;
  const pub = toPublicQuiz(quiz, header.touchesWorkflows);
  const cards = findCards(comments, quiz.quizId);
  const state = readState(header.comment.body, ctx.logger);
  const headerUrl = commentUrl(ctx, pr, header.comment);

  const missing = pub.questions.filter((q) => !cards.has(q.n));
  if (missing.length > 0) {
    const links = new Map<number, string>();
    for (const [n, c] of cards) links.set(n, commentUrl(ctx, pr, c.comment));
    const bodies = missing.map((q) => ({ n: q.n, body: cardBody(ctx, pub, q.n, guard) }));
    for (const b of bodies) {
      const id = await port.createComment(pr, b.body);
      links.set(b.n, commentUrl(ctx, pr, id));
    }
    // カードがそろっていなかった = まだ採点できていないので、進み具合は未回答から
    const body = headerBody(ctx, pub, quiz, unansweredProgress(pub), links, state, header.storeData ?? "");
    guard.general(body, "header");
    await port.updateComment(header.comment.id, body);
    ctx.logger.info("足りないカードを足しました", { pr, added: missing.length });
  }

  if (state.passed) {
    await port.setStatus(quiz.headSha, { state: "success", reason: "passed" }, headerUrl);
    return { exitCode: 0, outcome: "already_passed" };
  }
  await port.setStatus(
    quiz.headSha,
    { state: "pending", reason: "awaiting_answer", questionCount: pub.questions.length },
    headerUrl,
  );
  await resolveTransientFailures(ctx, pr, comments, "generate", quiz.headSha, quiz.model);
  return { exitCode: 0, outcome: missing.length > 0 ? "cards_added" : "already_posted" };
}

/**
 * 2.1-8 / 3.6.7 古いクイズ（別SHA）のヘッダーとカードを「無効」に書き換える。暗号ブロックとチェック欄も消える。
 * alsoQuizId を渡すと、同じ SHA でもそのクイズを無効にする（暗号ブロックが読めないときの作り直し）。
 */
async function supersedeOld(
  ctx: FlowContext,
  pr: number,
  comments: IssueComment[],
  newSha: string,
  alsoQuizId: string | null,
): Promise<void> {
  const olds = findHeaders(comments).filter(
    (h) => h.sha.toLowerCase() !== newSha.toLowerCase() || h.quizId === alsoQuizId,
  );
  for (const h of olds) {
    try {
      await ctx.port.updateComment(h.comment.id, supersededHeaderBody(h.quizId, h.sha, newSha));
      for (const [n, card] of findCards(comments, h.quizId)) {
        await ctx.port.updateComment(card.comment.id, supersededCardBody(h.quizId, n, h.count, newSha));
      }
    } catch (err) {
      ctx.logger.warn("古いクイズを無効にできませんでした", { pr, error: errName(err) });
      throw err;
    }
  }
}
