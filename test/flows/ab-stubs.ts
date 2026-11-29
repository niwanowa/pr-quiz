// A（出題）と B（採点）の差し替え（並行実装中のため）。flows のテストはここだけを使う。
// 確定シグネチャ（src/flows/ab-contract.ts）どおりに、SPEC の書式に沿った最小の実装を置く。
// 統合時にリーダーが本物（src/questions/*, src/grade/*）で end-to-end テストを足す。
import { createHash } from "node:crypto";
import picomatch from "picomatch";
import type { AbDeps, FreeAnswerPicks } from "../../src/flows/ab-contract.js";
import { QuizValidationError } from "../../src/shared/errors.js";
import { renderAnswerTemplate } from "../../src/shared/template.js";
import type {
  AnswerSheet,
  AnswerValue,
  CardProblemCode,
  CardResultView,
  ChoiceCardState,
  ChoiceId,
  GradeResult,
  HintLevel,
  MissingKind,
  ParseProblem,
  ProgressValue,
  PublicQuestion,
  PublicQuiz,
  QuestionGrade,
  QuizState,
} from "../../src/shared/types.js";
import { secretQuizFixture } from "../fixtures/index.js";

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const nfkc = (s: string): string => s.normalize("NFKC");
const RESULT_START = "<!-- pr-quiz:result -->";

const MISSING_TEXT: Record<MissingKind, string> = {
  purpose: "変更の目的・理由",
  behavior: "変更後の動き（何がどう変わるか）",
  edge_case: "境界の場合（空・ゼロ・未設定など）",
  error_handling: "失敗したときの扱い",
  data_flow: "データの流れ（どこから来てどこへ行くか）",
  side_effect: "副作用・ほかの箇所への影響",
  alternative: "ほかのやり方との違い",
  concurrency: "同時実行・順序",
  security: "安全性・権限",
  other: "そのほかの要点",
};

const PROGRESS_TEXT: Record<ProgressValue, string> = {
  unanswered: "未回答",
  answered: "回答済み",
  problem: "形式エラー（カードを見てください）",
  grading: "採点中",
  grading_rate_limited: "採点待ち（レート制限）",
  pass: "正解",
  fail: "要見直し（ヒントあり）",
  locked: "合格済み",
};

function viaText(id: number | undefined): string {
  return id === undefined ? "" : `（\`## 回答\` コメント（#issuecomment-${id}）の答えで採点しました）`;
}

function problemText(code: CardProblemCode, sender?: string): string {
  switch (code) {
    case "multiple_checked": return "**状態**: チェックは1つだけにしてください（いまは未回答として扱っています）";
    case "empty_free": return "**状態**: 答えが空です（いまは未回答として扱っています）";
    case "tampered": return "**状態**: カードの本文が変更されたため、この問の回答をリセットしました";
    case "unauthorized": return `**状態**: 回答できるのはPR作者かリポジトリのオーナーだけです（編集した人: ${sender ?? "不明"}）`;
    case "choice_answered_by_comment": return "**状態**: この問は選択肢です。カードのチェックで答えてください";
    case "unknown_question": return "**状態**: その問はありません";
  }
}

export function answerDigest(quizId: string, answers: Map<number, AnswerValue>): string {
  const parts = [...answers.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([n, a]) => (a.kind === "choice" ? `${n}=c:${a.choice}` : `${n}=f:${nfkc(a.text).trim()}`));
  return `sha256:${sha256(`${quizId}|${parts.join("|")}`)}`;
}

export function freeAnswerHash(text: string): string {
  return sha256(nfkc(text).trim()).slice(0, 16);
}

function hintLevelFor(n: number, state: QuizState): HintLevel {
  return (state.fails[n] ?? 0) >= 1 ? 2 : 1;
}

export function stubAb(): AbDeps {
  const ab: AbDeps = {
    // ---- A ----
    prepareDiff(raw, config) {
      const isSkip = picomatch(config.skipPaths, { dot: true });
      const files: string[] = [];
      let changed = 0;
      let skip = false;
      for (const line of raw.split("\n")) {
        const m = /^diff --git a\/(\S+) b\/(\S+)/.exec(line);
        if (m !== null) {
          const f = m[2] ?? "";
          skip = isSkip(f);
          if (!skip) files.push(f);
          continue;
        }
        if (line.startsWith("+++") || line.startsWith("---")) continue;
        if (!skip && (line.startsWith("+") || line.startsWith("-"))) changed++;
      }
      return {
        text: raw,
        files,
        changedLines: changed,
        meaningful: files.length > 0 && changed >= config.minChangedLines,
        truncated: false,
        touchesWorkflows: /^diff --git a\/\.github\/workflows\//m.test(raw),
        digest: `sha256:${sha256(raw)}`,
      };
    },
    async generateQuiz(input, llm, config, deps) {
      const out = await llm.generateJson({
        system: "stub",
        user: "stub",
        jsonSchema: {},
        temperature: 0.4,
        maxOutputTokens: 1000,
      });
      if (typeof out === "object" && out !== null && (out as { invalid?: unknown }).invalid === true) {
        throw new QuizValidationError("stub invalid", ["stub"]);
      }
      const q = secretQuizFixture();
      return {
        ...q,
        quizId: deps.randomId(),
        repo: input.repo,
        pr: input.pr,
        headSha: input.headSha,
        diffDigest: input.diff.digest,
        model: config.model,
        createdAt: deps.now().toISOString(),
        truncated: input.diff.truncated,
      };
    },
    renderHeaderIntro(pub) {
      const free = pub.questions.find((q) => q.kind === "free");
      const lines = [
        `## PR理解度クイズ（${pub.questions.length}問）`,
        "",
        `このPRの変更について、下の問1〜問${pub.questions.length}のカードで答えてください。**全問正解**で \`pr-quiz\` が通ります。`,
        "",
        "**答え方**",
        "- 選択肢の問: カードのチェックボックスに**1つだけ**チェックを入れてください",
        `- 記述の問: カードを引用して答えるか、\`問${free?.n ?? 3}:\` で始まるコメントを新しく書いてください`,
        "- 全問に答えがそろったところで、1回だけ採点します。答え直すと、またそろったところで採点し直します",
        "- 答えの意味が合っていれば、短くても誤字脱字があっても大丈夫です",
        "- 間違えた問のカードにだけヒントが出ます。正解は表示しません。やり直しは同じ問題です",
        "- 新しいpushがあると、問題は作り直しになります",
      ];
      if (pub.truncated) lines.push("", "差分が大きいため、一部のファイルだけから出題しています");
      if (pub.touchesWorkflows) {
        lines.push("", "注意: このPRはワークフローを変更しています。`pr-quiz` の結果はワークフロー自体の変更に影響される可能性があります");
      }
      return lines.join("\n");
    },
    renderFallbackDetails(pub) {
      return [
        "<details><summary>チェックを入れられないとき（1つのコメントで答える）</summary>",
        "",
        "新しいコメントで、次の形で全問を書いてください。",
        "",
        renderAnswerTemplate(pub.questions.map((q) => q.n)),
        "",
        "</details>",
      ].join("\n");
    },
    renderCardQuestion(q: PublicQuestion, total: number, checked?: ChoiceId[]) {
      if (q.kind === "choice") {
        const set = new Set(checked ?? []);
        return [
          `### 問${q.n} / ${total}（選択肢）`,
          "",
          q.prompt,
          "",
          ...q.choices.map((c) => `- [${set.has(c.id) ? "x" : " "}] ${c.id}. ${c.text}`),
          "",
          "1つだけチェックを入れてください。",
        ].join("\n");
      }
      return [
        `### 問${q.n} / ${total}（記述）`,
        "",
        q.prompt,
        "",
        `このカードを引用して答えるか、\`問${q.n}:\` で始まるコメントを新しく書いてください。答えの意味が合っていれば、短くても誤字脱字があっても大丈夫です。`,
      ].join("\n");
    },

    // ---- B ----
    isFallbackAnswer(body) {
      return /^\s*##\s*回答\s*$/m.test(body.replace(/\r\n/g, "\n").split("\n").find((l) => l.trim() !== "") ?? "");
    },
    parseAnswerComment(body, pub) {
      const lines = body.replace(/\r\n/g, "\n").split("\n");
      const head = lines.findIndex((l) => l.trim() !== "");
      if (head < 0 || !/^##\s*回答\s*$/.test(lines[head]?.trim() ?? "")) return null;
      const raw = new Map<number, string[]>();
      const problems: ParseProblem[] = [];
      let cur: number | null = null;
      for (const line of lines.slice(head + 1)) {
        const m = /^\s*(\d+)\s*[.)):：．]\s*(.*)$/.exec(nfkc(line));
        if (m !== null) {
          const n = Number(m[1]);
          if (raw.has(n)) problems.push({ n, code: "duplicate" });
          raw.set(n, [m[2] ?? ""]);
          cur = n;
        } else if (cur !== null) {
          raw.get(cur)?.push(line.trim());
        }
      }
      const answers = new Map<number, AnswerValue>();
      for (const n of raw.keys()) {
        if (!pub.questions.some((q) => q.n === n)) problems.push({ n, code: "unknown_question" });
      }
      for (const q of pub.questions) {
        const r = raw.get(q.n);
        if (r === undefined) {
          problems.push({ n: q.n, code: "missing" });
          continue;
        }
        const text = r.join("\n").trim();
        if (q.kind === "choice") {
          const c = nfkc(text).trim().toUpperCase().charAt(0);
          if (c === "A" || c === "B" || c === "C" || c === "D") answers.set(q.n, { kind: "choice", choice: c });
          else problems.push({ n: q.n, code: "invalid_choice", raw: text.slice(0, 10) });
        } else if (text === "") {
          problems.push({ n: q.n, code: "empty_free" });
        } else {
          answers.set(q.n, { kind: "free", text });
        }
      }
      return problems.length > 0 ? { ok: false, problems } : { ok: true, answers };
    },
    parseChoiceCard(body, q) {
      const cut = body.lastIndexOf(RESULT_START);
      const part = cut >= 0 ? body.slice(0, cut) : body;
      const checked: ChoiceId[] = [];
      for (const line of part.replace(/\r\n/g, "\n").split("\n")) {
        const m = /^- \[([ xX])\] ([A-D])\. /.exec(line);
        if (m !== null && m[1] !== " " && q.choices.some((c) => c.id === m[2])) checked.push(m[2] as ChoiceId);
      }
      if (checked.length === 0) return { status: "unanswered" };
      if (checked.length > 1) return { status: "multiple_checked" };
      return { status: "answered", choice: checked[0] as ChoiceId };
    },
    classifyCardEdit(from, to) {
      if (from === to) return "no_change";
      const norm = (s: string) => s.replace(/^- \[[ xX]\] /gm, "- [ ] ");
      return norm(from) === norm(to) ? "checkbox_only" : "tampered";
    },
    matchFreeAnswer(body, pub) {
      const lines = body.replace(/\r\n/g, "\n").split("\n");
      const first = lines.findIndex((l) => l.trim() !== "");
      if (first < 0) return { kind: "not_answer" };
      const firstLine = nfkc(lines[first] ?? "").trimStart();
      const pm = /^問\s*(\d+)\s*[:：]/.exec(firstLine);
      if (pm !== null) {
        const text = [firstLine.slice(pm[0].length), ...lines.slice(first + 1)].join("\n").trim();
        return { kind: "answer", n: Number(pm[1]), text, via: "prefix" };
      }
      if (firstLine.startsWith(">")) {
        let i = first;
        const quoted: string[] = [];
        while (i < lines.length && (lines[i] ?? "").trimStart().startsWith(">")) quoted.push(lines[i++] ?? "");
        // NFKC で全角の（）は半角の () になる
        const qm = /問\s*(\d+)\s*\/\s*\d+\s*[（(]記述[）)]/.exec(nfkc(quoted.join("\n")));
        if (qm !== null) {
          return { kind: "answer", n: Number(qm[1]), text: lines.slice(i).join("\n").trim(), via: "quote" };
        }
      }
      void pub;
      return { kind: "not_answer" };
    },
    pickFreeAnswer(candidates, pub, headerCreatedAt) {
      const picks: FreeAnswerPicks["picks"] = new Map();
      const notices: FreeAnswerPicks["notices"] = [];
      const best = new Map<number, { createdAt: string; commentId: number; text: string }>();
      const headerAt = Date.parse(headerCreatedAt);
      for (const c of candidates) {
        if (Date.parse(c.createdAt) < headerAt) continue;
        if (/^\s*##\s*回答/.test(c.body)) continue;
        const m = ab.matchFreeAnswer(c.body, pub);
        if (m.kind !== "answer") continue;
        const q = pub.questions.find((x) => x.n === m.n);
        if (q === undefined) {
          notices.push({ n: m.n, code: "unknown_question", commentId: c.commentId });
          continue;
        }
        if (q.kind === "choice") {
          notices.push({ n: m.n, code: "choice_answered_by_comment", commentId: c.commentId });
          continue;
        }
        const prev = best.get(m.n);
        const newer =
          prev === undefined ||
          Date.parse(c.createdAt) > Date.parse(prev.createdAt) ||
          (Date.parse(c.createdAt) === Date.parse(prev.createdAt) && c.commentId > prev.commentId);
        if (newer) best.set(m.n, { createdAt: c.createdAt, commentId: c.commentId, text: m.text });
      }
      for (const [n, b] of best) {
        picks.set(n, b.text.trim() === "" ? { empty: true, commentId: b.commentId } : { text: b.text, commentId: b.commentId });
      }
      return { picks, notices };
    },
    buildAnswerSheet(pub, cardStates: Map<number, ChoiceCardState>, freePicks, extraProblems = []) {
      const answers = new Map<number, AnswerValue>();
      const missing: number[] = [];
      const problems = [...extraProblems];
      const extra = new Set(extraProblems.map((p) => p.n));
      for (const q of pub.questions) {
        if (extra.has(q.n)) {
          missing.push(q.n);
          continue;
        }
        if (q.kind === "choice") {
          const st = cardStates.get(q.n);
          if (st?.status === "answered") answers.set(q.n, { kind: "choice", choice: st.choice });
          else {
            if (st?.status === "multiple_checked") problems.push({ n: q.n, code: "multiple_checked" });
            missing.push(q.n);
          }
        } else {
          const p = freePicks.get(q.n);
          if (p === undefined) missing.push(q.n);
          else if ("empty" in p) {
            problems.push({ n: q.n, code: "empty_free" });
            missing.push(q.n);
          } else answers.set(q.n, { kind: "free", text: p.text });
        }
      }
      const sheet: AnswerSheet = {
        source: "cards",
        answers,
        missing,
        problems,
        complete: missing.length === 0 && problems.length === 0,
        digest: answerDigest(pub.quizId, answers),
      };
      return sheet;
    },
    sheetFromFallback(pub: PublicQuiz, parsed, commentId) {
      return {
        source: "fallback",
        answers: parsed.answers,
        missing: [],
        problems: [],
        complete: true,
        digest: answerDigest(pub.quizId, parsed.answers),
        fallbackCommentId: commentId,
      };
    },
    answerDigest,
    digestKey: (d) => d.replace(/^sha256:/, "").slice(0, 16),
    freeAnswerHash,
    async gradeAnswers(quiz, sheet, state, llm): Promise<GradeResult> {
      const perQuestion: QuestionGrade[] = [];
      for (const q of quiz.questions) {
        const a = sheet.answers.get(q.n);
        if (q.kind === "choice") {
          perQuestion.push({ n: q.n, passed: a?.kind === "choice" && a.choice === q.correct, missingKinds: [] });
          continue;
        }
        const text = a?.kind === "free" ? a.text : "";
        const cached = state.freeCache.find((f) => f.n === q.n && f.answerHash === freeAnswerHash(text));
        if (cached !== undefined) {
          perQuestion.push({ n: q.n, passed: cached.passed, missingKinds: cached.passed ? [] : ["other"] });
          continue;
        }
        const out = (await llm.generateJson({
          system: "stub grade",
          user: "stub",
          jsonSchema: {},
          temperature: 0,
          maxOutputTokens: 500,
        })) as { points: Array<{ id: string; covered: boolean }>; missingKinds: MissingKind[] };
        const covered = new Set(out.points.filter((p) => p.covered).map((p) => p.id));
        const passed = q.rubric.filter((r) => r.required).every((r) => covered.has(r.id));
        perQuestion.push({ n: q.n, passed, missingKinds: passed ? [] : out.missingKinds });
      }
      return { quizId: quiz.quizId, passed: perQuestion.every((g) => g.passed), perQuestion };
    },
    applyGrade(quiz, sheet, state, grade) {
      const attempt = state.attempt + 1;
      const fails = { ...state.fails };
      const cards = new Map<number, CardResultView>();
      let freeCache = [...state.freeCache];
      const via = sheet.fallbackCommentId;
      for (const g of grade.perQuestion) {
        const q = quiz.questions.find((x) => x.n === g.n);
        if (q === undefined) continue;
        if (q.kind === "free") {
          const a = sheet.answers.get(q.n);
          if (a?.kind === "free") {
            freeCache = freeCache.filter((f) => f.n !== q.n);
            freeCache.push({ n: q.n, answerHash: freeAnswerHash(a.text), passed: g.passed });
          }
        }
        if (g.passed) {
          cards.set(g.n, via === undefined ? { kind: "pass", attempt } : { kind: "pass", attempt, viaFallbackCommentId: via });
        } else {
          const level = hintLevelFor(g.n, state);
          fails[g.n] = (fails[g.n] ?? 0) + 1;
          const view: CardResultView = {
            kind: "fail",
            attempt,
            questionKind: q.kind,
            lookAt: q.lookAt,
            hint: level === 1 ? q.hints.weak : q.hints.stronger,
            hintLevel: level,
            missingKinds: g.missingKinds,
            ...(via !== undefined ? { viaFallbackCommentId: via } : {}),
          };
          cards.set(g.n, view);
        }
      }
      return {
        state: {
          attempt,
          lastDigest: ab.digestKey(sheet.digest),
          fails,
          freeCache,
          passed: grade.passed,
        },
        cards,
      };
    },
    hintLevelFor,
    renderCardResult(view) {
      switch (view.kind) {
        case "unanswered": return "**状態**: 未回答";
        case "answered": return "**状態**: 回答済み（全問そろうと採点します）";
        case "problem": return problemText(view.code, view.sender);
        case "pass": return `**結果**: 正解です（${view.attempt}回目の採点）${viaText(view.viaFallbackCommentId)}`;
        case "locked": return "**結果**: 合格済みです。この commit では、答えを変えても採点し直しません";
        case "fail": {
          const lines = [
            `**結果**: まだ正解ではありません（${view.attempt}回目の採点）${viaText(view.viaFallbackCommentId)}`,
            "",
            `- 見る場所: ${view.lookAt.map((p) => `\`${p}\``).join("、")}`,
          ];
          if (view.questionKind === "free" && view.missingKinds.length > 0) {
            lines.push(`- 足りない観点: ${view.missingKinds.map((k) => MISSING_TEXT[k]).join("、")}`);
          }
          lines.push(`- ヒント（${view.hintLevel === 1 ? "弱" : "やや強い"}）: ${view.hint}`);
          lines.push("");
          lines.push(
            view.questionKind === "choice"
              ? "チェックを付け直してください。全問そろったところで、もう一度採点します。"
              : "新しいコメントで答え直してください（自分の回答コメントを編集してもかまいません）。",
          );
          return lines.join("\n");
        }
      }
    },
    renderProgress(pub, progress, notices, links) {
      const lines = ["**進み具合**"];
      for (const q of pub.questions) {
        const v = PROGRESS_TEXT[progress.get(q.n) ?? "unanswered"];
        const link = links?.get(q.n);
        lines.push(link === undefined ? `- 問${q.n}: ${v}` : `- [問${q.n}](${link}): ${v}`);
      }
      if (notices.length > 0) lines.push("", ...notices.map((n) => `> ${n}`));
      return lines.join("\n");
    },
    renderNotice(code, n) {
      return code === "choice_answered_by_comment"
        ? `問${n} は選択肢です。カードのチェックで答えてください`
        : `問${n} はありません`;
    },
    renderPassBody(pub) {
      return [
        "## 合格",
        "",
        `全問正解です。commit \`${pub.headSha.slice(0, 7)}\` の \`pr-quiz\` を success にしました。`,
        "新しいpushがあると、もう一度出題されます。",
      ].join("\n");
    },
    renderParseErrorBody(problems, pub) {
      return [
        "## 回答を読み取れませんでした（回数には数えていません）",
        "",
        ...problems.map((p) => `- 問${p.n ?? "?"}: ${p.code}`),
        "",
        "次の形で、全問をもう一度書いてください（カードのチェックと記述のコメントで答えてもかまいません）。",
        renderAnswerTemplate(pub.questions.map((q) => q.n)),
      ].join("\n");
    },
  };
  return ab;
}
