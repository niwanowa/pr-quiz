// フォールバック `## 回答` の回答テンプレート（SPEC 3.6.1 / 3.6.5）。
// ヘッダー（A）と形式エラーコメント（B）の両方が同じものを出すので、共有に置く。実装者 A/B/C はこのファイルを編集しない。

/** 問番号の並び（例 [1,2,3]）から、コードフェンス付きの回答テンプレートを作る */
export function renderAnswerTemplate(questionNumbers: readonly number[]): string {
  const lines = ["```text", "## 回答", ...questionNumbers.map((n) => `${n}. `), "```"];
  return lines.join("\n");
}
