// エントリ: フォーク通知（workflow_run、base リポジトリの文脈。シークレット無し）。
// head SHA・フォークの owner・ブランチ名は env（PR_QUIZ_FORK_*）で受け取る。無ければイベントの payload から読む。
// ブランチ名はデータとしてだけ扱う（シェルにもログにも出さない）。
import { runForkNoticeFlow } from "../flows/fork-notice.js";
import { buildForkNoticeContext, runEntry } from "../flows/runtime.js";

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

process.exitCode = await runEntry(process.env, ["workflow_run"], (logger, payload) => {
  const wr = (payload.workflow_run ?? {}) as Record<string, unknown>;
  const headRepo = (wr.head_repository ?? {}) as { full_name?: unknown; owner?: { login?: unknown } };
  const env = process.env;
  return runForkNoticeFlow(buildForkNoticeContext(env, logger), {
    event: env.PR_QUIZ_FORK_EVENT || str(wr.event),
    headSha: env.PR_QUIZ_FORK_HEAD_SHA || str(wr.head_sha),
    headOwner: env.PR_QUIZ_FORK_HEAD_OWNER || str(headRepo.owner?.login),
    headRepo: env.PR_QUIZ_FORK_HEAD_REPO || str(headRepo.full_name),
    headBranch: env.PR_QUIZ_FORK_HEAD_BRANCH || str(wr.head_branch),
  });
});
