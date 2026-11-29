// 設定（SPEC 4.3）。実装者 A/B/C はこのファイルを編集しない。
import { ConfigError } from "./errors.js";

export interface RetryConfig {
  maxAttempts: number;    // 既定 4
  baseDelayMs: number;    // 既定 2000
  maxDelayMs: number;     // 既定 60000
  totalBudgetMs: number;  // 既定 180000
}

export interface QuizConfig {
  model: string;               // 既定 "gemini-4-hydrogen"
  questionCount: number;       // 既定 3（1〜5に丸める）
  freeTextQuestions: 0 | 1;    // 既定 1
  language: "ja";
  maxDiffChars: number;        // 既定 60000
  minChangedLines: number;     // 既定 3
  skipPaths: string[];
  skipLabel: string;           // 既定 "quiz-skip"
  statusContext: string;       // "pr-quiz"
  skipDrafts: boolean;         // 既定 true
  generateMaxAttempts: number; // 既定 2
  retry: RetryConfig;
}

export const DEFAULT_SKIP_PATHS: readonly string[] = [
  "**/*.md",
  "**/*.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "**/*.snap",
  "dist/**",
];

export const DEFAULT_CONFIG: QuizConfig = Object.freeze({
  model: "gemini-4-hydrogen",
  questionCount: 3,
  freeTextQuestions: 1,
  language: "ja",
  maxDiffChars: 60000,
  minChangedLines: 3,
  skipPaths: [...DEFAULT_SKIP_PATHS],
  skipLabel: "quiz-skip",
  statusContext: "pr-quiz",
  skipDrafts: true,
  generateMaxAttempts: 2,
  retry: Object.freeze({
    maxAttempts: 4,
    baseDelayMs: 2000,
    maxDelayMs: 60000,
    totalBudgetMs: 180000,
  }),
}) as QuizConfig;

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._\-]{0,99}$/;
const LABEL_MAX = 50;

function blank(v: string | undefined): v is undefined {
  return v === undefined || v.trim() === "";
}

function parseIntStrict(name: string, raw: string): number {
  const s = raw.trim();
  if (!/^-?\d+$/.test(s)) {
    throw new ConfigError("internal", `${name} は整数で指定してください`);
  }
  return Number.parseInt(s, 10);
}

function parseBool(name: string, raw: string): boolean {
  const s = raw.trim().toLowerCase();
  if (s === "true" || s === "1" || s === "yes") return true;
  if (s === "false" || s === "0" || s === "no") return false;
  throw new ConfigError("internal", `${name} は true / false で指定してください`);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * 環境変数 PR_QUIZ_*（ワークフロー入力から C が渡す）を読み、検証・丸めをする。不正なら ConfigError。
 * 空文字の入力は「未指定」として既定値を使う。statusContext とオーナーは入力にしない。
 */
export function loadConfig(env: Record<string, string | undefined>): QuizConfig {
  const cfg: QuizConfig = {
    ...DEFAULT_CONFIG,
    skipPaths: [...DEFAULT_CONFIG.skipPaths],
    retry: { ...DEFAULT_CONFIG.retry },
  };

  const model = env.PR_QUIZ_MODEL;
  if (!blank(model)) {
    const m = model.trim();
    if (!MODEL_RE.test(m)) {
      throw new ConfigError("internal", "PR_QUIZ_MODEL の形式が正しくありません");
    }
    cfg.model = m;
  }

  const qc = env.PR_QUIZ_QUESTION_COUNT;
  if (!blank(qc)) {
    cfg.questionCount = clamp(parseIntStrict("PR_QUIZ_QUESTION_COUNT", qc), 1, 5);
  }

  const ft = env.PR_QUIZ_FREE_TEXT_QUESTIONS;
  if (!blank(ft)) {
    const n = parseIntStrict("PR_QUIZ_FREE_TEXT_QUESTIONS", ft);
    cfg.freeTextQuestions = n <= 0 ? 0 : 1;
  }
  // 記述だけのクイズにはしない（問題数 1 のときは記述を 0 にする）
  if (cfg.questionCount <= 1 && cfg.freeTextQuestions === 1) {
    cfg.freeTextQuestions = 0;
  }

  const mdc = env.PR_QUIZ_MAX_DIFF_CHARS;
  if (!blank(mdc)) {
    cfg.maxDiffChars = clamp(parseIntStrict("PR_QUIZ_MAX_DIFF_CHARS", mdc), 2000, 200000);
  }

  const mcl = env.PR_QUIZ_MIN_CHANGED_LINES;
  if (!blank(mcl)) {
    cfg.minChangedLines = clamp(parseIntStrict("PR_QUIZ_MIN_CHANGED_LINES", mcl), 0, 100000);
  }

  const sp = env.PR_QUIZ_SKIP_PATHS;
  if (!blank(sp)) {
    cfg.skipPaths = sp
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s !== "" && !s.startsWith("#"));
  }

  const sl = env.PR_QUIZ_SKIP_LABEL;
  if (!blank(sl)) {
    const l = sl.trim();
    if (l.length > LABEL_MAX || /[\r\n]/.test(l)) {
      throw new ConfigError("internal", "PR_QUIZ_SKIP_LABEL の形式が正しくありません");
    }
    cfg.skipLabel = l;
  }

  const sd = env.PR_QUIZ_SKIP_DRAFTS;
  if (!blank(sd)) {
    cfg.skipDrafts = parseBool("PR_QUIZ_SKIP_DRAFTS", sd);
  }

  return cfg;
}
