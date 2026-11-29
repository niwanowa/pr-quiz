import { describe, expect, it } from "vitest";
import { renderAnswerTemplate } from "../../src/shared/template.js";

describe("renderAnswerTemplate", () => {
  it("3.6.1 の形（問番号の数だけ行がある）", () => {
    expect(renderAnswerTemplate([1, 2, 3])).toBe("```text\n## 回答\n1. \n2. \n3. \n```");
  });
  it("問題数に合わせる", () => {
    expect(renderAnswerTemplate([1, 2]).split("\n")).toHaveLength(5);
  });
});
