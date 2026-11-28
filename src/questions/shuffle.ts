// 選択肢の並べ替え（SPEC 3.1 / 5.1）。モデルは正解を A に置きがちなので、コード側で並べ替える。
// quizId（と問番号）を種にした決定的な乱数を使うので、同じ quizId なら同じ並びになる。
import { CHOICE_IDS, type Choice, type ChoiceId } from "../shared/types.js";
import type { ModelChoice } from "./schema.js";

/** FNV-1a（32bit）。文字列から乱数の種を作る */
export function seedFromString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** mulberry32。[0, 1) の決定的な乱数列 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 並べ替えの種の文字列。問ごとに並びが変わるよう、問番号も混ぜる */
export function shuffleSeed(quizId: string, n: number): string {
  return `${quizId}:${n}`;
}

/**
 * モデル出力の選択肢（ちょうど4つ、correct がちょうど1つ）を並べ替え、A〜D を振り、正解の記号を返す。
 * 前提を満たさないときは Error（呼ぶ前に検査しておく）。
 */
export function shuffleChoices(
  choices: readonly ModelChoice[],
  seed: string,
): { choices: Choice[]; correct: ChoiceId } {
  if (choices.length !== CHOICE_IDS.length) {
    throw new Error(`shuffleChoices: 選択肢は${CHOICE_IDS.length}つ必要です（${choices.length}つ）`);
  }
  if (choices.filter((c) => c.correct).length !== 1) {
    throw new Error("shuffleChoices: 正解はちょうど1つ必要です");
  }
  const order = choices.map((_c, i) => i);
  const rand = mulberry32(seedFromString(seed));
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = order[i] as number;
    order[i] = order[j] as number;
    order[j] = tmp;
  }
  let correct: ChoiceId | undefined;
  const out: Choice[] = order.map((src, k) => {
    const c = choices[src] as ModelChoice;
    const id = CHOICE_IDS[k] as ChoiceId;
    if (c.correct) correct = id;
    return { id, text: c.text };
  });
  return { choices: out, correct: correct as ChoiceId };
}
