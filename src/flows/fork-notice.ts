// フォーク通知（SPEC 2.8 b）。workflow_run（base リポジトリの文脈）で動く。
// - PR のコードは checkout も実行もしない。使うのはイベントのメタデータ（head SHA・フォークの owner・ブランチ名）だけ
// - ブランチ名は攻撃者が決められる値なので、データとしてだけ扱う（API のクエリにだけ使い、コメントにもログにも出さない）
// - シークレットは使わない。success にしない（pending fork_no_secrets）
import { forkComment } from "../github/comments.js";
import { findBotComment } from "../github/markers.js";
import { errName } from "./common.js";
import type { ForkNoticeContext, FlowResult } from "./context.js";

export interface ForkNoticeInput {
  /** workflow_run.event（pull_request のときだけ動く） */
  event: string;
  headSha: string;
  headOwner: string;
  /** workflow_run.head_repository.full_name */
  headRepo: string;
  headBranch: string;
}

const SHA_RE = /^[0-9a-f]{40}$/i;
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export async function runForkNoticeFlow(ctx: ForkNoticeContext, input: ForkNoticeInput): Promise<FlowResult> {
  const { port, logger } = ctx;
  if (input.event !== "pull_request") return { exitCode: 0, outcome: "not_pull_request" };
  if (input.headRepo.toLowerCase() === ctx.repo.toLowerCase()) return { exitCode: 0, outcome: "not_fork" };
  if (!SHA_RE.test(input.headSha) || !OWNER_RE.test(input.headOwner) || input.headBranch === "") {
    logger.warn("フォーク通知: イベントの値が想定外の形なので何もしません");
    return { exitCode: 0, outcome: "invalid_input" };
  }

  try {
    const pulls = await port.listOpenPullsByHead({ headOwner: input.headOwner, headBranch: input.headBranch });
    const targets = pulls.filter(
      (p) =>
        p.state === "open" &&
        p.headSha.toLowerCase() === input.headSha.toLowerCase() &&
        p.headRepo.toLowerCase() === input.headRepo.toLowerCase() &&
        p.baseRepo.toLowerCase() === ctx.repo.toLowerCase(),
    );
    if (targets.length === 0) {
      logger.info("フォーク通知: head SHA が一致する open なPRが見つかりません");
      return { exitCode: 0, outcome: "no_pull" };
    }
    for (const p of targets) {
      const comments = await port.listComments(p.number);
      if (findBotComment(comments, "fork", { sha: p.headSha }) === null) {
        await port.createComment(p.number, forkComment(p.headSha, ctx.runUrl));
      }
      await port.setStatus(p.headSha, { state: "pending", reason: "fork_no_secrets" }, ctx.runUrl);
      logger.info("フォーク通知を出しました", { pr: p.number });
    }
    return { exitCode: 0, outcome: "notified" };
  } catch (err) {
    logger.error("フォーク通知を出せませんでした", { error: errName(err) });
    return { exitCode: 1, outcome: "error" };
  }
}
