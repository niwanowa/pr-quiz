// 出題コメントの本文（SPEC 3.6.1）。PublicQuiz / PublicQuestion しか受け取らない（型で秘密を渡せないようにする）。
// マーカー・進み具合・お知らせ・<sub> 行・state・暗号ブロック・結果欄は C が付ける。
// C の組み立て順: マーカー + renderHeaderIntro + 進み具合 + renderFallbackDetails + <sub> 行 + state + store
import { renderAnswerTemplate } from "../shared/template.js";
import type { ChoiceId, PublicQuestion, PublicQuiz } from "../shared/types.js";

/** 記述カードとヘッダーの両方に出す、答え方の案内（BRIEF の完了条件） */
export const LENIENT_NOTE = "答えの意味が合っていれば、短くても誤字脱字があっても大丈夫です";
export const TRUNCATED_NOTE = "差分が大きいため、一部のファイルだけから出題しています";
export const WORKFLOWS_NOTE =
  "注意: このPRはワークフローを変更しています。`pr-quiz` の結果はワークフロー自体の変更に影響される可能性があります";
export const CHOICE_CARD_INSTRUCTION = "1つだけチェックを入れてください。";

/** カードの見出し（固定の書式。2.3.1 の引用の判定に使う） */
export function cardHeading(n: number, total: number, kind: PublicQuestion["kind"]): string {
  return `### 問${n} / ${total}（${kind === "choice" ? "選択肢" : "記述"}）`;
}

function freeCardInstruction(n: number): string {
  return `このカードを引用して答えるか、\`問${n}:\` で始まるコメントを新しく書いてください。${LENIENT_NOTE}。`;
}

// ---- 無害化（モデルの出力はデータ。カードの書式やマーカーを壊させない） ----

/** HTML コメントの開始・終了を無効にする（マーカーや結果欄の印を偽造させない） */
function neutralizeComments(s: string): string {
  return s.replace(/<!--/g, "&lt;!--").replace(/--!?>/g, "--&gt;");
}

/** タスクリストの `[ ]` / `[x]` を `\[ ]` にして、チェックボックスにならないようにする */
function neutralizeCheckboxes(s: string): string {
  return s.replace(/\[([ xX])\]/g, "\\[$1]");
}

/** 問題文: 行頭の見出し・チェックボックスを無効にする。複数行はそのまま */
export function sanitizePrompt(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      let l = neutralizeComments(line);
      l = neutralizeCheckboxes(l);
      // 見出し（`### 問1 / 3（記述）` の偽物など）にさせない
      l = l.replace(/^(\s{0,3})(#+)/, (_m, sp: string, hashes: string) => `${sp}\\${hashes}`);
      return l;
    })
    .join("\n")
    .trim();
}

/** 選択肢の文: 1行にならし、チェックボックスとマーカーを無効にする */
export function sanitizeChoiceText(text: string): string {
  return neutralizeCheckboxes(neutralizeComments(text.replace(/\s+/g, " ").trim()));
}

// ---- ヘッダー ----

function questionRange(pub: PublicQuiz): string {
  const ns = pub.questions.map((q) => q.n);
  const first = ns[0];
  const last = ns[ns.length - 1];
  if (first === undefined || last === undefined) return "問";
  if (ns.length === 1) return `問${first}`;
  return `問${first}〜問${last}`;
}

/**
 * ヘッダーの見出し・導入文・答え方・注意書き。
 * マーカー・進み具合・state・暗号ブロック・<sub> 行・<details> は含めない。
 */
export function renderHeaderIntro(pub: PublicQuiz): string {
  const total = pub.questions.length;
  const hasChoice = pub.questions.some((q) => q.kind === "choice");
  const freeNs = pub.questions.filter((q) => q.kind === "free").map((q) => q.n);

  const lines: string[] = [];
  lines.push(`## PR理解度クイズ（${total}問）`);
  lines.push("");
  lines.push(
    `このPRの変更について、下の${questionRange(pub)}のカードで答えてください。**全問正解**で \`pr-quiz\` が通ります。`,
  );
  lines.push("");
  lines.push("**答え方**");
  if (hasChoice) {
    lines.push("- 選択肢の問: カードのチェックボックスに**1つだけ**チェックを入れてください");
  }
  if (freeNs.length > 0) {
    const prefixes = freeNs.map((n) => `\`問${n}:\``).join(" / ");
    lines.push(`- 記述の問: カードを引用して答えるか、${prefixes} で始まるコメントを新しく書いてください`);
  }
  lines.push("- 全問に答えがそろったところで、1回だけ採点します。答え直すと、またそろったところで採点し直します");
  lines.push(`- ${LENIENT_NOTE}`);
  lines.push("- 間違えた問のカードにだけヒントが出ます。正解は表示しません。やり直しは同じ問題です");
  lines.push("- 新しいpushがあると、問題は作り直しになります");

  const notes: string[] = [];
  if (pub.truncated) notes.push(TRUNCATED_NOTE);
  if (pub.touchesWorkflows) notes.push(WORKFLOWS_NOTE);
  if (notes.length > 0) {
    lines.push("");
    lines.push(notes.join("\n"));
  }
  return lines.join("\n");
}

/** チェックを入れられないとき用の、フォールバック `## 回答` の折りたたみ */
export function renderFallbackDetails(pub: PublicQuiz): string {
  return [
    "<details><summary>チェックを入れられないとき（1つのコメントで答える）</summary>",
    "",
    "新しいコメントで、次の形で全問を書いてください。",
    "",
    renderAnswerTemplate(pub.questions.map((q) => q.n)),
    "",
    "</details>",
  ].join("\n");
}

// ---- カード ----

/**
 * カードの見出し・問題文・チェック欄（選択肢）または記述の答え方。マーカーと結果欄は含めない。
 * checked に入っている記号の行だけ `- [x] ` にする（C がチェック欄を組み立て直すとき用）。
 */
export function renderCardQuestion(q: PublicQuestion, total: number, checked?: readonly ChoiceId[]): string {
  const lines: string[] = [];
  lines.push(cardHeading(q.n, total, q.kind));
  lines.push("");
  lines.push(sanitizePrompt(q.prompt));
  lines.push("");
  if (q.kind === "choice") {
    const on = new Set<ChoiceId>(checked ?? []);
    for (const c of q.choices) {
      lines.push(`- [${on.has(c.id) ? "x" : " "}] ${c.id}. ${sanitizeChoiceText(c.text)}`);
    }
    lines.push("");
    lines.push(CHOICE_CARD_INSTRUCTION);
  } else {
    lines.push(freeCardInstruction(q.n));
  }
  return lines.join("\n");
}
