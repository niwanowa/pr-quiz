// 合格・形式エラー・429・その他エラー・quiz-skip・無効化・フォーク通知の本文（SPEC 3.6.3〜3.6.9）と、
// 投稿・編集の直前の漏えいチェック（SPEC 6.3「投稿前の漏えいチェックを全コメントに通す」）。
// 例外メッセージやスタックは PR に出さない（固定の文言だけ）。
import { LeakError } from "../shared/errors.js";
import { findLeak, secretsOf } from "../shared/leak.js";
import type { ErrorCode, HintLevel, Phase, SecretQuiz } from "../shared/types.js";
import { formatMarker, withoutStoreMarker } from "./markers.js";

function sha7(sha: string): string {
  return sha.slice(0, 7);
}

function runLink(runUrl: string): string {
  return `[run](${runUrl})`;
}

// ---- 漏えいガード ----

/**
 * quiz が分かっているときの漏えいチェック。null（出題前のエラーなど）なら秘密が無いので何もしない。
 * - general: ヘッダー・合格・エラー・skip・429 など（選択肢の文も禁止）
 * - card: カード全体（選択肢の文はカードに出てよい）+ 結果欄だけを別に（選択肢の文は禁止）
 */
export class LeakGuard {
  constructor(private readonly quiz: SecretQuiz | null) {}

  general(body: string, what: string): void {
    if (this.quiz === null) return;
    this.check(withoutStoreMarker(body), secretsOf(this.quiz, { includeChoiceTexts: true }), what);
  }

  /** allowedHints: 結果欄に出してよいヒント（段階1 → [{n,1}]、段階2 → [{n,1},{n,2}]） */
  card(body: string, resultInner: string, allowedHints: Array<{ n: number; level: HintLevel }>, what: string): void {
    if (this.quiz === null) return;
    this.check(withoutStoreMarker(body), secretsOf(this.quiz, { includeChoiceTexts: false, allowedHints }), what);
    this.check(resultInner, secretsOf(this.quiz, { includeChoiceTexts: true, allowedHints }), `${what} (result)`);
  }

  private check(body: string, needles: string[], what: string): void {
    const hit = findLeak(body, needles);
    // 見つかった文そのものはログにも例外にも入れない
    if (hit !== null) throw new LeakError(`leak guard blocked ${what}`);
  }
}

/** 結果欄に出してよいヒントの (n, level) */
export function allowedHintsFor(n: number, level: HintLevel | null): Array<{ n: number; level: HintLevel }> {
  if (level === null) return [];
  return level === 1 ? [{ n, level: 1 }] : [{ n, level: 1 }, { n, level: 2 }];
}

// ---- 合格（3.6.3） ----

export function passComment(quizId: string, sha: string, passBody: string, runUrl: string): string {
  return [
    formatMarker("pass", { quiz: quizId, sha }),
    passBody.trim(),
    "",
    `<sub>pr-quiz · ${runLink(runUrl)}</sub>`,
  ].join("\n") + "\n";
}

// ---- 回答の形式エラー（3.6.5） ----

export function parseErrorComment(quizId: string, parseErrorBody: string): string {
  return `${formatMarker("parse-error", { quiz: quizId })}\n${parseErrorBody.trim()}\n`;
}

// ---- 429（3.6.4） ----

export interface RateLimitInput {
  phase: Phase;
  sha: string;
  model: string;
  runUrl: string;
  attempts: number;
  daily: boolean;
}

export function rateLimitComment(i: RateLimitInput): string {
  const what = i.phase === "generate" ? "出題中" : "採点中";
  const happened = i.daily
    ? "1日の無料枠の上限に達しました"
    : `${what}に Gemini API が 429（リクエストが多すぎる）を返しました。${i.attempts}回、間をあけて再試行しましたが通りませんでした`;
  const firstStep = i.phase === "generate"
    ? "数分待ってから、Actions のこの run を「Re-run jobs」してください（またはもう一度push）"
    : "数分待ってから、Actions のこの run を「Re-run jobs」してください。または、どれかのカードのチェックを付け直す（同じ答えでもかまいません）か、記述・`## 回答` のコメントをもう一度投稿してください";
  return [
    formatMarker("ratelimit", { phase: i.phase, sha: i.sha, state: "open" }),
    "## Gemini API のレート制限で止まっています",
    "",
    `- 何が起きたか: ${happened}`,
    "- いまの状態: `pr-quiz` は **pending のまま**です。自動で合格にはしません",
    "- 次にやること:",
    `  - ${firstStep}`,
    "  - 1日の無料枠を使い切った表示のときは、枠がリセットされてから再実行してください",
    "  - 急ぐときは、リポジトリのオーナーが `quiz-skip` ラベルを付けると通せます",
    "",
    `<sub>pr-quiz · ${i.model} · ${runLink(i.runUrl)}</sub>`,
  ].join("\n") + "\n";
}

export function rateLimitResolvedComment(phase: Phase, sha: string, model: string, runUrl: string): string {
  return [
    formatMarker("ratelimit", { phase, sha, state: "resolved" }),
    "## Gemini API のレート制限（解消しました）",
    "",
    "その後の再実行で処理できました。",
    "",
    `<sub>pr-quiz · ${model} · ${runLink(runUrl)}</sub>`,
  ].join("\n") + "\n";
}

// ---- その他のエラー（3.6.6） ----

export type ErrorDetail =
  | { kind: "missing_secret"; name: "GEMINI_API_KEY" | "QUIZ_STORE_KEY" }
  | { kind: "invalid_secret"; name: "QUIZ_STORE_KEY" }
  | { kind: "http"; status: number }
  | { kind: "none" };

export interface ErrorCommentInput {
  phase: Phase;
  sha: string;
  code: ErrorCode;
  detail?: ErrorDetail;
  runUrl: string;
}

function errorReason(code: ErrorCode, detail: ErrorDetail): string {
  switch (code) {
    case "missing_secret":
      if (detail.kind === "invalid_secret") {
        return `\`${detail.name}\` の形式が正しくありません（32バイトの乱数を base64 にした値を設定してください）`;
      }
      if (detail.kind === "missing_secret") return `\`${detail.name}\` が設定されていません`;
      return "シークレットが設定されていません";
    case "invalid_quiz":
      return "問題の自動チェックに2回落ちました";
    case "llm_error":
      return detail.kind === "http"
        ? `Gemini API がエラーを返しました（HTTP ${detail.status}）`
        : "Gemini API の応答を読めませんでした";
    case "store_error":
      return "暗号ブロックを読めませんでした";
    case "no_quiz":
      return "この commit 用の問題がまだありません";
    case "leak_guard":
      return "安全のため投稿を止めました（問題やヒントの秘密がコメントに混ざるおそれがありました）";
    case "internal":
      return "そのほかのエラーが起きました（詳しくは run のログを見てください）";
  }
}

function errorNextStep(code: ErrorCode): string {
  switch (code) {
    case "missing_secret":
      return "リポジトリの Settings → Secrets and variables → Actions で設定してから、run を再実行してください";
    case "invalid_quiz":
    case "llm_error":
    case "leak_guard":
    case "internal":
      return "Actions のこの run を「Re-run jobs」してください（またはもう一度push）";
    case "store_error":
      return "新しいpushをするか、出題の run を再実行してください（問題を作り直します）";
    case "no_quiz":
      return "出題が終わるまで待ってから、もう一度答えてください。出題の run が失敗しているときは、それを再実行してください";
  }
}

export function errorComment(i: ErrorCommentInput): string {
  const detail = i.detail ?? { kind: "none" };
  return [
    formatMarker("error", { phase: i.phase, sha: i.sha, code: i.code }),
    "## pr-quiz を実行できませんでした",
    "",
    `- 理由: ${errorReason(i.code, detail)}`,
    "- いまの状態: `pr-quiz` は **pending のまま**です。自動で合格にはしません",
    `- 次にやること: ${errorNextStep(i.code)}`,
    "",
    `<sub>pr-quiz · ${runLink(i.runUrl)}</sub>`,
  ].join("\n") + "\n";
}

/**
 * llm_error（Gemini API のエラー）が、その後の同じ phase の再実行で解消したときの本文（#6）。
 * 429 の解消（rateLimitResolvedComment）と同じ扱い。マーカーは code を残し state=resolved を足す。
 */
export function llmErrorResolvedComment(phase: Phase, sha: string, runUrl: string): string {
  return [
    formatMarker("error", { phase, sha, code: "llm_error", state: "resolved" }),
    "## pr-quiz を実行できませんでした（解消しました）",
    "",
    "その後の再実行で処理できました。",
    "",
    `<sub>pr-quiz · ${runLink(runUrl)}</sub>`,
  ].join("\n") + "\n";
}

// ---- quiz-skip（3.6.8） ----

/** actor はタイムラインの actor.login。マーカーの値に入れるので空白などは落とす */
function markerSafe(s: string): string {
  const t = s.replace(/[^A-Za-z0-9_.\[\]-]/g, "");
  return t === "" ? "unknown" : t;
}

/** Markdown に入れる login（GitHub の login は英数とハイフン。bot は [bot]）。それ以外の文字は落とす */
export function safeLogin(s: string): string {
  return markerSafe(s);
}

export function skipComment(sha: string, actor: string): string {
  const a = safeLogin(actor);
  return [
    formatMarker("skip", { sha, by: markerSafe(actor) }),
    "## quiz-skip で通しました",
    "",
    `リポジトリのオーナー（${a}）が \`quiz-skip\` ラベルを付けたため、commit \`${sha7(sha)}\` の \`pr-quiz\` を success にしました。`,
  ].join("\n") + "\n";
}

export type SkipDeniedReason = { kind: "not_owner"; actor: string } | { kind: "owner_check_failed" };

/** オーナー以外が付けた・判定できなかったときの1行（skip マーカーは付けない。二重投稿を防ぐ印だけ付ける） */
export function skipDeniedComment(sha: string, reason: SkipDeniedReason): string {
  const line = reason.kind === "not_owner"
    ? `\`quiz-skip\` はリポジトリのオーナーが付けたときだけ有効です（付けた人: ${safeLogin(reason.actor)}）。通常どおり出題します。`
    : "オーナー判定ができなかったため、quiz-skip は無効です。通常どおり出題します。";
  return `${formatMarker("skip-denied", { sha })}\n${line}\n`;
}

// ---- 無効化（3.6.7） ----

export function supersededHeaderBody(quizId: string, oldSha: string, newSha: string): string {
  return [
    formatMarker("quiz-superseded", { id: quizId, sha: oldSha, by: newSha }),
    "## PR理解度クイズ（無効）",
    "",
    `新しいpush（commit \`${sha7(newSha)}\`）があったため、この問題は無効になりました。新しい問題は下のコメントです。`,
  ].join("\n") + "\n";
}

export function supersededCardBody(quizId: string, n: number, total: number, newSha: string): string {
  return [
    formatMarker("card-superseded", { quiz: quizId, n, by: newSha }),
    `### 問${n} / ${total}（無効）`,
    "",
    `新しいpush（commit \`${sha7(newSha)}\`）があったため、この問題は無効になりました。`,
  ].join("\n") + "\n";
}

// ---- フォークPR（3.6.9） ----

export function forkComment(sha: string, runUrl: string): string {
  return [
    formatMarker("fork", { sha }),
    "## pr-quiz を実行できません（フォークからのPR）",
    "",
    "- 理由: フォークからのPRには、GitHub の仕様でリポジトリのシークレット（`GEMINI_API_KEY` など）が渡りません。キーが無いので、クイズを作れません",
    "- いまの状態: `pr-quiz` は **pending のまま**です。自動で合格にはしません",
    "- 次にやること: リポジトリのオーナーがこのブランチを取り込み、同じリポジトリのブランチからPRを開き直すと、クイズが出ます",
    "",
    `<sub>pr-quiz · ${runLink(runUrl)}</sub>`,
  ].join("\n") + "\n";
}

/** フォークの pull_request run で ::error とサマリーに出す文言（2.8 a） */
export const FORK_ERROR_TITLE = "pr-quiz";
export const FORK_ERROR_MESSAGE = "フォークからのPRにはシークレットが渡らないため、クイズを実行できません。";
export function forkSummary(): string {
  return [
    "## pr-quiz を実行できません（フォークからのPR）",
    "",
    FORK_ERROR_MESSAGE,
    "",
    "- `pr-quiz` のチェックは合格になりません（pending のまま）",
    "- リポジトリのオーナーがこのブランチを取り込み、同じリポジトリのブランチからPRを開き直すと、クイズが出ます",
    "",
  ].join("\n");
}
