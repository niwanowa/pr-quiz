// エントリ: pull_request（generate ジョブ）。exit 0 正常 / 1 エラー（フォーク含む）/ 2 レート制限
import { runPullRequestFlow, type PullRequestEvent } from "../flows/pull-request.js";
import { buildFlowContext, runEntry } from "../flows/runtime.js";
import { abDeps } from "./deps.js";

process.exitCode = await runEntry(process.env, ["pull_request"], (logger, payload) =>
  runPullRequestFlow(buildFlowContext(process.env, abDeps, logger, payload), payload as unknown as PullRequestEvent),
);
