import { describe, expect, it } from "vitest";
import { FakeLlmClient } from "../fakes/fake-llm.js";
import { BOT_LOGIN, FakeClock, FakeGitHub, MemoryLogger } from "../fakes/fake-github.js";
import { RateLimitError } from "../../src/shared/errors.js";
import { eventFixture, geminiFixture, secretQuizFixture } from "../fixtures/index.js";

const req = { system: "s", user: "u", jsonSchema: {}, temperature: 0, maxOutputTokens: 10 };

describe("FakeLlmClient", () => {
  it("キューの順に返し、呼び出しを記録する", async () => {
    const llm = new FakeLlmClient().replyJson({ a: 1 }).replyError(new RateLimitError("x", { daily: false, attempts: 4 }));
    await expect(llm.generateJson(req)).resolves.toEqual({ a: 1 });
    await expect(llm.generateJson(req)).rejects.toBeInstanceOf(RateLimitError);
    await expect(llm.generateJson(req)).rejects.toThrow(/想定外/);
    expect(llm.callCount).toBe(3);
  });
});

describe("FakeGitHub", () => {
  it("ボットのコメントを作り、書き込みを数える", async () => {
    const gh = new FakeGitHub();
    gh.addPull({ number: 12 });
    const id = await gh.createComment(12, "hello");
    await gh.updateComment(id, "hello2");
    await gh.setStatus("a".repeat(40), { state: "pending", reason: "awaiting_answer", questionCount: 3 });
    expect(gh.writeCount).toBe(3);
    expect(gh.findComment(id)?.userLogin).toBe(BOT_LOGIN);
    expect(gh.findComment(id)?.history).toEqual(["hello", "hello2"]);
    expect(gh.latestStatus("a".repeat(40))?.update.state).toBe("pending");
  });

  it("人の編集は changes.body.from 用に編集前の本文を返す", () => {
    const gh = new FakeGitHub();
    const c = gh.seedComment({ pr: 1, body: "- [ ] A. x", userLogin: BOT_LOGIN });
    const from = gh.humanEdit(c.id, "- [x] A. x", "alice");
    expect(from).toBe("- [ ] A. x");
    expect(gh.findComment(c.id)?.lastEditor).toBe("alice");
  });

  it("failNext で次の呼び出しを失敗させる", async () => {
    const gh = new FakeGitHub();
    gh.failNext("createComment");
    await expect(gh.createComment(1, "x")).rejects.toThrow();
    await expect(gh.createComment(1, "x")).resolves.toBeTypeOf("number");
  });

  it("getPermission は未登録なら 404、Error を入れればそれを投げる", async () => {
    const gh = new FakeGitHub({ repo: "acme/app" });
    gh.setPermission("Bob", "admin");
    await expect(gh.getPermission("bob")).resolves.toBe("admin");
    await expect(gh.getPermission("carol")).rejects.toMatchObject({ status: 404 });
  });

  it("コメントの createdAt は時計で単調に進む", () => {
    const gh = new FakeGitHub({ clock: new FakeClock("2026-01-01T00:00:00.000Z") });
    const a = gh.seedComment({ pr: 1, body: "a" });
    const b = gh.seedComment({ pr: 1, body: "b" });
    expect(Date.parse(b.createdAt)).toBeGreaterThan(Date.parse(a.createdAt));
  });

  it("MemoryLogger は行を文字列にできる", () => {
    const log = new MemoryLogger();
    log.info("hello", { n: 1 });
    expect(log.text()).toContain("hello");
  });
});

describe("fixtures", () => {
  it("読める", () => {
    expect(secretQuizFixture().questions).toHaveLength(3);
    expect(geminiFixture("429-daily")).toHaveProperty("error.code", 429);
    expect(eventFixture("issue_comment-card-checked")).toHaveProperty("changes.body.from");
  });

  it("オーナー名を決め打ちしない（niwanowa をフィクスチャに使わない）", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { join, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((f) => {
        const p = join(d, f);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
    for (const f of walk(root)) {
      expect(readFileSync(f, "utf8"), f).not.toContain("niwanowa");
    }
  });
});
