// エントリ: issue_comment（answer ジョブ）。exit 0 正常 / 1 エラー / 2 レート制限
import { runCommentFlow, type IssueCommentEvent } from "../flows/comment.js";
import { buildFlowContext, runEntry } from "../flows/runtime.js";
import { abDeps } from "./deps.js";

process.exitCode = await runEntry(process.env, ["issue_comment"], (logger, payload) =>
  runCommentFlow(buildFlowContext(process.env, abDeps, logger, payload), payload as unknown as IssueCommentEvent),
);
