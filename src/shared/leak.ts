// 漏えいチェック（SPEC 3.2 / 4.6）。実装者 A/B/C はこのファイルを編集しない。
import type { HintLevel, SecretQuiz } from "./types.js";

export const DEFAULT_LEAK_MIN_LEN = 10;

/** NFKC、小文字、空白と句読点・記号を除く */
export function normalizeForLeak(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

/**
 * 正規化（NFKC、小文字、空白と句読点を除く）したうえで、needle と minLen 文字以上の共通部分があれば、その needle を返す。
 * 正規化後に minLen 文字に満たない needle は判定しない（SPEC どおり「minLen 文字以上の共通部分」）。
 */
export function findLeak(
  haystack: string,
  needles: string[],
  minLen: number = DEFAULT_LEAK_MIN_LEN,
): string | null {
  const len = Math.max(1, Math.floor(minLen));
  const hay = normalizeForLeak(haystack);
  if (hay.length < len) return null;
  for (const needle of needles) {
    const nn = normalizeForLeak(needle);
    for (let i = 0; i + len <= nn.length; i++) {
      if (hay.includes(nn.slice(i, i + len))) return needle;
    }
  }
  return null;
}

/**
 * コードらしいトークン（ファイルパス、`a.b`、`snake_case`、`camelCase`、`fn()`、バッククォートで囲んだもの）。
 * これらは差分に出ている公開の情報で、問題文・見る場所（lookAt）にも出るので、漏えい判定の対象から外す。
 */
const CODE_TOKEN_RE =
  /`[^`\n]*`|[A-Za-z0-9_$\-]+(?:[./][A-Za-z0-9_$\-]+)+(?:\(\))?|[A-Za-z_$][A-Za-z0-9_$]*(?:_[A-Za-z0-9_$]+|[a-z0-9][A-Z][A-Za-z0-9_$]*)(?:\(\))?|[A-Za-z_$][A-Za-z0-9_$]*\(\)/g;

/**
 * 文末の依頼の定型句（「…かを確認してください」「…を見てください」など）。
 * どのヒントにも出る言い回しで、別の問のヒントや固定の案内文と重なって誤検出になるので外す。
 */
const POLITE_TAIL_RE = /[^\s、。,.!?！？]{0,6}?(?:ください|下さい)[。．.!！]?/g;

/**
 * 秘密の文を、コードらしいトークンと文末の定型句で区切った断片に分ける（空の断片は除く）。
 * findLeak の needle には、この断片を渡す（断片をつなげて新しい共通部分を作らないため、分けたまま返す）。
 */
export function secretFragments(text: string): string[] {
  return text
    .replace(POLITE_TAIL_RE, "\u0000")
    .split(CODE_TOKEN_RE)
    .flatMap((s) => s.split("\u0000"))
    .map((s) => s.trim())
    .filter((s) => normalizeForLeak(s) !== "");
}

/**
 * 投稿してはいけない文字列（の断片）の一覧。allowedHints に入っている (n, level) のヒントだけは除く。
 * - すべての問のヒント（weak / stronger）
 * - 記述のルーブリックの文
 * - includeChoiceTexts のとき、選択肢の文（ヘッダー・結果欄・合格・エラーコメントでは true。カード全体では false）
 * 各文は secretFragments で断片に分けて返す（ファイルパスや識別子は公開の情報なので外す）。
 */
export function secretsOf(
  q: SecretQuiz,
  opts: { includeChoiceTexts: boolean; allowedHints?: Array<{ n: number; level: HintLevel }> },
): string[] {
  const allowed = new Set((opts.allowedHints ?? []).map((h) => `${h.n}:${h.level}`));
  const raw: string[] = [];
  for (const sq of q.questions) {
    if (!allowed.has(`${sq.n}:1`)) raw.push(sq.hints.weak);
    if (!allowed.has(`${sq.n}:2`)) raw.push(sq.hints.stronger);
    if (sq.kind === "free") {
      for (const p of sq.rubric) raw.push(p.text);
    } else if (opts.includeChoiceTexts) {
      for (const c of sq.choices) raw.push(c.text);
    }
  }
  return raw.flatMap(secretFragments);
}
