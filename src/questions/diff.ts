// 差分の下ごしらえ（SPEC 2.1-6 / 5.1）。純関数。
import { createHash } from "node:crypto";
import picomatch from "picomatch";
import type { QuizConfig } from "../shared/config.js";
import type { PreparedDiff } from "../shared/types.js";

const WORKFLOWS_PREFIX = ".github/workflows/";

/** 差分の中の1ファイル分 */
interface FileChunk {
  /** 代表のパス（b 側。削除なら a 側） */
  path: string;
  /** a 側・b 側の両方（ワークフロー判定用。/dev/null は除く） */
  allPaths: string[];
  /** `diff --git` の行から次のファイルの手前まで（末尾は改行） */
  text: string;
  /** 追加 + 削除の行数（`+++` / `---` のヘッダは数えない） */
  changedLines: number;
}

/** `"a/foo\tbar"` のような C 形式の引用を外す（よく出る \\ \" \t \n だけ） */
function unquote(p: string): string {
  if (!(p.length >= 2 && p.startsWith('"') && p.endsWith('"'))) return p;
  return p.slice(1, -1).replace(/\\(["\\tn])/g, (_m, c: string) => {
    if (c === "t") return "\t";
    if (c === "n") return "\n";
    return c;
  });
}

/** `a/` / `b/` の接頭辞を外す */
function stripSide(p: string, side: "a" | "b"): string {
  const q = unquote(p);
  return q.startsWith(`${side}/`) ? q.slice(2) : q;
}

/** `--- a/x` / `+++ b/x` の行からパスを取る。/dev/null なら null */
function headerPath(line: string, side: "a" | "b"): string | null {
  const raw = line.slice(4).replace(/\t.*$/, "").trim();
  if (raw === "/dev/null") return null;
  return stripSide(raw, side);
}

/** `diff --git a/X b/Y` から X と Y を取る（`+++` / `---` が無いとき用） */
function gitLinePaths(line: string): { a: string | null; b: string | null } {
  const rest = line.slice("diff --git ".length);
  const quoted = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*")$/.exec(rest);
  if (quoted && quoted[1] !== undefined && quoted[2] !== undefined) {
    return { a: stripSide(quoted[1], "a"), b: stripSide(quoted[2], "b") };
  }
  // よくある形: a 側と b 側が同じパス（空白を含んでもよい）
  if (rest.startsWith("a/") && rest.length % 2 === 1) {
    const half = (rest.length - 1) / 2;
    const left = rest.slice(0, half);
    const right = rest.slice(half + 1);
    if (rest[half] === " " && right.startsWith("b/") && left.slice(2) === right.slice(2)) {
      return { a: left.slice(2), b: right.slice(2) };
    }
  }
  const idx = rest.lastIndexOf(" b/");
  if (idx > 0) return { a: stripSide(rest.slice(0, idx), "a"), b: rest.slice(idx + 3) };
  return { a: null, b: null };
}

function parseChunk(lines: string[]): FileChunk {
  const first = lines[0] ?? "";
  const fromGit = gitLinePaths(first);
  let oldPath: string | null | undefined;
  let newPath: string | null | undefined;
  let renameFrom: string | undefined;
  let renameTo: string | undefined;
  let inHunk = false;
  let changed = 0;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("--- ")) oldPath = headerPath(line, "a");
      else if (line.startsWith("+++ ")) newPath = headerPath(line, "b");
      else if (line.startsWith("rename from ")) renameFrom = unquote(line.slice(12));
      else if (line.startsWith("rename to ")) renameTo = unquote(line.slice(10));
      else if (line.startsWith("copy from ")) renameFrom = unquote(line.slice(10));
      else if (line.startsWith("copy to ")) renameTo = unquote(line.slice(8));
      continue;
    }
    if (line.startsWith("+") || line.startsWith("-")) changed++;
  }

  const bSide = newPath !== undefined ? newPath : (renameTo ?? fromGit.b);
  const aSide = oldPath !== undefined ? oldPath : (renameFrom ?? fromGit.a);
  const path = bSide ?? aSide ?? "";
  const allPaths = [aSide, bSide].filter((p): p is string => typeof p === "string" && p !== "");

  // 末尾の空行は落として、改行1つで終える
  const body = [...lines];
  while (body.length > 1 && body[body.length - 1] === "") body.pop();
  return { path, allPaths, text: `${body.join("\n")}\n`, changedLines: changed };
}

/** 生の unified diff を `diff --git` 単位のファイルに分ける。最初の `diff --git` より前は捨てる */
export function splitDiff(raw: string): FileChunk[] {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const groups: string[][] = [];
  let cur: string[] | null = null;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      cur = [line];
      groups.push(cur);
    } else if (cur) {
      cur.push(line);
    }
  }
  return groups.map(parseChunk);
}

function makeSkipMatcher(patterns: readonly string[]): (path: string) => boolean {
  const pats = patterns.filter((p) => p.trim() !== "");
  if (pats.length === 0) return () => false;
  const isMatch = picomatch(pats, { dot: true });
  return (path) => isMatch(path);
}

/** 先頭から max 文字に切る。途中で切れた最後の行は落とす（改行が1つも無ければそのまま） */
function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const s = text.slice(0, Math.max(0, max));
  const nl = s.lastIndexOf("\n");
  return nl > 0 ? s.slice(0, nl + 1) : s;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * skipPaths を除き、変更行を数え、モデルに渡す差分を作る。
 * - パスは b 側（削除なら a 側）。skipPaths は picomatch（dot: true）
 * - touchesWorkflows は除外前の全ファイル（a 側・b 側）で `.github/workflows/` 始まりがあるか
 * - changedLines は除外後のファイルの `+` / `-` 行（`+++` / `---` ヘッダは数えない）
 * - maxDiffChars を超えたら、ファイル境界で入るファイルだけを残す（前から順に、入るものを入れる）。
 *   1つも入らなければ、最初のファイルを文字数で切る。どちらも truncated = true
 */
export function prepareDiff(raw: string, config: QuizConfig): PreparedDiff {
  const all = splitDiff(raw);
  const touchesWorkflows = all.some((f) => f.allPaths.some((p) => p.startsWith(WORKFLOWS_PREFIX)));

  const isSkipped = makeSkipMatcher(config.skipPaths);
  const kept = all.filter((f) => f.path !== "" && !isSkipped(f.path));
  const changedLines = kept.reduce((sum, f) => sum + f.changedLines, 0);
  const meaningful = kept.length >= 1 && changedLines >= config.minChangedLines;

  const max = Math.max(0, Math.floor(config.maxDiffChars));
  let included: Array<{ path: string; text: string }> = [];
  let truncated = false;
  const total = kept.reduce((sum, f) => sum + f.text.length, 0);
  if (total <= max) {
    included = kept.map((f) => ({ path: f.path, text: f.text }));
  } else {
    truncated = true;
    let size = 0;
    for (const f of kept) {
      if (size + f.text.length <= max) {
        included.push({ path: f.path, text: f.text });
        size += f.text.length;
      }
    }
    const head = kept[0];
    if (included.length === 0 && head) {
      included = [{ path: head.path, text: cutText(head.text, max) }];
    }
  }

  const text = included.map((f) => f.text).join("");
  const files = [...new Set(included.map((f) => f.path))];
  return {
    text,
    files,
    changedLines,
    meaningful,
    truncated,
    touchesWorkflows,
    digest: `sha256:${sha256Hex(text)}`,
  };
}
