// フォールバック `## 回答` の解析（SPEC 2.2 (2) / 2.3.2 / 3.6.5）。純関数。
import type {
  AnswerValue, ChoiceId, ParseProblem, ParseResult, PublicQuestion, PublicQuiz,
} from "../shared/types.js";
import { CHOICE_IDS } from "../shared/types.js";
import { isBlank, toLf, toNumber } from "./text.js";

/** コードフェンスの開き・閉じの行（中身はそのまま読む） */
const FENCE_RE = /^[ \t　]*(?:```|~~~)/;
/** 見出し `## 回答`（`##回答`、全角の `＃＃`、前後の空白も可） */
const HEADING_RE = /^[\s　]*[#＃]{2}[ \t　]*回答[ \t　]*$/;
/** 番号付きの行 `1. B` / `1) b` / `1: B` / `１．Ｂ` など。行頭の空白は2つ未満だけ（字下げした行は続きの行） */
const ITEM_RE = /^( ?)([0-9０-９]+)[ \t　]*[.)．）:：、，,][ \t　]*(.*)$/;
/** 字下げした番号付きの行（記述の続きとして扱う） */
const INDENTED_ITEM_RE = /^[ \t　]+[0-9０-９]+[ \t　]*[.)．）:：、，,]/;

/** フェンスの行を除いた、意味のある行 */
function contentLines(body: string): string[] {
  return toLf(body.replace(/^﻿/, "")).split("\n").filter((l) => !FENCE_RE.test(l));
}

/**
 * 本文が `## 回答` で始まるか（フォールバックの回答コメントか）。
 * 先頭の空行・空白とコードフェンスの開きの行は飛ばす（テンプレートをフェンスごと貼った場合も拾う）。
 * pickFreeAnswer が記述の候補から外すのも、この判定と同じ。
 */
export function isFallbackAnswer(body: string): boolean {
  const first = contentLines(body).find((l) => !isBlank(l));
  return first !== undefined && HEADING_RE.test(first);
}

interface Item { n: number; rawNumber: string; lines: string[] }

function parseChoiceValue(value: string): { ok: true; choice: ChoiceId } | { ok: false; raw: string } | null {
  const v = value.normalize("NFKC").trim().replace(/^[(\[「『（]\s*/, "");
  if (v === "") return null;
  const m = /^([A-Za-z]+)/.exec(v);
  if (m && m[1]!.length === 1) {
    const id = m[1]!.toUpperCase() as ChoiceId;
    if (CHOICE_IDS.includes(id)) return { ok: true, choice: id };
  }
  const raw = (m ? m[1]! : v).slice(0, 20);
  return { ok: false, raw };
}

/**
 * フォールバック `## 回答` のコメントを解析する。`## 回答` で始まらなければ null（回答コメントではない）。
 * - 番号の行: `1. B`・`1) b`・`1: B`・`１．Ｂ`（全角）。選択肢は最初の英字1文字（`1. B（理由…）` は B）
 * - 記述: 番号の行の残りと、次の番号の行までの続きの行。字下げした番号の行は続きとして扱う
 * - コードフェンスの行（```）は無視し、中身はそのまま読む
 */
export function parseAnswerComment(body: string, pub: PublicQuiz): ParseResult | null {
  if (!isFallbackAnswer(body)) return null;
  const lines = contentLines(body);
  const headingIdx = lines.findIndex((l) => !isBlank(l));
  const byN = new Map<number, PublicQuestion>(pub.questions.map((q) => [q.n, q]));

  const items: Item[] = [];
  let current: Item | null = null;
  for (const line of lines.slice(headingIdx + 1)) {
    const m = ITEM_RE.exec(line);
    const continuesFree =
      current !== null && byN.get(current.n)?.kind === "free" && INDENTED_ITEM_RE.test(line);
    if (m && !continuesFree) {
      current = { n: toNumber(m[2]!), rawNumber: m[2]!.normalize("NFKC"), lines: [m[3]!] };
      items.push(current);
    } else if (current !== null) {
      current.lines.push(line);
    }
  }

  const problems: ParseProblem[] = [];
  const answers = new Map<number, AnswerValue>();
  const seen = new Set<number>();
  for (const item of items) {
    const q = byN.get(item.n);
    if (q === undefined) {
      problems.push({ n: item.n, code: "unknown_question", raw: item.rawNumber });
      continue;
    }
    if (seen.has(item.n)) {
      if (!problems.some((p) => p.n === item.n && p.code === "duplicate")) {
        problems.push({ n: item.n, code: "duplicate" });
      }
      answers.delete(item.n);
      continue;
    }
    seen.add(item.n);
    if (q.kind === "choice") {
      const v = parseChoiceValue(item.lines[0] ?? "");
      if (v === null) problems.push({ n: item.n, code: "missing" });
      else if (!v.ok) problems.push({ n: item.n, code: "invalid_choice", raw: v.raw });
      else answers.set(item.n, { kind: "choice", choice: v.choice });
    } else {
      const text = item.lines.join("\n").trim();
      if (text === "") problems.push({ n: item.n, code: "empty_free" });
      else answers.set(item.n, { kind: "free", text });
    }
  }
  for (const q of pub.questions) {
    if (!seen.has(q.n)) problems.push({ n: q.n, code: "missing" });
  }
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, answers };
}
