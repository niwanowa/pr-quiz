// 出題（SPEC 2.1-9 / 5.1 / 6.1）。LLM は引数で受け取る。ネットワーク・ファイル・環境変数は使わない。
import type { QuizConfig } from "../shared/config.js";
import { LlmError, QuizValidationError } from "../shared/errors.js";
import type { LlmClient } from "../shared/llm.js";
import type { GenerateInput, SecretQuestion, SecretQuiz } from "../shared/types.js";
import { buildGeneratePrompt } from "./prompt.js";
import { GENERATE_JSON_SCHEMA, type ModelOutput, type ModelQuestion } from "./schema.js";
import { shuffleChoices, shuffleSeed } from "./shuffle.js";
import { checkModelOutput, validateQuiz } from "./validate.js";

export const GENERATE_TEMPERATURE = 0.4;
export const GENERATE_MAX_OUTPUT_TOKENS = 8192;

export interface GenerateDeps {
  randomId(): string;
  now(): Date;
}

/** モデルが付けがちな `a/` `b/` `./` `/` を外して、差分のパスに合わせる */
function normalizeLookAt(paths: readonly string[], files: readonly string[]): string[] {
  const known = new Set(files);
  const out: string[] = [];
  for (const raw of paths) {
    const p = raw.trim();
    let hit = p;
    if (!known.has(p)) {
      const stripped = p.replace(/^(?:[ab]\/|\.\/|\/)/, "");
      if (known.has(stripped)) hit = stripped;
    }
    if (!out.includes(hit)) out.push(hit);
  }
  return out;
}

/**
 * モデル出力から SecretQuiz を組み立てる。
 * 記述は最後に回し（順番は保つ）、n を1から振り、選択肢を quizId と n を種に並べ替える。
 * ルーブリックの id は p1, p2, ... に振り直す。
 */
export function buildSecretQuiz(
  output: ModelOutput,
  input: GenerateInput,
  meta: { quizId: string; createdAt: string; model: string },
): SecretQuiz {
  const ordered: ModelQuestion[] = [
    ...output.questions.filter((q) => q.kind === "choice"),
    ...output.questions.filter((q) => q.kind === "free"),
  ];
  const questions: SecretQuestion[] = ordered.map((q, i): SecretQuestion => {
    const n = i + 1;
    const base = {
      n,
      prompt: q.prompt.trim(),
      lookAt: normalizeLookAt(q.lookAt, input.diff.files),
      hints: { weak: q.hints.weak.trim(), stronger: q.hints.stronger.trim() },
    };
    if (q.kind === "choice") {
      const trimmed = q.choices.map((c) => ({ text: c.text.trim(), correct: c.correct }));
      const { choices, correct } = shuffleChoices(trimmed, shuffleSeed(meta.quizId, n));
      return { ...base, kind: "choice", choices, correct };
    }
    return {
      ...base,
      kind: "free",
      rubric: q.rubric.map((r, k) => ({ id: `p${k + 1}`, text: r.text.trim(), required: r.required })),
    };
  });
  return {
    schema: "pr-quiz/quiz@1",
    quizId: meta.quizId,
    repo: input.repo,
    pr: input.pr,
    headSha: input.headSha,
    diffDigest: input.diff.digest,
    model: meta.model,
    createdAt: meta.createdAt,
    truncated: input.diff.truncated,
    questions,
  };
}

/** LLM クライアントが投げる「応答 JSON の不正」（HTTP の状態を持たない LlmError） */
function isBadJsonError(err: unknown): boolean {
  // ネットワーク障害などの LlmError（httpStatus 無し）と区別するため、出力不正の印で判定する
  return err instanceof LlmError && err.invalidOutput;
}

/**
 * 差分からクイズを作る。検証に落ちたら作り直す（最大 config.generateMaxAttempts 回）。
 * - RateLimitError と、HTTP の状態を持つ LlmError（400 など）は捕まえずにそのまま投げる
 * - 応答 JSON の不正（httpStatus の無い LlmError）は、作り直しの枠で扱う
 * - 最後まで落ちたら QuizValidationError（issues はログ用。秘密は入れない）
 */
export async function generateQuiz(
  input: GenerateInput,
  llm: LlmClient,
  config: QuizConfig,
  deps: GenerateDeps,
): Promise<SecretQuiz> {
  const maxAttempts = Math.max(1, Math.floor(config.generateMaxAttempts));
  const quizId = deps.randomId();
  const allIssues: string[] = [];
  let lastIssues: string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const prompt = buildGeneratePrompt(input, config, attempt > 1 ? { retryNotes: lastIssues } : {});
    let raw: unknown;
    try {
      raw = await llm.generateJson({
        system: prompt.system,
        user: prompt.user,
        jsonSchema: GENERATE_JSON_SCHEMA,
        temperature: GENERATE_TEMPERATURE,
        maxOutputTokens: GENERATE_MAX_OUTPUT_TOKENS,
      });
    } catch (err) {
      if (!isBadJsonError(err)) throw err;
      lastIssues = ["応答が JSON として読めませんでした。指定の JSON の形だけを返してください"];
      allIssues.push(...lastIssues.map((s) => `[${attempt}回目] ${s}`));
      continue;
    }

    const shaped = checkModelOutput(raw);
    if (!shaped.ok) {
      lastIssues = shaped.issues;
      allIssues.push(...lastIssues.map((s) => `[${attempt}回目] ${s}`));
      continue;
    }

    const quiz = buildSecretQuiz(shaped.output, input, {
      quizId,
      createdAt: deps.now().toISOString(),
      model: config.model,
    });
    const issues = validateQuiz(quiz, input.diff, config);
    if (issues.length === 0) return quiz;
    lastIssues = issues;
    allIssues.push(...issues.map((s) => `[${attempt}回目] ${s}`));
  }

  throw new QuizValidationError(`出題の検証に${maxAttempts}回失敗しました`, allIssues);
}
