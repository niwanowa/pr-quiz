import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, loadConfig } from "../../src/shared/config.js";
import { ConfigError } from "../../src/shared/errors.js";

describe("DEFAULT_CONFIG", () => {
  it("SPEC 4.3 の既定値", () => {
    expect(DEFAULT_CONFIG.model).toBe("gemini-4-hydrogen");
    expect(DEFAULT_CONFIG.questionCount).toBe(3);
    expect(DEFAULT_CONFIG.freeTextQuestions).toBe(1);
    expect(DEFAULT_CONFIG.language).toBe("ja");
    expect(DEFAULT_CONFIG.maxDiffChars).toBe(60000);
    expect(DEFAULT_CONFIG.minChangedLines).toBe(3);
    expect(DEFAULT_CONFIG.skipPaths).toEqual([
      "**/*.md",
      "**/*.lock",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "**/*.snap",
      "dist/**",
    ]);
    expect(DEFAULT_CONFIG.skipLabel).toBe("quiz-skip");
    expect(DEFAULT_CONFIG.statusContext).toBe("pr-quiz");
    expect(DEFAULT_CONFIG.skipDrafts).toBe(true);
    expect(DEFAULT_CONFIG.generateMaxAttempts).toBe(2);
    expect(DEFAULT_CONFIG.retry).toEqual({
      maxAttempts: 4,
      baseDelayMs: 2000,
      maxDelayMs: 60000,
      totalBudgetMs: 180000,
    });
  });

  it("オーナーのユーザー名を持たない", () => {
    const json = JSON.stringify(DEFAULT_CONFIG);
    expect(json).not.toMatch(/owner/i);
    expect(json).not.toContain("niwanowa");
  });
});

describe("loadConfig", () => {
  it("空の env なら既定値（コピー）", () => {
    const c = loadConfig({});
    expect(c).toEqual(DEFAULT_CONFIG);
    c.skipPaths.push("x");
    expect(DEFAULT_CONFIG.skipPaths).not.toContain("x");
  });

  it("空文字の入力は未指定として扱う", () => {
    const c = loadConfig({ PR_QUIZ_MODEL: "", PR_QUIZ_QUESTION_COUNT: "  ", PR_QUIZ_SKIP_PATHS: "" });
    expect(c.model).toBe("gemini-4-hydrogen");
    expect(c.questionCount).toBe(3);
    expect(c.skipPaths).toEqual(DEFAULT_CONFIG.skipPaths);
  });

  it("各入力を読む", () => {
    const c = loadConfig({
      PR_QUIZ_MODEL: "gemini-4-other",
      PR_QUIZ_QUESTION_COUNT: "4",
      PR_QUIZ_FREE_TEXT_QUESTIONS: "0",
      PR_QUIZ_MAX_DIFF_CHARS: "30000",
      PR_QUIZ_MIN_CHANGED_LINES: "10",
      PR_QUIZ_SKIP_PATHS: "docs/**\r\n\n  *.txt  \n# comment",
      PR_QUIZ_SKIP_LABEL: "no-quiz",
      PR_QUIZ_SKIP_DRAFTS: "false",
    });
    expect(c.model).toBe("gemini-4-other");
    expect(c.questionCount).toBe(4);
    expect(c.freeTextQuestions).toBe(0);
    expect(c.maxDiffChars).toBe(30000);
    expect(c.minChangedLines).toBe(10);
    expect(c.skipPaths).toEqual(["docs/**", "*.txt"]);
    expect(c.skipLabel).toBe("no-quiz");
    expect(c.skipDrafts).toBe(false);
  });

  it("questionCount を 1〜5 に丸める", () => {
    expect(loadConfig({ PR_QUIZ_QUESTION_COUNT: "0" }).questionCount).toBe(1);
    expect(loadConfig({ PR_QUIZ_QUESTION_COUNT: "9" }).questionCount).toBe(5);
  });

  it("freeTextQuestions は 0 か 1（2以上は1）", () => {
    expect(loadConfig({ PR_QUIZ_FREE_TEXT_QUESTIONS: "2" }).freeTextQuestions).toBe(1);
    expect(loadConfig({ PR_QUIZ_FREE_TEXT_QUESTIONS: "-1" }).freeTextQuestions).toBe(0);
  });

  it("問題数1なら記述は0にする（記述だけのクイズにしない）", () => {
    expect(loadConfig({ PR_QUIZ_QUESTION_COUNT: "1" }).freeTextQuestions).toBe(0);
  });

  it("statusContext は入力で変えられない", () => {
    const c = loadConfig({ PR_QUIZ_STATUS_CONTEXT: "other" } as Record<string, string>);
    expect(c.statusContext).toBe("pr-quiz");
  });

  it("不正な値は ConfigError", () => {
    expect(() => loadConfig({ PR_QUIZ_QUESTION_COUNT: "three" })).toThrow(ConfigError);
    expect(() => loadConfig({ PR_QUIZ_SKIP_DRAFTS: "maybe" })).toThrow(ConfigError);
    expect(() => loadConfig({ PR_QUIZ_MODEL: "bad model; rm -rf" })).toThrow(ConfigError);
    expect(() => loadConfig({ PR_QUIZ_SKIP_LABEL: "a\nb" })).toThrow(ConfigError);
  });
});
