import { describe, expect, it } from "vitest";
import {
  findBotComment,
  findCards,
  findCurrentHeader,
  findHeaders,
  formatMarker,
  formatState,
  initialState,
  lastMarker,
  leadMarker,
  parseState,
  readState,
  withoutStoreMarker,
  type MarkerFields,
} from "../../src/github/markers.js";
import type { IssueComment } from "../../src/shared/ports.js";
import type { QuizState } from "../../src/shared/types.js";
import { BOT_LOGIN, MemoryLogger } from "../fakes/fake-github.js";
import { commentFixture } from "../fixtures/index.js";

const SHA = "abc1234def5678abc1234def5678abc1234def56";
let nextId = 1;
function c(body: string, opts: Partial<IssueComment> = {}): IssueComment {
  return {
    id: nextId++,
    body,
    userLogin: BOT_LOGIN,
    userType: "Bot",
    authorAssociation: "NONE",
    createdAt: "2026-12-10T03:00:00Z",
    ...opts,
  };
}

describe("markers", () => {
  it("組み立てと解析の往復", () => {
    const m = formatMarker("card", { quiz: "9f2c1a7e4b3d4e0f", n: 1, kind: "choice", sha: SHA });
    expect(m).toBe(`<!-- pr-quiz:card v=1 quiz=9f2c1a7e4b3d4e0f n=1 kind=choice sha=${SHA} -->`);
    expect(leadMarker(`${m}\n### 問1`)).toEqual({ kind: "card", fields: { quiz: "9f2c1a7e4b3d4e0f", n: "1", kind: "choice", sha: SHA } });
    expect(() => formatMarker("card", { quiz: "a b" })).toThrow();
    expect(() => formatMarker("card", { quiz: "-->" })).toThrow();
  });

  it("fixture のヘッダーとカードを読む", () => {
    const h = leadMarker(commentFixture("header"));
    expect(h).toEqual({ kind: "quiz", fields: { id: "9f2c1a7e4b3d4e0f", sha: SHA, count: "3" } });
    expect(lastMarker(commentFixture("header"), "store")?.fields.data).toBe("FAKE_SAMPLE_NOT_A_REAL_CIPHERTEXT");
    expect(readState(commentFixture("header"))).toEqual(initialState());
    expect(leadMarker(commentFixture("card-free-3"))?.fields).toMatchObject({ n: "3", kind: "free" });
    // 先頭行以外のマーカーは種類を決めない
    expect(leadMarker(`hello\n${commentFixture("card-choice-1")}`)).toBeNull();
  });

  it("github-actions[bot] 以外が書いたマーカーは無視", () => {
    const fake = c(commentFixture("header"), { userLogin: "mallory", userType: "User" });
    const fakeBot = c(commentFixture("header"), { userLogin: "github-actions[bot]", userType: "User" });
    const other = c(commentFixture("header"), { userLogin: "evil[bot]", userType: "Bot" });
    expect(findHeaders([fake, fakeBot, other])).toEqual([]);
    expect(findCards([c(commentFixture("card-choice-1"), { userLogin: "mallory", userType: "User" })], "9f2c1a7e4b3d4e0f").size).toBe(0);
  });

  it("今のSHAの最新ヘッダーを選ぶ。superseded は選ばない", () => {
    const old = c(commentFixture("header"), { createdAt: "2026-12-10T03:00:00Z" });
    const newer = c(commentFixture("header").replace("id=9f2c1a7e4b3d4e0f", "id=1111111111111111"), { createdAt: "2026-12-10T04:00:00Z" });
    const sup = c(`${formatMarker("quiz-superseded", { id: "2222222222222222", sha: SHA, by: "f".repeat(40) })}\n## 無効`, {
      createdAt: "2026-12-10T05:00:00Z",
    });
    const otherSha = c(commentFixture("header").replace(`sha=${SHA}`, `sha=${"e".repeat(40)}`), { createdAt: "2026-12-10T06:00:00Z" });
    expect(findCurrentHeader([newer, old, sup, otherSha], SHA)?.quizId).toBe("1111111111111111");
    expect(findCurrentHeader([sup], SHA)).toBeNull();
    expect(findCurrentHeader([old], "0".repeat(40))).toBeNull();
  });

  it("カードを quiz と n で引ける（重複は最初のもの）", () => {
    const c1 = c(commentFixture("card-choice-1"));
    const c1dup = c(commentFixture("card-choice-1"), { createdAt: "2026-12-10T03:10:00Z" });
    const c3 = c(commentFixture("card-free-3"));
    const sup = c(`${formatMarker("card-superseded", { quiz: "9f2c1a7e4b3d4e0f", n: 2, by: "f".repeat(40) })}\n### 問2 / 3（無効）`);
    const cards = findCards([c1dup, c3, c1, sup], "9f2c1a7e4b3d4e0f");
    expect([...cards.keys()].sort()).toEqual([1, 3]);
    expect(cards.get(1)?.comment.id).toBe(c1.id);
    expect(cards.get(3)?.kind).toBe("free");
    expect(findCards([c1], "0000000000000000").size).toBe(0);
  });

  it("findBotComment は fields の一致で引く", () => {
    const rl = c(formatMarker("ratelimit", { phase: "grade", sha: SHA, state: "open" }));
    expect(findBotComment([rl], "ratelimit", { phase: "grade", sha: SHA })?.id).toBe(rl.id);
    expect(findBotComment([rl], "ratelimit", { phase: "generate", sha: SHA })).toBeNull();
  });

  it("state ⇔ QuizState の往復と `-` の扱い", () => {
    const s: QuizState = {
      attempt: 3,
      lastDigest: "0123456789abcdef",
      fails: { 1: 2, 3: 1 },
      freeCache: [{ n: 3, answerHash: "fedcba9876543210", passed: false }],
      passed: false,
    };
    const m = formatState(s);
    expect(m).toBe("<!-- pr-quiz:state v=1 attempt=3 last=0123456789abcdef fails=1:2,3:1 free=3:fedcba9876543210:fail passed=0 -->");
    expect(readState(`x\n${m}\n`)).toEqual(s);
    const init = formatState(initialState());
    expect(init).toBe("<!-- pr-quiz:state v=1 attempt=0 last=- fails=- free=- passed=0 -->");
    expect(readState(init)).toEqual(initialState());
    expect(readState(formatState({ ...initialState(), passed: true, fails: { 2: 0 } }))).toEqual({ ...initialState(), passed: true });
  });

  it("壊れた state は初期値として扱い、ログに出す", () => {
    const logger = new MemoryLogger();
    const bads: MarkerFields[] = [
      { attempt: "x", last: "-", fails: "-", free: "-", passed: "0" },
      { attempt: "1", last: "nothex", fails: "-", free: "-", passed: "0" },
      { attempt: "1", last: "-", fails: "1-2", free: "-", passed: "0" },
      { attempt: "1", last: "-", fails: "-", free: "3:zz:pass", passed: "0" },
      { attempt: "1", last: "-", fails: "-", free: "-", passed: "2" },
      { attempt: "1" },
    ];
    for (const bad of bads) {
      expect(parseState(bad, logger)).toEqual(initialState());
    }
    expect(parseState(null, logger)).toEqual(initialState());
    expect(logger.lines.filter((l) => l.level === "warn")).toHaveLength(7);
  });

  it("store マーカーを除いた本文", () => {
    expect(withoutStoreMarker(commentFixture("header"))).not.toContain("pr-quiz:store");
    expect(withoutStoreMarker(commentFixture("header"))).toContain("pr-quiz:state");
  });
});
