// src/grade 内だけで使う文字列の小道具（純関数）。
import { createHash } from "node:crypto";

/** 改行コードを LF にそろえる */
export function toLf(s: string): string {
  return s.replace(/\r\n?/g, "\n");
}

/** 記述の答えの正規化（answerDigest と freeAnswerHash で共通）: 改行コードをそろえ、NFKC、前後の空白を除く */
export function normalizeFreeText(text: string): string {
  return toLf(text).normalize("NFKC").trim();
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** 行頭の空白（全角空白も含む）を除いた行が空か */
export function isBlank(line: string): boolean {
  return line.replace(/[\s　]+/g, "") === "";
}

/** 全角数字を含む数字列を number にする */
export function toNumber(digits: string): number {
  return Number(digits.normalize("NFKC"));
}

/** カードの結果欄（`<!-- pr-quiz:result -->` 〜 `<!-- /pr-quiz:result -->`）を取り除く。終わりの印が無ければ末尾まで */
export function stripResultSection(body: string): string {
  const start = "<!-- pr-quiz:result -->";
  const end = "<!-- /pr-quiz:result -->";
  let out = body;
  for (;;) {
    const i = out.indexOf(start);
    if (i < 0) return out;
    const j = out.indexOf(end, i + start.length);
    out = j < 0 ? out.slice(0, i) : out.slice(0, i) + out.slice(j + end.length);
  }
}
