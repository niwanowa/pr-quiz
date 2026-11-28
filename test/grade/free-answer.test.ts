import { describe, expect, it } from "vitest";
import { matchFreeAnswer, pickFreeAnswer } from "../../src/grade/free-answer.js";
import type { FreeAnswerCandidate } from "../../src/shared/types.js";
import { commentFixture } from "../fixtures/index.js";
import { pub } from "./helpers.js";

const HEADER_AT = "2026-12-10T03:00:00Z";

describe("matchFreeAnswer", () => {
  it.each([
    ["問3: 通信しない", "通信しない"],
    ["問3：通信しない", "通信しない"],
    ["問 3: 通信しない", "通信しない"],
    ["問３：通信しない", "通信しない"],
    ["  問3:通信しない", "通信しない"],
    ["\n\n問3: 1行目\n2行目", "1行目\n2行目"],
  ])("%j → prefix", (body, text) => {
    expect(matchFreeAnswer(body, pub())).toEqual({ kind: "answer", n: 3, text, via: "prefix" });
  });

  it("fixture answer-prefix", () => {
    const m = matchFreeAnswer(commentFixture("answer-prefix"), pub());
    expect(m).toMatchObject({ kind: "answer", n: 3, via: "prefix" });
  });

  it("カード見出しを含む引用 + 本文 → quote（引用の行を除いた本文）", () => {
    expect(matchFreeAnswer(commentFixture("answer-quote"), pub())).toEqual({
      kind: "answer",
      n: 3,
      text: "2回目は保存済みの結果を返すので通信しません。空の一覧でも保存されます。",
      via: "quote",
    });
  });

  it("CRLF の引用でも読める", () => {
    const m = matchFreeAnswer(commentFixture("answer-quote").replace(/\n/g, "\r\n"), pub());
    expect(m).toMatchObject({ kind: "answer", n: 3, via: "quote" });
  });

  it("`問3:` と問2カードの引用が両方 → `問3:` が勝つ", () => {
    const body = "問3: 通信しない\n\n> ### 問2 / 3（選択肢）\n> writeCache() が呼ばれるのは？";
    expect(matchFreeAnswer(body, pub())).toMatchObject({ kind: "answer", n: 3, via: "prefix" });
  });

  it("`問1:`（選択肢の問）でも番号は返す（扱いは pickFreeAnswer が決める）", () => {
    expect(matchFreeAnswer("問1: C", pub())).toEqual({ kind: "answer", n: 1, text: "C", via: "prefix" });
  });

  it("引用だけで本文が無い → 空の答え", () => {
    expect(matchFreeAnswer("> ### 問3 / 3（記述）\n>\n> 何が変わりますか？\n", pub())).toEqual({
      kind: "answer",
      n: 3,
      text: "",
      via: "quote",
    });
  });

  it("別のコメントの引用・選択肢カードの引用・普通の会話・先頭以外の行の `問3:` → not_answer", () => {
    for (const body of [
      "> それってどういう意味？\n\nキャッシュの話です",
      "> ### 問1 / 3（選択肢）\n> どれですか？\n\nC だと思う",
      "LGTM。問3 は難しかった",
      "メモ\n問3: 通信しない",
      "",
      "## 回答\n1. C",
    ]) {
      expect(matchFreeAnswer(body, pub())).toEqual({ kind: "not_answer" });
    }
  });
});

function cand(commentId: number, createdAt: string, body: string): FreeAnswerCandidate {
  return { commentId, createdAt, body };
}

describe("pickFreeAnswer", () => {
  it("ヘッダーより前の候補は使わない（同時刻は使う）", () => {
    const r = pickFreeAnswer(
      [cand(1, "2026-12-10T02:59:59Z", "問3: 古い"), cand(2, "2026-12-10T03:00:00Z", "問3: 同時刻")],
      pub(),
      HEADER_AT,
    );
    expect(r.picks.get(3)).toEqual({ text: "同時刻", commentId: 2 });
  });

  it("新しい候補が勝つ。同時刻は id が大きい方", () => {
    const r = pickFreeAnswer(
      [
        cand(10, "2026-12-10T03:05:00Z", "問3: 新しい"),
        cand(5, "2026-12-10T03:01:00Z", "問3: 古い"),
      ],
      pub(),
      HEADER_AT,
    );
    expect(r.picks.get(3)).toEqual({ text: "新しい", commentId: 10 });
    const s = pickFreeAnswer(
      [cand(21, "2026-12-10T03:05:00Z", "問3: 大きいid"), cand(20, "2026-12-10T03:05:00Z", "問3: 小さいid")],
      pub(),
      HEADER_AT,
    );
    expect(s.picks.get(3)).toEqual({ text: "大きいid", commentId: 21 });
  });

  it("古い候補が編集されても、新しい候補が勝つ（本文は今の本文を使う）", () => {
    const r = pickFreeAnswer(
      [cand(1, "2026-12-10T03:01:00Z", "問3: 古い候補を編集した"), cand(2, "2026-12-10T03:02:00Z", "> ### 問3 / 3（記述）\n\n新しい候補")],
      pub(),
      HEADER_AT,
    );
    expect(r.picks.get(3)).toEqual({ text: "新しい候補", commentId: 2 });
  });

  it("いちばん新しい候補が空なら empty（古い候補に戻らない）", () => {
    const r = pickFreeAnswer(
      [cand(1, "2026-12-10T03:01:00Z", "問3: 中身あり"), cand(2, "2026-12-10T03:02:00Z", "問3:   ")],
      pub(),
      HEADER_AT,
    );
    expect(r.picks.get(3)).toEqual({ empty: true, commentId: 2 });
  });

  it("`## 回答` の本文は候補にしない", () => {
    const r = pickFreeAnswer(
      [cand(1, "2026-12-10T03:01:00Z", "問3: 使う"), cand(2, "2026-12-10T03:02:00Z", commentFixture("answer-fallback"))],
      pub(),
      HEADER_AT,
    );
    expect(r.picks.get(3)).toEqual({ text: "使う", commentId: 1 });
    expect(r.notices).toEqual([]);
  });

  it("答えでないコメントは無視（候補が無ければ picks に入らない）", () => {
    const r = pickFreeAnswer([cand(1, "2026-12-10T03:01:00Z", "問3 むずかしい")], pub(), HEADER_AT);
    expect(r.picks.size).toBe(0);
    expect(r.notices).toEqual([]);
  });

  it("N が選択肢の問 → choice_answered_by_comment、存在しない N → unknown_question（答えにしない）", () => {
    const r = pickFreeAnswer(
      [
        cand(1, "2026-12-10T03:01:00Z", "問1: C"),
        cand(2, "2026-12-10T03:02:00Z", "問1: B"),
        cand(3, "2026-12-10T03:03:00Z", "問7: なにか"),
      ],
      pub(),
      HEADER_AT,
    );
    expect(r.picks.size).toBe(0);
    expect(r.notices).toEqual([
      { n: 1, code: "choice_answered_by_comment", commentId: 2 },
      { n: 7, code: "unknown_question", commentId: 3 },
    ]);
  });
});
