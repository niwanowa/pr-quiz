// workflow YAML が SPEC 5.4 / 12章 の約束を満たすか（yaml で読んで検査する）
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FILES = [
  ".github/workflows/quiz.yml",
  ".github/workflows/fork-notice.yml",
  ".github/workflows/ci.yml",
  "examples/caller.yml",
  "examples/caller-fork-notice.yml",
];

type Y = Record<string, any>;
const text = (f: string) => readFileSync(join(root, f), "utf8");
const load = (f: string): Y => parse(text(f)) as Y;

const quiz = load(".github/workflows/quiz.yml");
const fork = load(".github/workflows/fork-notice.yml");
const ci = load(".github/workflows/ci.yml");
const caller = load("examples/caller.yml");
const callerFork = load("examples/caller-fork-notice.yml");

/** caller の uses（owner/repo/.github/workflows/quiz.yml@ref）から、pr-quiz のリポジトリ名を取る */
const PR_QUIZ_REPO = String(caller.jobs.quiz.uses).split("/.github/")[0]!;

function allSteps(doc: Y): Y[] {
  return Object.values(doc.jobs ?? {}).flatMap((j: any) => (j.steps ?? []) as Y[]);
}

describe("どのYAMLにも", () => {
  it("pull_request_target と secrets: inherit が無い", () => {
    for (const f of FILES) {
      const t = text(f);
      expect(t, f).not.toContain("pull_request_target");
      expect(t, f).not.toMatch(/secrets:\s*inherit/);
      expect(load(f).on?.pull_request_target, f).toBeUndefined();
    }
  });

  it("run: に ${{ secrets. や ${{ github.event.* }} を直接展開しない", () => {
    for (const f of FILES) {
      for (const s of allSteps(load(f))) {
        if (typeof s.run !== "string") continue;
        expect(s.run, f).not.toMatch(/\$\{\{\s*secrets\./);
        expect(s.run, f).not.toMatch(/\$\{\{\s*github\.event/);
        expect(s.run, f).not.toMatch(/\$\{\{\s*github\.head_ref/);
        expect(s.run, f).not.toMatch(/\$\{\{\s*inputs\./);
        expect(s.run, f).not.toMatch(/echo .*(GEMINI_API_KEY|QUIZ_STORE_KEY)/);
      }
    }
  });

  it("サードパーティのアクションは使わない（checkout / setup-node だけ）", () => {
    for (const f of FILES) {
      for (const s of allSteps(load(f))) {
        if (s.uses === undefined) continue;
        expect(String(s.uses), f).toMatch(/^actions\/(checkout|setup-node)@/);
      }
    }
  });

  it("ジョブ名・ジョブ ID に pr-quiz を使わない（必須チェックの status と紛れない）", () => {
    for (const f of FILES) {
      for (const [id, j] of Object.entries(load(f).jobs ?? {})) {
        expect(id, f).not.toContain("pr-quiz");
        expect(String((j as Y).name ?? ""), f).not.toContain("pr-quiz");
      }
    }
  });
});

describe("呼び出し側（examples/caller.yml）", () => {
  it("トリガーと permissions", () => {
    expect(caller.name).toBe("pr-quiz");
    expect(caller.on.pull_request.types).toEqual(["opened", "reopened", "synchronize", "ready_for_review", "labeled", "unlabeled"]);
    expect(caller.on.issue_comment.types).toEqual(["created", "edited"]);
    expect(caller.permissions).toEqual({ contents: "read", "pull-requests": "write", issues: "write", statuses: "write" });
  });

  it("再利用ワークフローを @v1 で呼び、シークレットは2つだけ明示的に渡す", () => {
    expect(caller.jobs.quiz.uses).toMatch(/\/\.github\/workflows\/quiz\.yml@v1$/);
    expect(caller.jobs.quiz.with.model).toBe("gemini-4-hydrogen");
    expect(caller.jobs.quiz.secrets).toEqual({
      GEMINI_API_KEY: "${{ secrets.GEMINI_API_KEY }}",
      QUIZ_STORE_KEY: "${{ secrets.QUIZ_STORE_KEY }}",
    });
  });
});

describe("再利用ワークフロー（quiz.yml）", () => {
  const inputs = quiz.on.workflow_call.inputs;
  const gen = quiz.jobs.generate;
  const ans = quiz.jobs.answer;

  it("workflow_call の inputs と既定値、secrets は required: false", () => {
    expect(Object.keys(quiz.on)).toEqual(["workflow_call"]);
    expect(inputs.model.default).toBe("gemini-4-hydrogen");
    expect(inputs.question_count.default).toBe(3);
    expect(inputs.free_text_questions.default).toBe(1);
    expect(inputs.pr_quiz_ref.default).toBe("v1");
    for (const k of ["max_diff_chars", "min_changed_lines", "skip_paths", "skip_label", "skip_drafts"]) {
      expect(inputs[k], k).toBeDefined();
    }
    expect(quiz.on.workflow_call.secrets).toEqual({
      GEMINI_API_KEY: expect.objectContaining({ required: false }),
      QUIZ_STORE_KEY: expect.objectContaining({ required: false }),
    });
  });

  it("ジョブの if と concurrency（2つは別 group）", () => {
    expect(gen.if).toMatch(/^github.event_name == 'pull_request' &&/);
    // quiz-skip 以外のラベル操作では起動しない（出題中の run を取り消さないため）
    expect(gen.if).toContain("github.event.label.name == inputs.skip_label");
    expect(gen.if).toContain("github.event.action != 'labeled'");
    expect(gen.concurrency).toEqual({ group: "pr-quiz-gen-${{ github.event.pull_request.number }}", "cancel-in-progress": true });
    expect(ans.concurrency).toEqual({ group: "pr-quiz-ans-${{ github.event.issue.number }}", "cancel-in-progress": false });
    expect(gen.concurrency.group).not.toBe(ans.concurrency.group);
  });

  it("answer の if: に issue_comment・pr-quiz:card・sender.type != 'Bot' がある", () => {
    const cond = String(ans.if);
    expect(cond).toContain("github.event_name == 'issue_comment'");
    expect(cond).toContain("github.event.issue.pull_request");
    expect(cond).toContain("github.event.sender.type != 'Bot'");
    expect(cond).toContain("contains(github.event.comment.body, '<!-- pr-quiz:card ')");
    expect(cond).toContain("github.event.comment.user.login == 'github-actions[bot]'");
    // `##回答` や全角の `＃＃ 回答`、フェンスごと貼ったテンプレートも通す（細かい判定は B の isFallbackAnswer）
    expect(cond).toContain("contains(github.event.comment.body, '回答')");
    // 編集でカードのマーカーが消された場合も、編集前の本文で拾って正規の本文に戻す
    expect(cond).toContain("contains(github.event.changes.body.from, '<!-- pr-quiz:card ')");
    expect(cond).toContain("contains(github.event.comment.body, '問')");
  });

  it("timeout-minutes、ubuntu-latest、最小の permissions", () => {
    for (const j of [gen, ans]) {
      expect(j["timeout-minutes"]).toBe(10);
      expect(j["runs-on"]).toBe("ubuntu-latest");
      expect(j.permissions).toEqual({ contents: "read", "pull-requests": "write", issues: "write", statuses: "write" });
    }
    expect(quiz.permissions).toEqual({});
  });

  it("checkout は pr-quiz 自身（inputs.pr_quiz_ref）だけ。Node 24。dist を node で動かす", () => {
    for (const [j, entry] of [[gen, "node dist/pull-request.mjs"], [ans, "node dist/comment.mjs"]] as const) {
      const steps = j.steps as Y[];
      const co = steps.filter((s) => String(s.uses ?? "").startsWith("actions/checkout@"));
      expect(co).toHaveLength(1);
      expect(co[0]!.with.repository).toBe(PR_QUIZ_REPO);
      expect(co[0]!.with.ref).toBe("${{ inputs.pr_quiz_ref }}");
      expect(co[0]!.with["persist-credentials"]).toBe(false);
      const node = steps.find((s) => String(s.uses ?? "").startsWith("actions/setup-node@"));
      expect(String(node?.with["node-version"])).toBe("24");
      const run = steps.find((s) => typeof s.run === "string");
      expect(run?.run).toBe(entry);
      expect(run?.env.GEMINI_API_KEY).toBe("${{ secrets.GEMINI_API_KEY }}");
      expect(run?.env.QUIZ_STORE_KEY).toBe("${{ secrets.QUIZ_STORE_KEY }}");
      expect(run?.env.PR_QUIZ_MODEL).toBe("${{ inputs.model }}");
      expect(run?.env.GITHUB_TOKEN).toBe("${{ github.token }}");
    }
  });
});

describe("フォーク通知（fork-notice.yml と呼び出し側）", () => {
  const job = fork.jobs.notice;

  it("workflow_call、secrets 無し、if 条件、timeout 5分", () => {
    expect(Object.keys(fork.on)).toEqual(["workflow_call"]);
    expect(fork.on.workflow_call.secrets).toBeUndefined();
    expect(text(".github/workflows/fork-notice.yml")).not.toMatch(/\$\{\{\s*secrets\./);
    expect(String(job.if)).toContain("github.event.workflow_run.event == 'pull_request'");
    expect(String(job.if)).toContain("github.event.workflow_run.head_repository.full_name != github.repository");
    expect(job["timeout-minutes"]).toBe(5);
    expect(job.permissions).toEqual({ "pull-requests": "write", issues: "write", statuses: "write" });
  });

  it("checkout は pr-quiz だけ。ブランチ名・SHA・owner は env で渡す", () => {
    const steps = job.steps as Y[];
    const co = steps.find((s) => String(s.uses ?? "").startsWith("actions/checkout@"));
    expect(co?.with.repository).toBe(PR_QUIZ_REPO);
    expect(co?.with.ref).toBe("${{ inputs.pr_quiz_ref }}");
    const run = steps.find((s) => typeof s.run === "string");
    expect(run?.run).toBe("node dist/fork-notice.mjs");
    expect(run?.env.PR_QUIZ_FORK_HEAD_BRANCH).toBe("${{ github.event.workflow_run.head_branch }}");
    expect(run?.env.PR_QUIZ_FORK_HEAD_SHA).toBe("${{ github.event.workflow_run.head_sha }}");
    expect(run?.env.PR_QUIZ_FORK_HEAD_OWNER).toBe("${{ github.event.workflow_run.head_repository.owner.login }}");
    expect(Object.keys(run?.env ?? {})).not.toContain("GEMINI_API_KEY");
  });

  it("呼び出し側: workflow_run（pr-quiz の completed）、if 条件、secrets を渡さない", () => {
    expect(callerFork.on).toEqual({ workflow_run: { workflows: ["pr-quiz"], types: ["completed"] } });
    expect(callerFork.permissions).toEqual({ "pull-requests": "write", issues: "write", statuses: "write" });
    const n = callerFork.jobs.notice;
    expect(n.uses).toBe(`${PR_QUIZ_REPO}/.github/workflows/fork-notice.yml@v1`);
    expect(n.secrets).toBeUndefined();
    expect(String(n.if)).toContain("github.event.workflow_run.event == 'pull_request'");
    expect(String(n.if)).toContain("github.event.workflow_run.head_repository.full_name != github.repository");
  });
});

describe("このリポジトリの CI（ci.yml）", () => {
  it("push / pull_request、シークレット無し、typecheck・test・build・dist 差分・actionlint", () => {
    expect(Object.keys(ci.on).sort()).toEqual(["pull_request", "push"]);
    expect(text(".github/workflows/ci.yml")).not.toMatch(/secrets\./);
    expect(ci.permissions).toEqual({ contents: "read" });
    const runs = allSteps(ci).map((s) => String(s.run ?? "")).join("\n");
    expect(runs).toContain("npm run typecheck");
    expect(runs).toContain("npm test");
    expect(runs).toContain("npm run build");
    expect(runs).toContain("git diff --exit-code -- dist");
    expect(runs).toContain("sha256sum -c");
    expect(runs).toContain("actionlint");
    for (const j of Object.values(ci.jobs) as Y[]) expect(j["timeout-minutes"]).toBeGreaterThan(0);
  });

  it("actionlint はバージョンとチェックサムを固定してダウンロードする", () => {
    const step = (ci.jobs.actionlint.steps as Y[]).find((s) => s.env?.ACTIONLINT_SHA256 !== undefined);
    expect(step?.env.ACTIONLINT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(step?.env.ACTIONLINT_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("オーナーのユーザー名を決め打ちしない", () => {
  it("src/ のどこにも、pr-quiz のリポジトリ owner の名前が無い", () => {
    const owner = PR_QUIZ_REPO.split("/")[0]!;
    expect(owner.length).toBeGreaterThan(0);
    const walk = (dir: string): string[] =>
      readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
      );
    for (const f of walk("src")) {
      expect(readFileSync(join(root, f), "utf8").toLowerCase(), f).not.toContain(owner.toLowerCase());
    }
  });
});
