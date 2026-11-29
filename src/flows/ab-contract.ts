// A（出題）と B（採点）の関数の型（リーダーが決めた確定シグネチャ）。
// src/flows/*.ts は A/B を直接 import せず、この型の deps で受け取る（依存注入）。
// 本物を詰めるのは src/cli/deps.ts だけ。テストの差し替えは test/flows/ab-stubs.ts。
import type { QuizConfig } from "../shared/config.js";
import type { LlmClient } from "../shared/llm.js";
import type {
  AnswerSheet,
  AnswerValue,
  CardEditKind,
  CardProblemCode,
  CardResultView,
  ChoiceCardState,
  ChoiceId,
  FreeAnswerCandidate,
  FreeAnswerMatch,
  GenerateInput,
  GradeOutcome,
  GradeResult,
  HintLevel,
  ParseProblem,
  ParseResult,
  PreparedDiff,
  ProgressValue,
  PublicQuestion,
  PublicQuiz,
  QuizState,
  SecretQuiz,
} from "../shared/types.js";

export type ChoicePublicQuestion = Extract<PublicQuestion, { kind: "choice" }>;
export type NoticeCode = "choice_answered_by_comment" | "unknown_question";

/** B の pickFreeAnswer の返り値 */
export interface FreeAnswerPicks {
  picks: Map<number, { text: string; commentId: number } | { empty: true; commentId: number }>;
  notices: Array<{ n: number; code: NoticeCode; commentId: number }>;
}

/** A: src/questions/* */
export interface QuestionsDeps {
  prepareDiff(raw: string, config: QuizConfig): PreparedDiff;
  generateQuiz(
    input: GenerateInput,
    llm: LlmClient,
    config: QuizConfig,
    deps: { randomId(): string; now(): Date },
  ): Promise<SecretQuiz>;
  renderHeaderIntro(pub: PublicQuiz): string;
  renderFallbackDetails(pub: PublicQuiz): string;
  renderCardQuestion(q: PublicQuestion, total: number, checked?: ChoiceId[]): string;
}

/** B: src/grade/* */
export interface GradeDeps {
  /** 本文が `## 回答` で始まるか（経路の振り分けと、記述の候補から外す判定に使う） */
  isFallbackAnswer(body: string): boolean;
  parseAnswerComment(body: string, pub: PublicQuiz): ParseResult | null;
  parseChoiceCard(body: string, q: ChoicePublicQuestion): ChoiceCardState;
  classifyCardEdit(from: string, to: string): CardEditKind;
  matchFreeAnswer(body: string, pub: PublicQuiz): FreeAnswerMatch;
  pickFreeAnswer(candidates: FreeAnswerCandidate[], pub: PublicQuiz, headerCreatedAt: string): FreeAnswerPicks;
  buildAnswerSheet(
    pub: PublicQuiz,
    cardStates: Map<number, ChoiceCardState>,
    freePicks: FreeAnswerPicks["picks"],
    extraProblems?: Array<{ n: number; code: CardProblemCode }>,
  ): AnswerSheet;
  sheetFromFallback(pub: PublicQuiz, parsed: Extract<ParseResult, { ok: true }>, commentId: number): AnswerSheet;
  answerDigest(quizId: string, answers: Map<number, AnswerValue>): string;
  digestKey(digest: string): string;
  freeAnswerHash(text: string): string;
  gradeAnswers(quiz: SecretQuiz, sheet: AnswerSheet, state: QuizState, llm: LlmClient): Promise<GradeResult>;
  applyGrade(quiz: SecretQuiz, sheet: AnswerSheet, state: QuizState, grade: GradeResult): GradeOutcome;
  hintLevelFor(n: number, state: QuizState): HintLevel;
  renderCardResult(view: CardResultView, opts?: { n?: number }): string;
  renderProgress(
    pub: PublicQuiz,
    progress: Map<number, ProgressValue>,
    notices: string[],
    links?: Map<number, string>,
  ): string;
  renderNotice(code: NoticeCode, n: number): string;
  renderPassBody(pub: PublicQuiz): string;
  renderParseErrorBody(problems: ParseProblem[], pub: PublicQuiz): string;
}

export type AbDeps = QuestionsDeps & GradeDeps;
