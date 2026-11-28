// 出題の検証（SPEC 3.2 の制約 + リーダーの追加チェック）。純関数。
// 問題の一覧（issues）はログと作り直しのプロンプトに使うので、ヒント・ルーブリック・選択肢の文そのものは入れない。
import type { QuizConfig } from "../shared/config.js";
import { findLeak, normalizeForLeak, secretFragments, secretsOf } from "../shared/leak.js";
import { toPublicQuiz } from "../shared/public.js";
import {
  CHOICE_IDS,
  type ChoiceQuestion,
  type FreeQuestion,
  type PreparedDiff,
  type SecretQuestion,
  type SecretQuiz,
} from "../shared/types.js";
import { renderCardQuestion, renderFallbackDetails, renderHeaderIntro } from "./render.js";
import type { ModelChoice, ModelOutput, ModelQuestion, ModelRubricPoint } from "./schema.js";

const LEAK_MIN = 10;
const RUBRIC_MIN = 2;
const RUBRIC_MAX = 4;
const LOOK_AT_MIN = 1;
const LOOK_AT_MAX = 3;

/** 「すべて正しい」「どれでもない」のたぐい（NFKC・空白除去のあとで探す） */
const CATCH_ALL_CHOICE_RE =
  /(すべて|全て|全部|いずれも|どれも)(が)?(正しい|正解|当てはまる|あてはまる|該当する)|(どれ|いずれ|何)(でもない|も正しくない|も当てはまらない|もあてはまらない|も該当しない)|(上記|以上)の(すべて|全て|いずれ|どれ)|alloftheabove|noneoftheabove/i;

/** ヒントに出してはいけない語（SPEC 3.2）。「でない」は可 */
const HINT_FORBIDDEN_WORDS = ["選択肢", "正解は", "ではない"] as const;
/** A〜D 単独の英字（全角は NFKC で半角になる） */
const HINT_CHOICE_LETTER_RE = /(?<![A-Za-z0-9_])[A-D](?![A-Za-z0-9_])/;

function nfkc(s: string): string {
  return s.normalize("NFKC");
}

function isBlank(s: unknown): boolean {
  return typeof s !== "string" || s.trim() === "";
}

/** a と b が 10文字以上重なるか（どちらを投稿しても、もう片方が needle になりうるので両方向で見る） */
function overlaps(a: string, b: string): boolean {
  return (
    findLeak(a, secretFragments(b), LEAK_MIN) !== null || findLeak(b, secretFragments(a), LEAK_MIN) !== null
  );
}

/** text の断片が、public のどれかと 10文字以上重なるか */
function leaksInto(text: string, publics: readonly string[]): boolean {
  const needles = secretFragments(text);
  return publics.some((p) => findLeak(p, needles, LEAK_MIN) !== null);
}

// ---------------------------------------------------------------------------
// モデル出力の形の検査（並べ替えの前）
// ---------------------------------------------------------------------------

export type ModelOutputCheck = { ok: true; output: ModelOutput } | { ok: false; issues: string[] };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

/**
 * モデル出力が 3.1 の形か確かめ、型付きの値にする。
 * 並べ替えに必要な前提（選択肢がちょうど4つ、correct がちょうど1つ）もここで見る。
 */
export function checkModelOutput(raw: unknown): ModelOutputCheck {
  const issues: string[] = [];
  if (!isObject(raw) || !Array.isArray(raw.questions)) {
    return { ok: false, issues: ["応答の形が違います（questions の配列がありません）"] };
  }
  const questions: ModelQuestion[] = [];
  raw.questions.forEach((q: unknown, i: number) => {
    const at = `${i + 1}番目の問`;
    if (!isObject(q)) {
      issues.push(`${at}: 形が違います`);
      return;
    }
    const before = issues.length;
    if (q.kind !== "choice" && q.kind !== "free") issues.push(`${at}: kind は choice か free にしてください`);
    if (typeof q.prompt !== "string") issues.push(`${at}: prompt がありません`);
    if (!isStringArray(q.lookAt)) issues.push(`${at}: lookAt は文字列の配列にしてください`);
    const hints = q.hints;
    if (!isObject(hints) || typeof hints.weak !== "string" || typeof hints.stronger !== "string") {
      issues.push(`${at}: hints.weak と hints.stronger を文字列で入れてください`);
    }
    if (q.kind === "choice") {
      const cs = q.choices;
      if (!Array.isArray(cs) || !cs.every((c) => isObject(c) && typeof c.text === "string" && typeof c.correct === "boolean")) {
        issues.push(`${at}: choices は { text, correct } の配列にしてください`);
      } else {
        if (cs.length !== CHOICE_IDS.length) issues.push(`${at}: 選択肢は4つにしてください（${cs.length}つ）`);
        const nCorrect = cs.filter((c) => (c as { correct: boolean }).correct).length;
        if (nCorrect !== 1) issues.push(`${at}: 正解（correct: true）はちょうど1つにしてください（${nCorrect}つ）`);
      }
    } else if (q.kind === "free") {
      const rs = q.rubric;
      if (
        !Array.isArray(rs) ||
        !rs.every((r) => isObject(r) && typeof r.text === "string" && typeof r.required === "boolean")
      ) {
        issues.push(`${at}: rubric は { id, text, required } の配列にしてください`);
      }
    }
    if (issues.length > before) return;

    const h = hints as { weak: string; stronger: string };
    const base = { prompt: q.prompt as string, lookAt: q.lookAt as string[], hints: { weak: h.weak, stronger: h.stronger } };
    if (q.kind === "choice") {
      const choices = (q.choices as Array<Record<string, unknown>>).map(
        (c): ModelChoice => ({ text: c.text as string, correct: c.correct as boolean }),
      );
      questions.push({ kind: "choice", ...base, choices });
    } else {
      const rubric = (q.rubric as Array<Record<string, unknown>>).map(
        (r): ModelRubricPoint => ({
          id: typeof r.id === "string" ? r.id : "",
          text: r.text as string,
          required: r.required as boolean,
        }),
      );
      questions.push({ kind: "free", ...base, rubric });
    }
  });
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, output: { questions } };
}

// ---------------------------------------------------------------------------
// SecretQuiz の検査
// ---------------------------------------------------------------------------

function checkCounts(quiz: SecretQuiz, config: QuizConfig, issues: string[]): void {
  const qs = quiz.questions;
  if (qs.length !== config.questionCount) {
    issues.push(`問題数が違います（期待 ${config.questionCount}、実際 ${qs.length}）`);
  }
  const frees = qs.filter((q) => q.kind === "free");
  if (frees.length !== config.freeTextQuestions) {
    issues.push(`記述の問の数が違います（期待 ${config.freeTextQuestions}、実際 ${frees.length}）`);
  }
  const firstFree = qs.findIndex((q) => q.kind === "free");
  if (firstFree >= 0 && qs.slice(firstFree).some((q) => q.kind !== "free")) {
    issues.push("記述の問は最後に置いてください");
  }
  qs.forEach((q, i) => {
    if (q.n !== i + 1) issues.push(`問番号は1から順に振ってください（${i + 1}番目が ${q.n}）`);
  });
}

function checkChoice(q: ChoiceQuestion, at: string, issues: string[]): void {
  const cs = Array.isArray(q.choices) ? q.choices : [];
  if (cs.length !== CHOICE_IDS.length) {
    issues.push(`${at}: 選択肢は4つにしてください（${cs.length}つ）`);
  }
  const ids = cs.map((c) => c.id);
  if (ids.length === CHOICE_IDS.length && ids.some((id, i) => id !== CHOICE_IDS[i])) {
    issues.push(`${at}: 選択肢の記号は A〜D の順にしてください`);
  }
  if (!CHOICE_IDS.includes(q.correct) || !ids.includes(q.correct)) {
    issues.push(`${at}: 正解の記号が選択肢にありません（正解がちょうど1つになっていません）`);
  }
  const seen = new Set<string>();
  cs.forEach((c) => {
    if (isBlank(c.text)) {
      issues.push(`${at}: 空の選択肢があります`);
      return;
    }
    const norm = normalizeForLeak(c.text);
    if (seen.has(norm)) issues.push(`${at}: 選択肢の文が重複しています`);
    seen.add(norm);
    if (CATCH_ALL_CHOICE_RE.test(nfkc(c.text).replace(/\s+/g, ""))) {
      issues.push(`${at}: 「すべて正しい」「どれでもない」のたぐいの選択肢は使えません`);
    }
  });
}

function checkFree(q: FreeQuestion, at: string, issues: string[]): void {
  const rs = Array.isArray(q.rubric) ? q.rubric : [];
  if (rs.length < RUBRIC_MIN || rs.length > RUBRIC_MAX) {
    issues.push(`${at}: ルーブリックは${RUBRIC_MIN}〜${RUBRIC_MAX}点にしてください（${rs.length}点）`);
  }
  if (!rs.some((r) => r.required === true)) {
    issues.push(`${at}: ルーブリックに required: true の点がありません`);
  }
  const ids = new Set<string>();
  rs.forEach((r) => {
    if (isBlank(r.id) || ids.has(r.id)) issues.push(`${at}: ルーブリックの id が空か重複しています`);
    ids.add(r.id);
    if (isBlank(r.text)) issues.push(`${at}: 空のルーブリックの点があります`);
  });
}

function checkLookAt(q: SecretQuestion, at: string, diff: PreparedDiff, issues: string[]): void {
  const la = Array.isArray(q.lookAt) ? q.lookAt : [];
  if (la.length < LOOK_AT_MIN || la.length > LOOK_AT_MAX) {
    issues.push(`${at}: lookAt は${LOOK_AT_MIN}〜${LOOK_AT_MAX}件にしてください（${la.length}件）`);
  }
  const files = new Set(diff.files);
  if (la.some((p) => !files.has(p))) issues.push(`${at}: lookAt に差分に無いパスがあります`);
  if (new Set(la).size !== la.length) issues.push(`${at}: lookAt に同じパスが重複しています`);
}

function checkHintWords(q: SecretQuestion, at: string, issues: string[]): void {
  const levels = [
    ["weak", q.hints?.weak],
    ["stronger", q.hints?.stronger],
  ] as const;
  for (const [name, text] of levels) {
    if (isBlank(text)) {
      issues.push(`${at}: hints.${name} が空です`);
      continue;
    }
    const t = nfkc(text as string);
    if (HINT_CHOICE_LETTER_RE.test(t)) issues.push(`${at}: hints.${name} に選択肢の記号（A〜D）があります`);
    for (const w of HINT_FORBIDDEN_WORDS) {
      if (t.includes(w)) issues.push(`${at}: hints.${name} に「${w}」があります`);
    }
  }
  if (!isBlank(q.hints?.weak) && !isBlank(q.hints?.stronger)) {
    if (normalizeForLeak(q.hints.weak) === normalizeForLeak(q.hints.stronger)) {
      issues.push(`${at}: hints.weak と hints.stronger が同じです`);
    } else if (overlaps(q.hints.weak, q.hints.stronger)) {
      issues.push(`${at}: hints.weak と hints.stronger が10文字以上重なっています`);
    }
  }
}

/** ヒント・ルーブリックの文が、投稿される文（問題文・選択肢・他のヒント）と重ならないか */
function checkOverlaps(quiz: SecretQuiz, issues: string[]): void {
  const qs = quiz.questions;
  const prompts = qs.map((q) => q.prompt).filter((s) => !isBlank(s));
  const choiceTexts = qs.flatMap((q) => (q.kind === "choice" && Array.isArray(q.choices) ? q.choices.map((c) => c.text) : [])).filter((s) => !isBlank(s));
  const rubricTexts = qs.flatMap((q) => (q.kind === "free" && Array.isArray(q.rubric) ? q.rubric.map((r) => r.text) : [])).filter((s) => !isBlank(s));

  for (const q of qs) {
    const at = `問${q.n}`;
    for (const level of ["weak", "stronger"] as const) {
      const hint = q.hints?.[level];
      if (isBlank(hint)) continue;
      const h = hint as string;
      if (prompts.some((p) => overlaps(h, p))) issues.push(`${at}: hints.${level} が問題文と10文字以上重なっています`);
      if (choiceTexts.some((c) => overlaps(h, c))) issues.push(`${at}: hints.${level} が選択肢の文と10文字以上重なっています`);
      if (rubricTexts.some((r) => overlaps(h, r))) {
        issues.push(`${at}: hints.${level} がルーブリックの文と10文字以上重なっています`);
      }
      const others = qs
        .filter((o) => o.n !== q.n)
        .flatMap((o) => [o.hints?.weak, o.hints?.stronger])
        .filter((s): s is string => !isBlank(s));
      if (others.some((o) => overlaps(h, o))) issues.push(`${at}: hints.${level} が別の問のヒントと10文字以上重なっています`);
    }
    if (q.kind === "free" && Array.isArray(q.rubric)) {
      q.rubric.forEach((r, i) => {
        if (isBlank(r.text)) return;
        if (leaksInto(r.text, prompts)) issues.push(`${at}: ルーブリックの${i + 1}点目が問題文と10文字以上重なっています`);
        if (leaksInto(r.text, choiceTexts)) issues.push(`${at}: ルーブリックの${i + 1}点目が選択肢の文と10文字以上重なっています`);
      });
    }
  }
}

/** C が投稿の直前に通すのと同じ漏えいガードを、最初に投稿する本文（ヘッダーとカード）に当てる */
function checkRenderedBodies(quiz: SecretQuiz, diff: PreparedDiff, issues: string[]): void {
  const pub = toPublicQuiz(quiz, diff.touchesWorkflows);
  const header = `${renderHeaderIntro(pub)}\n\n${renderFallbackDetails(pub)}`;
  if (findLeak(header, secretsOf(quiz, { includeChoiceTexts: true }), LEAK_MIN) !== null) {
    issues.push("ヘッダーの本文に秘密（ヒント・ルーブリック・選択肢の文）と重なる部分があります");
  }
  const cardSecrets = secretsOf(quiz, { includeChoiceTexts: false });
  for (const q of pub.questions) {
    if (findLeak(renderCardQuestion(q, pub.questions.length), cardSecrets, LEAK_MIN) !== null) {
      issues.push(`問${q.n}: カードの本文に秘密（ヒント・ルーブリック）と重なる部分があります`);
    }
  }
}

/**
 * SecretQuiz が SPEC 3.2 の制約を満たすか確かめる。問題の一覧を返す（空なら OK）。
 * issues には秘密の文そのものを入れない（ログと作り直しのプロンプトに使うため）。
 */
export function validateQuiz(quiz: SecretQuiz, diff: PreparedDiff, config: QuizConfig): string[] {
  const issues: string[] = [];
  if (!Array.isArray(quiz.questions)) return ["questions がありません"];
  checkCounts(quiz, config, issues);

  for (const q of quiz.questions) {
    const at = `問${q.n}`;
    if (isBlank(q.prompt)) issues.push(`${at}: 問題文が空です`);
    if (q.kind === "choice") checkChoice(q, at, issues);
    else if (q.kind === "free") checkFree(q, at, issues);
    else issues.push(`${at}: kind が不正です`);
    checkLookAt(q, at, diff, issues);
    checkHintWords(q, at, issues);
  }

  checkOverlaps(quiz, issues);
  // 描画は形がそろっているときだけ（ほかの問題が無いときの最後の確認）
  if (issues.length === 0) checkRenderedBodies(quiz, diff, issues);
  return [...new Set(issues)];
}
