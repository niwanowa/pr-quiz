// flows のテスト用の組み立て（FakeGitHub + FakeLlm + A/B の差し替え）。
import type { AbDeps } from "../../src/flows/ab-contract.js";
import { runCommentFlow, type IssueCommentEvent } from "../../src/flows/comment.js";
import type { FlowContext } from "../../src/flows/context.js";
import { runPullRequestFlow, type PullRequestEvent } from "../../src/flows/pull-request.js";
import { DEFAULT_CONFIG, type QuizConfig } from "../../src/shared/config.js";
import type { RepoOwner } from "../../src/shared/ports.js";
import { BOT_LOGIN, FakeClock, FakeGitHub, MemoryLogger, type StoredComment } from "../fakes/fake-github.js";
import { FakeLlmClient } from "../fakes/fake-llm.js";
import { diffFixture, modelOutputFixture, TEST_STORE_KEY_B64 } from "../fixtures/index.js";
import { stubAb } from "./ab-stubs.js";
import { leadMarker } from "../../src/github/markers.js";

export const PR = 12;
export const HEAD = "abc1234def5678abc1234def5678abc1234def56";
export const HEAD2 = "def5678abc1234def5678abc1234def5678abc12";

export interface Harness {
  gh: FakeGitHub;
  llm: FakeLlmClient;
  logger: MemoryLogger;
  clock: FakeClock;
  io: { errors: Array<{ title: string; message: string }>; summaries: string[] };
  ctx: FlowContext;
  ab: AbDeps;
}

export interface SetupOptions {
  repo?: string;
  owner?: RepoOwner;
  author?: string;
  noLlm?: boolean;
  storeKey?: string | undefined;
  ab?: Partial<AbDeps>;
  config?: Partial<QuizConfig>;
  diff?: Parameters<typeof diffFixture>[0];
}

export function setup(opts: SetupOptions = {}): Harness {
  const repo = opts.repo ?? "alice/sample";
  const clock = new FakeClock();
  const gh = new FakeGitHub({ repo, clock });
  const llm = new FakeLlmClient("gemini-4-hydrogen");
  const logger = new MemoryLogger();
  const io = { errors: [] as Array<{ title: string; message: string }>, summaries: [] as string[] };
  const ab: AbDeps = { ...stubAb(), ...(opts.ab ?? {}) };
  let seq = 0;
  const ctx: FlowContext = {
    port: gh,
    clock,
    logger,
    io: {
      errorAnnotation: (title, message) => io.errors.push({ title, message }),
      appendSummary: (md) => io.summaries.push(md),
    },
    config: { ...DEFAULT_CONFIG, skipPaths: [...DEFAULT_CONFIG.skipPaths], retry: { ...DEFAULT_CONFIG.retry }, ...(opts.config ?? {}) },
    repo,
    owner: opts.owner ?? { login: "alice", type: "User" },
    serverUrl: "https://github.com",
    runUrl: `https://github.com/${repo}/actions/runs/1`,
    ab,
    llm: opts.noLlm === true ? null : llm,
    storeKeyB64: "storeKey" in opts ? opts.storeKey : TEST_STORE_KEY_B64,
    randomId: () => `9f2c1a7e4b3d4e${(seq++).toString(16).padStart(2, "0")}`,
  };
  gh.addPull({ number: PR, headSha: HEAD, headRef: "feat/cache", authorLogin: opts.author ?? "alice" });
  gh.setDiff(PR, diffFixture(opts.diff ?? "small"));
  return { gh, llm, logger, clock, io, ctx, ab };
}

export function prEvent(action: string, sha = HEAD, extra: Partial<PullRequestEvent> = {}): PullRequestEvent {
  return {
    action,
    number: PR,
    pull_request: {
      number: PR,
      head: { sha, ref: "feat/cache", repo: { full_name: "alice/sample" } },
      base: { repo: { full_name: "alice/sample" } },
    },
    ...extra,
  };
}

/** 出題する（LLM に有効な出題を1回返させる） */
export async function openQuiz(h: Harness) {
  h.llm.replyJson(modelOutputFixture("valid"));
  return runPullRequestFlow(h.ctx, prEvent("opened"));
}

export function header(h: Harness, sha = HEAD): StoredComment {
  const c = h.gh.botComments(PR).find((x) => {
    const m = leadMarker(x.body);
    return m?.kind === "quiz" && m.fields.sha === sha;
  });
  if (c === undefined) throw new Error("header not found");
  return c;
}

export function card(h: Harness, n: number, quizSha = HEAD): StoredComment {
  const c = h.gh.botComments(PR).find((x) => {
    const m = leadMarker(x.body);
    return m?.kind === "card" && m.fields.n === String(n) && m.fields.sha === quizSha;
  });
  if (c === undefined) throw new Error(`card ${n} not found`);
  return c;
}

export function resultOf(body: string): string {
  const s = body.lastIndexOf("<!-- pr-quiz:result -->");
  const e = body.lastIndexOf("<!-- /pr-quiz:result -->");
  return body.slice(s + "<!-- pr-quiz:result -->".length, e).trim();
}

/** カードの選択肢 choices をチェックした本文（他のチェックは外さない） */
export function withChecks(body: string, choices: string[], uncheckOthers = true): string {
  return body.replace(/^- \[([ xX])\] ([A-D])\. /gm, (_m, cur: string, id: string) => {
    if (choices.includes(id)) return `- [x] ${id}. `;
    return uncheckOthers ? `- [ ] ${id}. ` : `- [${cur}] ${id}. `;
  });
}

export function cardEditEvent(c: StoredComment, from: string, sender = "alice", senderType = "User"): IssueCommentEvent {
  return {
    action: "edited",
    changes: { body: { from } },
    issue: { number: PR, pull_request: {} },
    comment: {
      id: c.id,
      body: c.body,
      user: { login: BOT_LOGIN, type: "Bot" },
      author_association: "NONE",
      created_at: c.createdAt,
    },
    sender: { login: sender, type: senderType },
  };
}

/** 人がカードにチェックを入れて、その edited イベントを処理する */
export async function check(h: Harness, n: number, choices: string[], editor = "alice") {
  const c = card(h, n);
  const from = h.gh.humanEdit(c.id, withChecks(c.body, choices), editor);
  return runCommentFlow(h.ctx, cardEditEvent(h.gh.findComment(c.id)!, from, editor));
}

export function commentEvent(c: StoredComment, action: "created" | "edited" = "created", sender?: string): IssueCommentEvent {
  return {
    action,
    ...(action === "edited" ? { changes: { body: { from: "" } } } : {}),
    issue: { number: PR, pull_request: {} },
    comment: {
      id: c.id,
      body: c.body,
      user: { login: c.userLogin, type: c.userType },
      author_association: c.authorAssociation,
      created_at: c.createdAt,
    },
    sender: { login: sender ?? c.userLogin, type: c.userType },
  };
}

/** 人が新しいコメントを書いて、その created イベントを処理する */
export async function say(h: Harness, body: string, user = "alice", association = "OWNER") {
  const c = h.gh.seedComment({ pr: PR, body, userLogin: user, authorAssociation: association });
  return { comment: c, result: await runCommentFlow(h.ctx, commentEvent(c)) };
}

export const GRADE_PASS = { points: [{ id: "p1", covered: true }, { id: "p2", covered: true }, { id: "p3", covered: false }], missingKinds: [] };
export const GRADE_FAIL = { points: [{ id: "p1", covered: true }, { id: "p2", covered: false }, { id: "p3", covered: false }], missingKinds: ["edge_case"] };
