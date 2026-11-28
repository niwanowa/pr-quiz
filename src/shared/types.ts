// pr-quiz の共有の型（SPEC 4.2）。実装者 A/B/C はこのファイルを編集しない。

export type ChoiceId = "A" | "B" | "C" | "D";
export const CHOICE_IDS: readonly ChoiceId[] = ["A", "B", "C", "D"];

export interface Choice { id: ChoiceId; text: string }

export interface Hints {
  weak: string;      // 段階1
  stronger: string;  // 段階2（上限）
}
export type HintLevel = 1 | 2;

export interface RubricPoint { id: string; text: string; required: boolean }

interface QuestionBase {
  n: number;           // 1始まりの問番号
  prompt: string;
  lookAt: string[];    // 差分内のファイルパス 1〜3件
  hints: Hints;
}
export interface ChoiceQuestion extends QuestionBase {
  kind: "choice";
  choices: Choice[];   // ちょうど4つ、A〜Dの順
  correct: ChoiceId;
}
export interface FreeQuestion extends QuestionBase {
  kind: "free";
  rubric: RubricPoint[];
}
export type SecretQuestion = ChoiceQuestion | FreeQuestion;

export interface SecretQuiz {
  schema: "pr-quiz/quiz@1";
  quizId: string;      // 16桁hex
  repo: string;        // owner/name
  pr: number;
  headSha: string;
  diffDigest: string;  // "sha256:<hex>"
  model: string;
  createdAt: string;   // ISO 8601
  truncated: boolean;
  questions: SecretQuestion[];
}

export type PublicQuestion =
  | { n: number; kind: "choice"; prompt: string; choices: Choice[] }
  | { n: number; kind: "free"; prompt: string };

export interface PublicQuiz {
  quizId: string;
  pr: number;
  headSha: string;
  model: string;
  truncated: boolean;
  touchesWorkflows: boolean;
  questions: PublicQuestion[];
}

/** 差分の下ごしらえ結果（A の prepareDiff が作る） */
export interface PreparedDiff {
  text: string;            // モデルに渡す差分（skipPaths除外・切り詰め済み）
  files: string[];         // text に含まれるファイルパス
  changedLines: number;    // 追加+削除行（skipPaths除外後）
  meaningful: boolean;     // false なら出題せず success
  truncated: boolean;
  touchesWorkflows: boolean; // .github/workflows/ を含むか（除外前の差分で判定）
  digest: string;          // "sha256:<hex>"（text のハッシュ）
}

export interface GenerateInput {
  repo: string;
  pr: number;
  headSha: string;
  title: string;
  body: string;            // PR本文（先頭2000文字まで。データとして扱う）
  diff: PreparedDiff;
}

// ---- 回答 ----
export type AnswerValue =
  | { kind: "choice"; choice: ChoiceId }
  | { kind: "free"; text: string };

export type ParseProblemCode =
  | "missing"            // その問の答えが無い
  | "invalid_choice"     // A〜D以外
  | "empty_free"         // 記述が空
  | "unknown_question"   // 存在しない問番号
  | "duplicate";         // 同じ問番号が2回

export interface ParseProblem { n: number | null; code: ParseProblemCode; raw?: string }

/** フォールバック `## 回答` の解析結果 */
export type ParseResult =
  | { ok: true; answers: Map<number, AnswerValue> }
  | { ok: false; problems: ParseProblem[] };

// ---- カードUX ----
/** 選択肢カードのチェック欄の読み取り結果 */
export type ChoiceCardState =
  | { status: "unanswered" }
  | { status: "answered"; choice: ChoiceId }
  | { status: "multiple_checked" };

/** カードの edited イベントで、編集前後を比べた結果 */
export type CardEditKind =
  | "checkbox_only"   // チェック欄の [ ]/[x] だけが変わった
  | "tampered"        // それ以外の文も変わった
  | "no_change";

/** 記述の答えの候補（人のコメント） */
export interface FreeAnswerCandidate {
  commentId: number;
  createdAt: string;
  body: string;            // 今の本文（編集後）
}

/** 1つのコメントがどの問の答えか（2.3.1） */
export type FreeAnswerMatch =
  | { kind: "answer"; n: number; text: string; via: "prefix" | "quote" }
  | { kind: "not_answer" };

export type CardProblemCode =
  | "multiple_checked" | "empty_free" | "tampered" | "unauthorized"
  | "choice_answered_by_comment" | "unknown_question";

/** 今のコメントの状態からそろえた答えの組 */
export interface AnswerSheet {
  source: "cards" | "fallback";
  answers: Map<number, AnswerValue>;
  missing: number[];                               // 未回答の問
  problems: Array<{ n: number; code: CardProblemCode }>;
  complete: boolean;                               // 全問に有効な答えがある
  digest: string;                                  // answerDigest（"sha256:<hex>"）。complete のときだけ意味を持つ
  fallbackCommentId?: number;
}

/** ヘッダーの state マーカーの中身（C がマーカーと相互変換する） */
export interface QuizState {
  attempt: number;                                 // 採点した回数
  lastDigest: string | null;                       // 最後に採点した answerDigest（先頭16桁）
  fails: Record<number, number>;                   // 問ごとの外した回数
  freeCache: Array<{ n: number; answerHash: string; passed: boolean }>;
  passed: boolean;
}

/** カードの結果欄に出すもの */
export type CardResultView =
  | { kind: "unanswered" }
  | { kind: "answered" }
  | { kind: "problem"; code: CardProblemCode; sender?: string }
  | { kind: "pass"; attempt: number; viaFallbackCommentId?: number }
  | {
      kind: "fail"; attempt: number; questionKind: "choice" | "free";
      lookAt: string[]; hint: string; hintLevel: HintLevel;
      missingKinds: MissingKind[]; viaFallbackCommentId?: number;
    }
  | { kind: "locked" };

export type ProgressValue =
  | "unanswered" | "answered" | "problem" | "grading" | "grading_rate_limited"
  | "pass" | "fail" | "locked";

// ---- 採点 ----
export type MissingKind =
  | "purpose" | "behavior" | "edge_case" | "error_handling" | "data_flow"
  | "side_effect" | "alternative" | "concurrency" | "security" | "other";

export const MISSING_KINDS: readonly MissingKind[] = [
  "purpose", "behavior", "edge_case", "error_handling", "data_flow",
  "side_effect", "alternative", "concurrency", "security", "other",
];

export interface QuestionGrade {
  n: number;
  passed: boolean;
  missingKinds: MissingKind[];  // 記述で不合格のときだけ。選択肢は常に []
}

export interface GradeResult {
  quizId: string;
  passed: boolean;              // perQuestion が全部 passed のときだけ true
  perQuestion: QuestionGrade[];
}

/** 採点のあと、state を進めた結果（B の applyGrade が作る） */
export interface GradeOutcome {
  state: QuizState;                         // attempt / lastDigest / fails / freeCache / passed を進めたもの
  cards: Map<number, CardResultView>;       // 問ごとの結果欄
}

// ---- Status ----
export type SuccessReason = "passed" | "owner_skip" | "no_meaningful_change";
export type PendingReason =
  | "awaiting_answer" | "partially_answered" | "grading" | "failed_attempt" | "draft"
  | "rate_limited" | "error" | "fork_no_secrets";
export type StatusUpdate =
  | { state: "success"; reason: SuccessReason; actor?: string }
  | { state: "pending"; reason: PendingReason; questionCount?: number };

export type ErrorCode =
  | "missing_secret" | "invalid_quiz" | "llm_error" | "store_error"
  | "no_quiz" | "leak_guard" | "internal";

export type Phase = "generate" | "grade";
