import { describe, expect, it } from "vitest";
import { mulberry32, seedFromString, shuffleChoices, shuffleSeed } from "../../src/questions/shuffle.js";

const CHOICES = [
  { text: "正解の文", correct: true },
  { text: "誤答その1", correct: false },
  { text: "誤答その2", correct: false },
  { text: "誤答その3", correct: false },
];

describe("shuffleChoices", () => {
  it("A〜D を振り直し、correct が並べ替え後の正解の記号を指す", () => {
    const { choices, correct } = shuffleChoices(CHOICES, shuffleSeed("9f2c1a7e4b3d4e0f", 1));
    expect(choices.map((c) => c.id)).toEqual(["A", "B", "C", "D"]);
    expect(choices.map((c) => c.text).sort()).toEqual(CHOICES.map((c) => c.text).sort());
    expect(choices.find((c) => c.id === correct)?.text).toBe("正解の文");
  });

  it("同じ種なら同じ並び、元の配列は変えない", () => {
    const before = structuredClone(CHOICES);
    const a = shuffleChoices(CHOICES, "abc:1");
    const b = shuffleChoices(CHOICES, "abc:1");
    expect(a).toEqual(b);
    expect(CHOICES).toEqual(before);
  });

  it("quizId が変わると正解の位置が散らばる（A に偏らない）", () => {
    const positions = new Map<string, number>();
    for (let i = 0; i < 200; i++) {
      const id = i.toString(16).padStart(16, "0");
      const { correct } = shuffleChoices(CHOICES, shuffleSeed(id, 1));
      positions.set(correct, (positions.get(correct) ?? 0) + 1);
    }
    for (const id of ["A", "B", "C", "D"]) {
      expect(positions.get(id) ?? 0).toBeGreaterThan(20);
    }
  });

  it("前提を満たさない入力は Error", () => {
    expect(() => shuffleChoices(CHOICES.slice(0, 3), "x")).toThrow();
    expect(() => shuffleChoices(CHOICES.map((c) => ({ ...c, correct: true })), "x")).toThrow();
    expect(() => shuffleChoices(CHOICES.map((c) => ({ ...c, correct: false })), "x")).toThrow();
  });
});

describe("乱数", () => {
  it("mulberry32 は決定的で [0,1) を返す", () => {
    const r1 = mulberry32(seedFromString("seed"));
    const r2 = mulberry32(seedFromString("seed"));
    for (let i = 0; i < 50; i++) {
      const v = r1();
      expect(v).toBe(r2());
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
    expect(seedFromString("a")).not.toBe(seedFromString("b"));
  });
});
