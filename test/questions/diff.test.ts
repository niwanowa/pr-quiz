import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prepareDiff, splitDiff } from "../../src/questions/diff.js";
import { DEFAULT_CONFIG, type QuizConfig } from "../../src/shared/config.js";
import { diffFixture } from "../fixtures/index.js";

function cfg(over: Partial<QuizConfig> = {}): QuizConfig {
  return { ...DEFAULT_CONFIG, skipPaths: [...DEFAULT_CONFIG.skipPaths], ...over };
}

const sha = (s: string) => `sha256:${createHash("sha256").update(s, "utf8").digest("hex")}`;

describe("prepareDiff", () => {
  it("small.diff: ファイル・変更行・meaningful・digest", () => {
    const d = prepareDiff(diffFixture("small"), cfg());
    expect(d.files).toEqual(["src/api/books.ts", "src/cache.ts"]);
    // books.ts: +1, +4, -1, +3 = 9 / cache.ts: +9
    expect(d.changedLines).toBe(18);
    expect(d.meaningful).toBe(true);
    expect(d.truncated).toBe(false);
    expect(d.touchesWorkflows).toBe(false);
    expect(d.text).toContain("diff --git a/src/api/books.ts b/src/api/books.ts");
    expect(d.text).toContain("diff --git a/src/cache.ts b/src/cache.ts");
    expect(d.text.endsWith("\n")).toBe(true);
    expect(d.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(d.digest).toBe(sha(d.text));
  });

  it("digest は同じ入力なら同じ、差分が変われば変わる。CRLF は LF にそろえる", () => {
    const raw = diffFixture("small");
    const a = prepareDiff(raw, cfg());
    const b = prepareDiff(raw, cfg());
    expect(a.digest).toBe(b.digest);
    expect(prepareDiff(raw.replace(/\n/g, "\r\n"), cfg()).digest).toBe(a.digest);
    expect(prepareDiff(raw.replace("return books;", "return [...books];"), cfg()).digest).not.toBe(a.digest);
  });

  it("skipPaths の除外: lock-only は全部除外されて meaningful=false", () => {
    const d = prepareDiff(diffFixture("lock-only"), cfg());
    expect(d.files).toEqual([]);
    expect(d.changedLines).toBe(0);
    expect(d.meaningful).toBe(false);
    expect(d.text).toBe("");
  });

  it("skipPaths の除外: 指定したパスだけ落ち、変更行もそのぶん減る", () => {
    const d = prepareDiff(diffFixture("small"), cfg({ skipPaths: ["src/cache.ts"] }));
    expect(d.files).toEqual(["src/api/books.ts"]);
    expect(d.changedLines).toBe(9);
    expect(d.text).not.toContain("src/cache.ts b/src/cache.ts");
  });

  it("skipPaths は dot: true（.github 配下にも当たる）", () => {
    const d = prepareDiff(diffFixture("workflow-change"), cfg({ skipPaths: ["**/*.yml"] }));
    expect(d.files).toEqual(["src/api/books.ts"]);
  });

  it("skipPaths が空なら何も除外しない", () => {
    const d = prepareDiff(diffFixture("lock-only"), cfg({ skipPaths: [] }));
    expect(d.files).toEqual(["package-lock.json", "README.md"]);
    expect(d.changedLines).toBe(3);
    expect(d.meaningful).toBe(true);
  });

  it("meaningful: 0行（空の差分）", () => {
    const d = prepareDiff("", cfg());
    expect(d.files).toEqual([]);
    expect(d.changedLines).toBe(0);
    expect(d.meaningful).toBe(false);
    expect(d.truncated).toBe(false);
  });

  it("meaningful: しきい値未満（tiny は2行）と、しきい値ちょうど", () => {
    expect(prepareDiff(diffFixture("tiny"), cfg()).changedLines).toBe(2);
    expect(prepareDiff(diffFixture("tiny"), cfg()).meaningful).toBe(false);
    expect(prepareDiff(diffFixture("tiny"), cfg({ minChangedLines: 2 })).meaningful).toBe(true);
  });

  it("変更行: `+++` / `---` ヘッダは数えないが、hunk の中の `---` / `+++` で始まる行は数える", () => {
    const raw = [
      "diff --git a/db/q.sql b/db/q.sql",
      "index 1..2 100644",
      "--- a/db/q.sql",
      "+++ b/db/q.sql",
      "@@ -1,3 +1,3 @@",
      " select 1;",
      "--- old comment",
      "+++ new comment",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    const d = prepareDiff(raw, cfg({ minChangedLines: 1 }));
    expect(d.files).toEqual(["db/q.sql"]);
    expect(d.changedLines).toBe(2);
  });

  it("touchesWorkflows: .github/workflows/ の変更を、除外前の差分で判定する", () => {
    expect(prepareDiff(diffFixture("workflow-change"), cfg()).touchesWorkflows).toBe(true);
    const skipped = prepareDiff(diffFixture("workflow-change"), cfg({ skipPaths: [".github/**"] }));
    expect(skipped.files).toEqual(["src/api/books.ts"]);
    expect(skipped.touchesWorkflows).toBe(true);
    expect(prepareDiff(diffFixture("small"), cfg()).touchesWorkflows).toBe(false);
  });

  it("切り詰め: ファイル境界で、入るファイルだけを残して truncated=true", () => {
    const chunks = splitDiff(diffFixture("small"));
    const books = chunks[0]!;
    const cache = chunks[1]!;
    expect(books.text.length).toBeGreaterThan(cache.text.length);

    const d = prepareDiff(diffFixture("small"), cfg({ maxDiffChars: books.text.length + 5 }));
    expect(d.truncated).toBe(true);
    expect(d.files).toEqual(["src/api/books.ts"]);
    expect(d.text).toBe(books.text);
    // 変更行は切り詰め前（除外後の全ファイル）で数える
    expect(d.changedLines).toBe(18);
    expect(d.digest).toBe(sha(d.text));

    // 前のファイルが入らなくても、後ろの入るファイルは残す
    const d2 = prepareDiff(diffFixture("small"), cfg({ maxDiffChars: cache.text.length }));
    expect(d2.truncated).toBe(true);
    expect(d2.files).toEqual(["src/cache.ts"]);
  });

  it("切り詰め: どのファイルも入らなければ、最初のファイルを文字数で切る", () => {
    const d = prepareDiff(diffFixture("small"), cfg({ maxDiffChars: 120 }));
    expect(d.truncated).toBe(true);
    expect(d.files).toEqual(["src/api/books.ts"]);
    expect(d.text.length).toBeLessThanOrEqual(120);
    expect(d.text.startsWith("diff --git a/src/api/books.ts")).toBe(true);
    expect(d.text.endsWith("\n")).toBe(true);
  });

  it("ちょうど上限なら切り詰めない", () => {
    const full = prepareDiff(diffFixture("small"), cfg());
    const d = prepareDiff(diffFixture("small"), cfg({ maxDiffChars: full.text.length }));
    expect(d.truncated).toBe(false);
    expect(d.text).toBe(full.text);
  });

  it("パス: 削除は a 側、名前の変更は b 側、空白を含むパス", () => {
    const raw = [
      "diff --git a/old/gone.ts b/old/gone.ts",
      "deleted file mode 100644",
      "--- a/old/gone.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-a",
      "-b",
      "diff --git a/src/a.ts b/src/b.ts",
      "similarity index 100%",
      "rename from src/a.ts",
      "rename to src/b.ts",
      "diff --git a/docs/my file.ts b/docs/my file.ts",
      "--- a/docs/my file.ts",
      "+++ b/docs/my file.ts",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "",
    ].join("\n");
    const d = prepareDiff(raw, cfg({ minChangedLines: 1 }));
    expect(d.files).toEqual(["old/gone.ts", "src/b.ts", "docs/my file.ts"]);
    expect(d.changedLines).toBe(4);
  });

  it("名前の変更で .github/workflows/ から出ていくときも touchesWorkflows", () => {
    const raw = [
      "diff --git a/.github/workflows/ci.yml b/ci-old.yml",
      "similarity index 100%",
      "rename from .github/workflows/ci.yml",
      "rename to ci-old.yml",
      "",
    ].join("\n");
    expect(prepareDiff(raw, cfg()).touchesWorkflows).toBe(true);
  });
});
