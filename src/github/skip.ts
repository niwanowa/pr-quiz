// quiz-skip の判定（SPEC 2.6）。
// ラベルが今付いていて、タイムラインで最後の labeled（skipLabel）の actor.login がオーナー（isRepoOwner）のときだけ有効。
import type { QuizConfig } from "../shared/config.js";
import type { GitHubPort, LabelEvent, Logger, PullInfo, RepoOwner } from "../shared/ports.js";
import { checkRepoOwner } from "./owner.js";

export type SkipDecision =
  | { kind: "not_labeled" }
  | { kind: "owner"; actor: string }
  | { kind: "not_owner"; actor: string }
  | { kind: "owner_check_failed"; actor: string };

export async function isOwnerSkip(
  pull: Pick<PullInfo, "labels">,
  events: LabelEvent[],
  owner: RepoOwner,
  port: GitHubPort,
  config: Pick<QuizConfig, "skipLabel">,
  logger?: Logger,
): Promise<SkipDecision> {
  const label = config.skipLabel;
  if (!pull.labels.includes(label)) return { kind: "not_labeled" };

  const labeled = events
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.event === "labeled" && e.label === label)
    .sort((a, b) => {
      const d = Date.parse(a.e.createdAt) - Date.parse(b.e.createdAt);
      return d !== 0 ? d : a.i - b.i;
    });
  const last = labeled[labeled.length - 1]?.e;
  if (last === undefined) {
    // ラベルはあるのに labeled のイベントが見つからない → 誰が付けたか分からないので無効
    logger?.warn("quiz-skip: labeled イベントが見つからないため無効とします");
    return { kind: "owner_check_failed", actor: "" };
  }
  const check = await checkRepoOwner({ login: last.actor, type: last.actorType }, owner, port, logger);
  if (check.owner) return { kind: "owner", actor: last.actor };
  if (check.failed) return { kind: "owner_check_failed", actor: last.actor };
  return { kind: "not_owner", actor: last.actor };
}
