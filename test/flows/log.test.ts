// src/log.ts（ActionsLogger）のテスト
import { describe, expect, it } from "vitest";
import { ActionsLogger, escapeCommandData, escapeCommandProperty } from "../../src/log.js";
import { TEST_GEMINI_KEY, TEST_STORE_KEY_B64 } from "../fixtures/index.js";

function capture() {
  const lines: string[] = [];
  return { lines, logger: new ActionsLogger({ write: (l) => lines.push(l) }) };
}

describe("ActionsLogger", () => {
  it("warn / error はワークフローコマンド、info はふつうの行", () => {
    const { lines, logger } = capture();
    logger.info("hello", { pr: 12 });
    logger.warn("careful", { ok: true });
    logger.error("bad");
    logger.notice("note");
    expect(lines).toEqual(["hello pr=12", "::warning::careful ok=true", "::error::bad", "::notice::note"]);
  });

  it("改行・%・:: を無害化する（ワークフローコマンドの注入対策）", () => {
    const { lines, logger } = capture();
    logger.info("x\n::set-output name=a::b", { branch: "$(curl evil)\n::add-mask::z" });
    logger.error("50%\r\nnext");
    for (const l of lines) {
      expect(l).not.toMatch(/[\r\n]/);
      expect(l.startsWith("::") && !l.startsWith("::error::")).toBe(false);
    }
    expect(lines[0]).not.toContain("::set-output");
    expect(lines[1]).toBe("::error::50%25%0D%0Anext");
    expect(escapeCommandData("a::b")).toBe("a: :b");
    expect(escapeCommandProperty("t:i,t")).toBe("t%3Ai%2Ct");
  });

  it("シークレットを ::add-mask:: し、以降の出力では *** にする", () => {
    const { lines, logger } = capture();
    logger.addSecret(TEST_GEMINI_KEY);
    logger.addSecret(TEST_STORE_KEY_B64);
    logger.addSecret("");
    logger.addSecret(undefined);
    expect(lines).toEqual([`::add-mask::${TEST_GEMINI_KEY}`, `::add-mask::${TEST_STORE_KEY_B64}`]);
    logger.error(`key=${TEST_GEMINI_KEY}`);
    logger.info("store", { k: TEST_STORE_KEY_B64 });
    expect(lines[2]).toBe("::error::key=***");
    expect(lines[3]).not.toContain(TEST_STORE_KEY_B64);
  });

  it("title 付きの ::error", () => {
    const { lines, logger } = capture();
    logger.errorWithTitle("pr-quiz", "フォークからのPRにはシークレットが渡らないため、クイズを実行できません。");
    expect(lines).toEqual(["::error title=pr-quiz::フォークからのPRにはシークレットが渡らないため、クイズを実行できません。"]);
  });
});
