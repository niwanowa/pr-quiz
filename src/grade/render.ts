// カードの結果欄・ヘッダーの進み具合・合格・形式エラーの本文（SPEC 3.6.1 / 3.6.2 / 3.6.3 / 3.6.5）。純関数。
// マーカー・結果欄の印・`<sub>` 行は C が付ける。採点モデルの自由文は受け取らない（MissingKind の固定文言だけ）。
import { renderAnswerTemplate } from "../shared/template.js";
import { sanitizeChoiceText } from "../questions/render.js";
import type {
  CardProblemCode, CardResultView, HintLevel, ParseProblem, ProgressValue, PublicQuiz,
} from "../shared/types.js";
import { MISSING_KIND_LABELS } from "./labels.js";

export { MISSING_KIND_LABELS };

/** 結果欄の「状態」の固定文言（problem） */
export const CARD_PROBLEM_TEXT: Readonly<Record<Exclude<CardProblemCode, "unauthorized">, string>> = {
  multiple_checked: "チェックは1つだけにしてください（いまは未回答として扱っています）",
  empty_free: "答えが空です（いまは未回答として扱っています）",
  tampered: "カードの本文が変更されたため、この問の回答をリセットしました",
  choice_answered_by_comment: "この問は選択肢です。カードのチェックで答えてください",
  unknown_question: "この問への答えを読み取れませんでした",
};

/** ヘッダーの進み具合の値の固定文言 */
export const PROGRESS_TEXT: Readonly<Record<ProgressValue, string>> = {
  unanswered: "未回答",
  answered: "回答済み",
  problem: "形式エラー（カードを見てください）",
  grading: "採点中",
  grading_rate_limited: "採点待ち（レート制限）",
  pass: "正解",
  fail: "要見直し（ヒントあり）",
  locked: "合格済み",
};

const HINT_LABEL: Readonly<Record<HintLevel, string>> = { 1: "ヒント（弱）", 2: "ヒント（やや強い）" };

/** GitHub の login として安全な文字だけ残す（Markdown・メンション・リンクにならないように） */
function safeLogin(login: string | undefined): string {
  const s = (login ?? "").replace(/[^A-Za-z0-9\-_.[\]]/g, "").slice(0, 64);
  return s === "" ? "不明" : s;
}

/** 1行にそろえる（改行を空白に） */
function oneLine(s: string): string {
  return s.replace(/\s*\r?\n\s*/g, " ").trim();
}

function code(s: string): string {
  return `\`${s.replace(/`/g, "")}\``;
}

function fallbackNote(commentId: number | undefined): string {
  if (commentId === undefined) return "";
  const id = Math.trunc(commentId);
  return `（[\`## 回答\` コメント](#issuecomment-${id}) の答えで採点しました）`;
}

/**
 * カードの結果欄の中身（`<!-- pr-quiz:result -->` 〜 `<!-- /pr-quiz:result -->` の間。印は付けない）。
 * fail のときだけ見る場所・その段階のヒント・記述なら足りない観点を出す。点数や合計は出さない。
 * opts.n を渡すと、記述の答え直しの案内に `問N:` を入れる（無ければ問番号を書かない言い方にする）。
 */
export function renderCardResult(view: CardResultView, opts: { n?: number } = {}): string {
  switch (view.kind) {
    case "unanswered":
      return "**状態**: 未回答";
    case "answered":
      return "**状態**: 回答済み（全問そろうと採点します）";
    case "problem":
      if (view.code === "unauthorized") {
        return `**状態**: 回答できるのはPR作者かリポジトリのオーナーだけです（編集した人: ${safeLogin(view.sender)}）`;
      }
      return `**状態**: ${CARD_PROBLEM_TEXT[view.code]}`;
    case "pass":
      return `**結果**: 正解です（${view.attempt}回目の採点）${fallbackNote(view.viaFallbackCommentId)}`;
    case "locked":
      return "**結果**: 合格済みです。この commit では、答えを変えても採点し直しません";
    case "fail": {
      const lines = [
        `**結果**: まだ正解ではありません（${view.attempt}回目の採点）${fallbackNote(view.viaFallbackCommentId)}`,
        "",
      ];
      if (view.lookAt.length > 0) lines.push(`- 見る場所: ${view.lookAt.map((p) => code(sanitizeChoiceText(p))).join("、")}`);
      if (view.questionKind === "free" && view.missingKinds.length > 0) {
        const labels = [...new Set(view.missingKinds)].map((k) => MISSING_KIND_LABELS[k]).filter((x) => x !== undefined);
        if (labels.length > 0) lines.push(`- 足りない観点: ${labels.join("、")}`);
      }
      // モデルが作った文なので、HTML コメント（結果欄の印の偽物）とチェックボックスを無害化して1行にする
      lines.push(`- ${HINT_LABEL[view.hintLevel]}: ${sanitizeChoiceText(view.hint)}`);
      lines.push("");
      if (view.viaFallbackCommentId !== undefined) {
        lines.push("`## 回答` のコメントで全問をもう一度書くか、カードで答え直してください。");
      } else if (view.questionKind === "choice") {
        lines.push("チェックを付け直してください。全問そろったところで、もう一度採点します。");
      } else {
        const prefix = opts.n !== undefined ? code(`問${opts.n}:`) : "問番号とコロン（例 `問3:`）";
        lines.push(
          `このカードを引用するか ${prefix} で始めて、新しいコメントで答え直してください（自分の回答コメントを編集してもかまいません）。`,
        );
      }
      return lines.join("\n");
    }
  }
}

/** ヘッダーのお知らせの1行 */
export function renderNotice(codeName: "choice_answered_by_comment" | "unknown_question", n: number): string {
  if (codeName === "choice_answered_by_comment") return `問${n} は選択肢です。カードのチェックで答えてください`;
  return `問${n} はこのクイズにありません。問番号を確かめてください`;
}

/**
 * ヘッダーの進み具合とお知らせ。`**進み具合**` の見出し + 各問1行（links があれば `- [問N](url): 値`）。
 * お知らせは下に最大3行。点数や「n問中m問」は出さない。
 */
export function renderProgress(
  pub: PublicQuiz,
  progress: Map<number, ProgressValue>,
  notices: string[],
  links?: Map<number, string>,
): string {
  const lines = ["**進み具合**"];
  for (const q of pub.questions) {
    const value = PROGRESS_TEXT[progress.get(q.n) ?? "unanswered"];
    const url = links?.get(q.n);
    lines.push(url !== undefined ? `- [問${q.n}](${url.replace(/[\s()]/g, "")}): ${value}` : `- 問${q.n}: ${value}`);
  }
  const shown = notices.map(oneLine).filter((s) => s !== "").slice(0, 3);
  if (shown.length > 0) {
    lines.push("", "**お知らせ**", ...shown.map((s) => `- ${s}`));
  }
  return lines.join("\n");
}

/** 合格コメントの本文（3.6.3。マーカーと `<sub>` 行は C が付ける） */
export function renderPassBody(pub: PublicQuiz): string {
  return [
    "## 合格",
    "",
    `全問正解です。commit ${code(pub.headSha.slice(0, 7))} の \`pr-quiz\` を success にしました。`,
    "新しいpushがあると、もう一度出題されます。",
  ].join("\n");
}

/** 形式エラーの元の文字列を、短く安全な形にする（Markdown・メンション・改行を出さない） */
function safeRaw(raw: string | undefined): string {
  return (raw ?? "").replace(/[\r\n`<>[\]()*_~|\\@#!]/g, "").trim().slice(0, 10);
}

function problemLine(p: ParseProblem, pub: PublicQuiz): string {
  const range = pub.questions.length > 0
    ? `問${pub.questions[0]!.n}〜問${pub.questions[pub.questions.length - 1]!.n}`
    : "";
  switch (p.code) {
    case "missing":
      return p.n === null ? "答えが見つかりません" : `問${p.n}: 答えが見つかりません`;
    case "invalid_choice":
      return `問${p.n ?? "?"}: 「${safeRaw(p.raw)}」は選択肢にありません（A〜Dで答えてください）`;
    case "empty_free":
      return `問${p.n ?? "?"}: 答えが空です`;
    case "unknown_question":
      return `問${p.n ?? safeRaw(p.raw)}: この番号の問はありません（${range} で答えてください）`;
    case "duplicate":
      return `問${p.n ?? "?"}: 答えが2つ以上あります（1つにしてください）`;
  }
}

/** フォールバック `## 回答` の形式エラーコメントの本文（3.6.5。マーカーは C が付ける） */
export function renderParseErrorBody(problems: ParseProblem[], pub: PublicQuiz): string {
  const sorted = [...problems].sort((a, b) => (a.n ?? Infinity) - (b.n ?? Infinity));
  return [
    "## 回答を読み取れませんでした（回数には数えていません）",
    "",
    ...sorted.map((p) => `- ${problemLine(p, pub)}`),
    "",
    "次の形で、全問をもう一度書いてください（カードのチェックと記述のコメントで答えてもかまいません）。",
    "",
    renderAnswerTemplate(pub.questions.map((q) => q.n)),
  ].join("\n");
}
