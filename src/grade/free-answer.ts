// 記述の答えの拾い方（SPEC 2.3.1）。純関数。
import type { FreeAnswerCandidate, FreeAnswerMatch, PublicQuiz } from "../shared/types.js";
import { isFallbackAnswer } from "./parse.js";
import { isBlank, toLf, toNumber } from "./text.js";

/** `問3:` / `問3：` / `問 3:` / `問３：`（行頭の空白は可） */
const PREFIX_RE = /^[\s　]*問[ \t　]*([0-9０-９]+)[ \t　]*[:：]/;
/** 引用の行 */
const QUOTE_LINE_RE = /^[ \t　]*>/;
/** 記述カードの見出し `問N / M（記述）`（引用の中で探す。NFKC 済みの文字列に当てる） */
const FREE_HEADING_RE = /問\s*(\d+)\s*\/\s*\d+\s*[(（]\s*記述\s*[)）]/;

/**
 * 1つのコメントがどの問の答えか（2.3.1 の 1〜3）。
 * 1. 先頭の空でない行が `問N:` で始まる → 問N（prefix）。答えはコロンより後と、続く行すべて
 * 2. 先頭が引用で、その引用の中に記述カードの見出し `問N / M（記述）` がある → 問N（quote）。答えは引用の行を全部除いた残り
 * 3. どちらでもない → not_answer
 * N がこのクイズの記述の問かどうかは見ない（pickFreeAnswer が見る）。
 */
export function matchFreeAnswer(body: string, _pub: PublicQuiz): FreeAnswerMatch {
  const lines = toLf(body.replace(/^﻿/, "")).split("\n");
  const firstIdx = lines.findIndex((l) => !isBlank(l));
  if (firstIdx < 0) return { kind: "not_answer" };
  const first = lines[firstIdx]!;

  const pm = PREFIX_RE.exec(first);
  if (pm) {
    const rest = [first.slice(pm[0].length), ...lines.slice(firstIdx + 1)].join("\n");
    return { kind: "answer", n: toNumber(pm[1]!), text: rest.trim(), via: "prefix" };
  }

  if (QUOTE_LINE_RE.test(first)) {
    const quoteBlock: string[] = [];
    for (const l of lines.slice(firstIdx)) {
      if (!QUOTE_LINE_RE.test(l)) break;
      quoteBlock.push(l.replace(/^[ \t　]*(?:>[ \t]?)+/, ""));
    }
    const hm = FREE_HEADING_RE.exec(quoteBlock.join("\n").normalize("NFKC"));
    if (hm) {
      const text = lines.filter((l) => !QUOTE_LINE_RE.test(l)).join("\n").trim();
      return { kind: "answer", n: Number(hm[1]!), text, via: "quote" };
    }
  }
  return { kind: "not_answer" };
}

export type FreeAnswerPick = { text: string; commentId: number } | { empty: true; commentId: number };

export interface FreeAnswerPicks {
  /** 記述の問ごとに選んだ答え。候補が無い問は入らない */
  picks: Map<number, FreeAnswerPick>;
  /** ヘッダーのお知らせ用（完全さには影響しない）。(n, code) ごとに、いちばん新しいコメントの1件 */
  notices: Array<{ n: number; code: "choice_answered_by_comment" | "unknown_question"; commentId: number }>;
}

function newerFirst(a: FreeAnswerCandidate, b: FreeAnswerCandidate): number {
  const ta = Date.parse(a.createdAt);
  const tb = Date.parse(b.createdAt);
  if (ta !== tb) return tb - ta;
  return b.commentId - a.commentId;
}

/**
 * 記述の答えの候補から、問ごとに使う答えを選ぶ（2.3.1）。
 * candidates は C が「Bot でない・PR作者かオーナー・association OK」で絞ったもの（本文は今の本文）。
 * - created_at がヘッダーより前の候補、`## 回答` で始まる本文は使わない
 * - 同じ問に複数あれば、いちばん新しく作られた候補（同時刻は id が大きい方）。その答えが空なら empty（古い候補に戻らない）
 * - N が選択肢の問 → choice_answered_by_comment、存在しない問 → unknown_question（notices にだけ入れる）
 */
export function pickFreeAnswer(
  candidates: FreeAnswerCandidate[],
  pub: PublicQuiz,
  headerCreatedAt: string,
): FreeAnswerPicks {
  const headerTime = Date.parse(headerCreatedAt);
  const byN = new Map(pub.questions.map((q) => [q.n, q]));
  const picks = new Map<number, FreeAnswerPick>();
  const notices: FreeAnswerPicks["notices"] = [];

  const usable = candidates
    .filter((c) => {
      const t = Date.parse(c.createdAt);
      return Number.isFinite(t) && Number.isFinite(headerTime) && t >= headerTime;
    })
    .filter((c) => !isFallbackAnswer(c.body))
    .sort(newerFirst);

  for (const c of usable) {
    const m = matchFreeAnswer(c.body, pub);
    if (m.kind !== "answer") continue;
    const q = byN.get(m.n);
    if (q === undefined || q.kind === "choice") {
      const code = q === undefined ? "unknown_question" : "choice_answered_by_comment";
      if (!notices.some((x) => x.n === m.n && x.code === code)) notices.push({ n: m.n, code, commentId: c.commentId });
      continue;
    }
    if (picks.has(m.n)) continue; // 新しい順に見ているので、最初のものが最新
    picks.set(m.n, m.text === "" ? { empty: true, commentId: c.commentId } : { text: m.text, commentId: c.commentId });
  }
  notices.sort((a, b) => a.n - b.n);
  return { picks, notices };
}
