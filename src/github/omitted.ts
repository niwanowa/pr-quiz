// files API から差分を組み立てたとき（406 のフォールバック）、patch が省略されたファイルの印。
// GitHub は大きすぎるファイルの patch を省略し、additions / deletions だけを返す。
// 印が無いと、そのファイルは「変更行 0」に見え、説明対象の変更なし（success）に化けてしまう（fail-open）。
//
// 印は各ファイルの見出し（`+++` の次、hunk より前）に1行で置く。差分の hunk の中の行は必ず
// `+` / `-` / 空白 / `\` で始まるので、PR の中身からこの行は作れない（作れたとしても、止まる方向にしか働かない）。

const PREFIX = "pr-quiz-patch-omitted ";

/** 印の行（パスは JSON 文字列。改行などを含んでも1行になる） */
export function omittedPatchLine(path: string, additions: number, deletions: number): string {
  return `${PREFIX}${JSON.stringify(path)} additions=${additions} deletions=${deletions}`;
}

/** 差分に含まれる、patch が省略されたファイルのパス */
export function omittedPatchPaths(raw: string): string[] {
  const out: string[] = [];
  for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
    if (!line.startsWith(PREFIX)) continue;
    const m = /^"(?:[^"\\]|\\.)*"/.exec(line.slice(PREFIX.length));
    if (m === null) continue;
    try {
      const p = JSON.parse(m[0]) as unknown;
      if (typeof p === "string" && p !== "") out.push(p);
    } catch {
      // 壊れた印は無視（印を作るのはこのコードだけ）
    }
  }
  return out;
}
