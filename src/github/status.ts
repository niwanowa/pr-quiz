// StatusUpdate → Commit Status の state / description（SPEC 3.7）。
// success は SuccessReason（passed / owner_skip / no_meaningful_change）付きでしか作れない（型で縛る）。
// failure / error state は使わない。
import type { PendingReason, StatusUpdate, SuccessReason } from "../shared/types.js";

export const DESCRIPTION_MAX = 140;

export interface StatusPayload {
  state: "success" | "pending";
  description: string;
}

const PENDING: Record<PendingReason, (count?: number) => string> = {
  awaiting_answer: (count) => (count === undefined ? "クイズに回答してください" : `クイズに回答してください（${count}問）`),
  partially_answered: () => "回答待ち: 未回答の問があります",
  grading: () => "採点中",
  failed_attempt: () => "不合格: カードのヒントを見て答え直してください",
  draft: () => "ドラフト中: Ready for review で出題します",
  rate_limited: () => "Geminiのレート制限: 再実行待ち",
  error: () => "エラー: PRのコメントを見てください",
  fork_no_secrets: () => "フォークPR: キーが無いためクイズを実行できません",
};

const SUCCESS: Record<SuccessReason, (actor?: string) => string> = {
  passed: () => "合格（全問正解）",
  owner_skip: (actor) => `quiz-skip（${actor ?? "owner"}）`,
  no_meaningful_change: () => "説明対象の変更なし",
};

function clip(s: string): string {
  const chars = [...s];
  return chars.length <= DESCRIPTION_MAX ? s : `${chars.slice(0, DESCRIPTION_MAX - 1).join("")}…`;
}

export function statusPayload(update: StatusUpdate): StatusPayload {
  if (update.state === "success") {
    const reason: SuccessReason = update.reason;
    // 実行時にも3つ以外を拒む（型を外から崩されたときの防御）
    if (!Object.hasOwn(SUCCESS, reason)) throw new Error("invalid success reason");
    return { state: "success", description: clip(SUCCESS[reason](update.actor)) };
  }
  const reason: PendingReason = update.reason;
  if (!Object.hasOwn(PENDING, reason)) throw new Error("invalid pending reason");
  const fn = PENDING[reason];
  return { state: "pending", description: clip(fn(update.questionCount)) };
}
