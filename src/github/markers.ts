// マーカー（SPEC 3.5）の組み立てと解析、有効なヘッダーとカードの検索、state ⇔ QuizState。
// 信頼するのは github-actions[bot]（User 型でないもの）が書いたコメントだけ。
import type { IssueComment, Logger } from "../shared/ports.js";
import type { QuizState } from "../shared/types.js";

export const BOT_LOGIN = "github-actions[bot]";

export type MarkerKind =
  | "quiz" | "quiz-superseded" | "store" | "state" | "card" | "card-superseded"
  | "pass" | "parse-error" | "ratelimit" | "error" | "skip" | "skip-denied" | "fork";

export type MarkerFields = Record<string, string>;

export interface Marker { kind: MarkerKind; fields: MarkerFields }

const KINDS: ReadonlySet<string> = new Set<MarkerKind>([
  "quiz", "quiz-superseded", "store", "state", "card", "card-superseded",
  "pass", "parse-error", "ratelimit", "error", "skip", "skip-denied", "fork",
]);

const VALUE_RE = /^[^\s<>]+$/;

/** `<!-- pr-quiz:<kind> v=1 key=value ... -->`。値に空白や < > を含めない */
export function formatMarker(kind: MarkerKind, fields: Record<string, string | number>): string {
  const parts = [`pr-quiz:${kind}`, "v=1"];
  for (const [k, v] of Object.entries(fields)) {
    const s = String(v);
    if (!/^[a-z][a-z0-9]*$/.test(k) || !VALUE_RE.test(s)) {
      throw new Error(`invalid marker field ${k}`);
    }
    parts.push(`${k}=${s}`);
  }
  return `<!-- ${parts.join(" ")} -->`;
}

const MARKER_RE = /<!-- pr-quiz:([a-z-]+) v=1((?: [a-z][a-z0-9]*=[^\s<>]+)*) -->/g;

function toMarker(m: RegExpExecArray): Marker | null {
  const kind = m[1];
  if (kind === undefined || !KINDS.has(kind)) return null;
  const fields: MarkerFields = {};
  for (const kv of (m[2] ?? "").trim().split(" ").filter((s) => s !== "")) {
    const i = kv.indexOf("=");
    fields[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return { kind: kind as MarkerKind, fields };
}

/** 本文の先頭行のマーカー（コメントの種類を決める）。無ければ null */
export function leadMarker(body: string): Marker | null {
  const first = body.replace(/^﻿/, "").split("\n", 1)[0]?.trim() ?? "";
  MARKER_RE.lastIndex = 0;
  const m = new RegExp(`^${MARKER_RE.source}$`).exec(first);
  return m === null ? null : toMarker(m);
}

/** 本文の中で最後に出てくる kind のマーカー（state / store は末尾にある） */
export function lastMarker(body: string, kind: MarkerKind): Marker | null {
  let found: Marker | null = null;
  for (const m of body.matchAll(MARKER_RE)) {
    const mk = toMarker(m);
    if (mk !== null && mk.kind === kind) found = mk;
  }
  return found;
}

/** store マーカーを除いた本文（漏えいチェックは暗号ブロック以外に対して行う） */
export function withoutStoreMarker(body: string): string {
  return body.replace(/<!-- pr-quiz:store v=1 data=[A-Za-z0-9_-]* -->/g, "");
}

export function isTrustedBot(c: Pick<IssueComment, "userLogin" | "userType">): boolean {
  return c.userLogin === BOT_LOGIN && c.userType === "Bot";
}

/** コメントの並び順（作成時刻、同じなら id） */
export function compareComments(a: IssueComment, b: IssueComment): number {
  const ta = Date.parse(a.createdAt);
  const tb = Date.parse(b.createdAt);
  if (ta !== tb) return ta - tb;
  return a.id - b.id;
}

// ---- ヘッダー ----

export interface HeaderRef {
  comment: IssueComment;
  quizId: string;
  sha: string;
  count: number;
  /** ワークフローを変更するPRか（ヘッダーの注意書き用。マーカーの wf=1） */
  touchesWorkflows: boolean;
  /** 暗号ブロック（無ければ null） */
  storeData: string | null;
}

export function readHeader(c: IssueComment): HeaderRef | null {
  if (!isTrustedBot(c)) return null;
  const lead = leadMarker(c.body);
  if (lead === null || lead.kind !== "quiz") return null;
  const { id, sha, count } = lead.fields;
  if (id === undefined || sha === undefined || count === undefined) return null;
  if (!/^[0-9a-f]{16}$/.test(id) || !/^[0-9a-f]{7,64}$/i.test(sha) || !/^\d+$/.test(count)) return null;
  const store = lastMarker(c.body, "store");
  return {
    comment: c,
    quizId: id,
    sha,
    count: Number.parseInt(count, 10),
    touchesWorkflows: lead.fields.wf === "1",
    storeData: store?.fields.data ?? null,
  };
}

/** bot が書いた有効なヘッダー（superseded でない quiz）をすべて、古い順に */
export function findHeaders(comments: IssueComment[]): HeaderRef[] {
  return [...comments]
    .sort(compareComments)
    .map(readHeader)
    .filter((h): h is HeaderRef => h !== null);
}

/** 今の head SHA 用の、いちばん新しい有効なヘッダー */
export function findCurrentHeader(comments: IssueComment[], headSha: string): HeaderRef | null {
  const hs = findHeaders(comments).filter((h) => h.sha.toLowerCase() === headSha.toLowerCase());
  return hs.length === 0 ? null : (hs[hs.length - 1] ?? null);
}

// ---- カード ----

export interface CardRef {
  comment: IssueComment;
  quizId: string;
  n: number;
  kind: "choice" | "free";
  sha: string;
}

export function readCard(c: IssueComment): CardRef | null {
  if (!isTrustedBot(c)) return null;
  const lead = leadMarker(c.body);
  if (lead === null || lead.kind !== "card") return null;
  const { quiz, n, kind, sha } = lead.fields;
  if (quiz === undefined || n === undefined || sha === undefined) return null;
  if (kind !== "choice" && kind !== "free") return null;
  if (!/^\d+$/.test(n)) return null;
  return { comment: c, quizId: quiz, n: Number.parseInt(n, 10), kind, sha };
}

/** quizId のカードを n で引く。同じ n が複数あれば最初のもの */
export function findCards(comments: IssueComment[], quizId: string): Map<number, CardRef> {
  const out = new Map<number, CardRef>();
  for (const c of [...comments].sort(compareComments)) {
    const card = readCard(c);
    if (card === null || card.quizId !== quizId) continue;
    if (!out.has(card.n)) out.set(card.n, card);
  }
  return out;
}

/** bot のコメントのうち、先頭マーカーが kind で、fields が全部一致するもの（最初の1つ） */
export function findBotComment(
  comments: IssueComment[],
  kind: MarkerKind,
  match: Record<string, string>,
): IssueComment | null {
  for (const c of [...comments].sort(compareComments)) {
    if (!isTrustedBot(c)) continue;
    const lead = leadMarker(c.body);
    if (lead === null || lead.kind !== kind) continue;
    if (Object.entries(match).every(([k, v]) => lead.fields[k] === v)) return c;
  }
  return null;
}

// ---- state ----

export function initialState(): QuizState {
  return { attempt: 0, lastDigest: null, fails: {}, freeCache: [], passed: false };
}

export function formatState(s: QuizState): string {
  const fails = Object.entries(s.fails)
    .map(([n, c]) => [Number(n), c] as const)
    .filter(([, c]) => c > 0)
    .sort((a, b) => a[0] - b[0])
    .map(([n, c]) => `${n}:${c}`)
    .join(",");
  const free = [...s.freeCache]
    .sort((a, b) => a.n - b.n)
    .map((f) => `${f.n}:${f.answerHash}:${f.passed ? "pass" : "fail"}`)
    .join(",");
  return formatMarker("state", {
    attempt: s.attempt,
    last: s.lastDigest ?? "-",
    fails: fails === "" ? "-" : fails,
    free: free === "" ? "-" : free,
    passed: s.passed ? 1 : 0,
  });
}

/** state マーカーの fields を QuizState に。壊れていたら初期値（ログに warn） */
export function parseState(fields: MarkerFields | null, logger?: Logger): QuizState {
  if (fields === null) {
    logger?.warn("state マーカーが見つからないため、初期値として扱います");
    return initialState();
  }
  try {
    const attempt = fields.attempt;
    const last = fields.last;
    const fails = fields.fails;
    const free = fields.free;
    const passed = fields.passed;
    if (attempt === undefined || !/^\d+$/.test(attempt)) throw new Error("attempt");
    if (last === undefined || !(last === "-" || /^[0-9a-f]{16}$/.test(last))) throw new Error("last");
    if (passed !== "0" && passed !== "1") throw new Error("passed");
    const failsRec: Record<number, number> = {};
    if (fails === undefined) throw new Error("fails");
    if (fails !== "-") {
      for (const part of fails.split(",")) {
        const m = /^(\d+):(\d+)$/.exec(part);
        if (m === null || m[1] === undefined || m[2] === undefined) throw new Error("fails");
        failsRec[Number.parseInt(m[1], 10)] = Number.parseInt(m[2], 10);
      }
    }
    const freeCache: QuizState["freeCache"] = [];
    if (free === undefined) throw new Error("free");
    if (free !== "-") {
      for (const part of free.split(",")) {
        const m = /^(\d+):([0-9a-f]{16}):(pass|fail)$/.exec(part);
        if (m === null || m[1] === undefined || m[2] === undefined) throw new Error("free");
        freeCache.push({ n: Number.parseInt(m[1], 10), answerHash: m[2], passed: m[3] === "pass" });
      }
    }
    return {
      attempt: Number.parseInt(attempt, 10),
      lastDigest: last === "-" ? null : last,
      fails: failsRec,
      freeCache,
      passed: passed === "1",
    };
  } catch (err) {
    logger?.warn("state マーカーが壊れているため、初期値として扱います", {
      field: err instanceof Error ? err.message : "unknown",
    });
    return initialState();
  }
}

/** ヘッダー本文から state を読む */
export function readState(body: string, logger?: Logger): QuizState {
  return parseState(lastMarker(body, "state")?.fields ?? null, logger);
}
