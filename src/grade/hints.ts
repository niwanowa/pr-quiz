// ヒントの段階（SPEC 2.4）。純関数。
import type { HintLevel, QuizState } from "../shared/types.js";

/** 採点前の state で、その問を外した回数が 0 → 1（弱い）、1以上 → 2（やや強い。上限） */
export function hintLevelFor(n: number, state: QuizState): HintLevel {
  return (state.fails[n] ?? 0) >= 1 ? 2 : 1;
}
