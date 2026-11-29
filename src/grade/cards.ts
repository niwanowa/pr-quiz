// 選択肢カードのチェック欄の読み取りと、カードの編集の分類（SPEC 2.2 (1) / 2.3-3(a) / 3.6.1）。純関数。
import type { CardEditKind, ChoiceCardState, ChoiceId, PublicQuestion } from "../shared/types.js";
import { stripResultSection, toLf } from "./text.js";

/** チェック欄の行 `- [ ] X. ` / `- [x] X. ` / `- [X] X. `（X は A〜D、行頭の空白は可） */
const CHECKBOX_LINE_RE = /^([ \t]*- \[)([ xX])(\] ([A-D])\. )/;

/**
 * 選択肢カードの今の本文から、チェック欄を読む。
 * - 数えるのはチェック欄の行だけ。結果欄の中は無視する
 * - 1つ → answered、0 → unanswered、2つ以上 → multiple_checked（どれか1つを選ばない）
 */
export function parseChoiceCard(
  body: string,
  q: Extract<PublicQuestion, { kind: "choice" }>,
): ChoiceCardState {
  const ids = new Set<string>(q.choices.map((c) => c.id));
  const checked: ChoiceId[] = [];
  for (const line of toLf(stripResultSection(body)).split("\n")) {
    const m = CHECKBOX_LINE_RE.exec(line);
    if (m && m[2] !== " " && ids.has(m[4]!)) checked.push(m[4] as ChoiceId);
  }
  if (checked.length === 0) return { status: "unanswered" };
  if (checked.length === 1) return { status: "answered", choice: checked[0]! };
  return { status: "multiple_checked" };
}

/** 比べるための形: 改行コードを LF に、末尾の空白を除く */
function canonical(body: string): string {
  return toLf(body).replace(/\s+$/, "");
}

/** チェック欄の [x]/[X] を全部 [ ] にそろえる */
function uncheckAll(body: string): string {
  return body
    .split("\n")
    .map((line) => line.replace(CHECKBOX_LINE_RE, "$1 $3"))
    .join("\n");
}

/**
 * カードの edited で、編集前（changes.body.from）と編集後を比べる。
 * - チェック欄の [ ]/[x]/[X] を全部 [ ] にそろえて一致 → checkbox_only（生の本文も同じなら no_change）
 * - それ以外の違い（問題文・選択肢の文・結果欄の中を含む）→ tampered
 * - 改行コード（CRLF/LF）と本文末尾の空白の違いは同じとみなす
 */
export function classifyCardEdit(from: string, to: string): CardEditKind {
  const a = canonical(from);
  const b = canonical(to);
  if (a === b) return "no_change";
  return uncheckAll(a) === uncheckAll(b) ? "checkbox_only" : "tampered";
}
