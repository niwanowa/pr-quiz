import { describe, expect, it } from "vitest";
import { DESCRIPTION_MAX, statusPayload } from "../../src/github/status.js";
import type { PendingReason, StatusUpdate, SuccessReason } from "../../src/shared/types.js";

describe("status", () => {
  it("SPEC 3.7 の description", () => {
    const cases: Array<[StatusUpdate, string, string]> = [
      [{ state: "pending", reason: "awaiting_answer", questionCount: 3 }, "pending", "クイズに回答してください（3問）"],
      [{ state: "pending", reason: "partially_answered" }, "pending", "回答待ち: 未回答の問があります"],
      [{ state: "pending", reason: "grading" }, "pending", "採点中"],
      [{ state: "pending", reason: "failed_attempt" }, "pending", "不合格: カードのヒントを見て答え直してください"],
      [{ state: "pending", reason: "draft" }, "pending", "ドラフト中: Ready for review で出題します"],
      [{ state: "pending", reason: "rate_limited" }, "pending", "Geminiのレート制限: 再実行待ち"],
      [{ state: "pending", reason: "error" }, "pending", "エラー: PRのコメントを見てください"],
      [{ state: "pending", reason: "fork_no_secrets" }, "pending", "フォークPR: キーが無いためクイズを実行できません"],
      [{ state: "success", reason: "passed" }, "success", "合格（全問正解）"],
      [{ state: "success", reason: "owner_skip", actor: "alice" }, "success", "quiz-skip（alice）"],
      [{ state: "success", reason: "no_meaningful_change" }, "success", "説明対象の変更なし"],
    ];
    for (const [u, state, desc] of cases) expect(statusPayload(u)).toEqual({ state, description: desc });
  });

  it("success は3つの理由だけ（型と実行時の両方）", () => {
    const reasons: SuccessReason[] = ["passed", "owner_skip", "no_meaningful_change"];
    expect(reasons.map((r) => statusPayload({ state: "success", reason: r }).state)).toEqual(["success", "success", "success"]);
    // @ts-expect-error 型で success の理由を縛っている
    const bad: StatusUpdate = { state: "success", reason: "rate_limited" };
    expect(() => statusPayload(bad)).toThrow();
    // @ts-expect-error failure state は作れない
    const fail: StatusUpdate = { state: "failure", reason: "error" };
    expect(fail.state).toBe("failure");
    const pendings: PendingReason[] = ["awaiting_answer", "partially_answered", "grading", "failed_attempt", "draft", "rate_limited", "error", "fork_no_secrets"];
    for (const p of pendings) expect(statusPayload({ state: "pending", reason: p }).state).toBe("pending");
  });

  it("description は140文字以内", () => {
    const d = statusPayload({ state: "success", reason: "owner_skip", actor: "x".repeat(300) }).description;
    expect([...d].length).toBeLessThanOrEqual(DESCRIPTION_MAX);
  });
});
