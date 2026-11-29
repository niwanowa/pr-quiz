// ヘッダーとカードの組み立て（SPEC 3.6.1 / 3.6.2 / 2.3-3 / 2.10）。
// A/B の本文（描画関数の結果）に、マーカー・結果欄の印・state・暗号ブロックを足す。
// - 暗号ブロックと state はヘッダーにだけ置く。カードには置かない
// - ボットがカードを書き換えるときは、結果欄（<!-- pr-quiz:result --> 〜 <!-- /pr-quiz:result -->）だけを置き換える
import type { ChoiceId, PublicQuestion, PublicQuiz, QuizState } from "../shared/types.js";
import { formatMarker, formatState } from "./markers.js";

export const RESULT_START = "<!-- pr-quiz:result -->";
export const RESULT_END = "<!-- /pr-quiz:result -->";
/** 1コメントの上限は 65,536 文字。ヘッダーはこれを超えたらエラー（3.4） */
export const HEADER_MAX_CHARS = 60_000;

export type RenderCardQuestion = (q: PublicQuestion, total: number, checked?: ChoiceId[]) => string;

export interface CardBodyInput {
  quizId: string;
  sha: string;
  q: PublicQuestion;
  total: number;
  /** 結果欄の中身（renderCardResult の結果） */
  resultInner: string;
  checked?: ChoiceId[];
  renderCardQuestion: RenderCardQuestion;
}

export function cardMarker(quizId: string, n: number, kind: "choice" | "free", sha: string): string {
  return formatMarker("card", { quiz: quizId, n, kind, sha });
}

export function resultBlock(inner: string): string {
  return `${RESULT_START}\n${inner.trim()}\n${RESULT_END}`;
}

/** 正規の本文のカード（チェックは checked のものだけ） */
export function buildCardBody(i: CardBodyInput): string {
  const question = i.checked === undefined
    ? i.renderCardQuestion(i.q, i.total)
    : i.renderCardQuestion(i.q, i.total, i.checked);
  return `${cardMarker(i.quizId, i.q.n, i.q.kind, i.sha)}\n${question.trim()}\n\n${resultBlock(i.resultInner)}\n`;
}

interface ResultRange { start: number; end: number }

/** 結果欄の範囲（最後の開始の印と、その後ろの最後の終了の印）。無ければ null */
function resultRange(body: string): ResultRange | null {
  const start = body.lastIndexOf(RESULT_START);
  if (start < 0) return null;
  const end = body.lastIndexOf(RESULT_END);
  if (end < start + RESULT_START.length) return null;
  return { start, end: end + RESULT_END.length };
}

/** 結果欄の中身（印を除く）。無ければ null */
export function resultSectionOf(body: string): string | null {
  const r = resultRange(body);
  if (r === null) return null;
  return body.slice(r.start + RESULT_START.length, r.end - RESULT_END.length).trim();
}

/**
 * 結果欄の中身だけを inner に置き換える。結果欄の外（チェック欄・問題文）は1文字も変えない。
 * 印が無ければ null（呼び出し側が正規の本文に戻す）。
 */
export function replaceResultSection(body: string, inner: string): string | null {
  const r = resultRange(body);
  if (r === null) return null;
  return `${body.slice(0, r.start)}${resultBlock(inner)}${body.slice(r.end)}`;
}

/** 結果欄の中身を空にした本文（編集前後の比較で、結果欄の違いを見ないため） */
export function blankResultSection(body: string): string {
  return replaceResultSection(body, "") ?? body;
}

// ---- ヘッダー ----

export interface HeaderBodyInput {
  pub: PublicQuiz;
  intro: string;           // renderHeaderIntro(pub)
  progress: string;        // renderProgress(...)
  fallbackDetails: string; // renderFallbackDetails(pub)
  model: string;
  runUrl: string;
  state: QuizState;
  storeData: string;
}

export function headerMarker(pub: Pick<PublicQuiz, "quizId" | "headSha" | "questions" | "touchesWorkflows">): string {
  const fields: Record<string, string | number> = {
    id: pub.quizId,
    sha: pub.headSha,
    count: pub.questions.length,
  };
  if (pub.touchesWorkflows) fields.wf = 1;
  return formatMarker("quiz", fields);
}

export function subLine(model: string, sha: string, runUrl: string): string {
  return `<sub>pr-quiz · ${model} · commit ${sha.slice(0, 7)} · [run](${runUrl})</sub>`;
}

/** マーカー + 導入 + 進み具合 + フォールバックの折りたたみ + sub + state + store（最後） */
export function buildHeaderBody(i: HeaderBodyInput): string {
  return [
    headerMarker(i.pub),
    i.intro.trim(),
    "",
    i.progress.trim(),
    "",
    i.fallbackDetails.trim(),
    "",
    subLine(i.model, i.pub.headSha, i.runUrl),
    formatState(i.state),
    formatMarker("store", { data: i.storeData }),
  ].join("\n") + "\n";
}
