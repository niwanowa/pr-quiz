import { describe, expect, it } from "vitest";
import { runForkNoticeFlow, type ForkNoticeInput } from "../../src/flows/fork-notice.js";
import { leadMarker } from "../../src/github/markers.js";
import { ActionsLogger } from "../../src/log.js";
import { FakeGitHub, MemoryLogger } from "../fakes/fake-github.js";
import { eventFixture } from "../fixtures/index.js";

const FORK_SHA = "f".repeat(40);
const EVIL_BRANCH = "$(curl evil.example)\nmain";

function inputFromFixture(): ForkNoticeInput {
  const ev = eventFixture<{
    workflow_run: {
      event: string;
      head_sha: string;
      head_branch: string;
      head_repository: { full_name: string; owner: { login: string } };
    };
  }>("workflow_run-fork-completed");
  return {
    event: ev.workflow_run.event,
    headSha: ev.workflow_run.head_sha,
    headOwner: ev.workflow_run.head_repository.owner.login,
    headRepo: ev.workflow_run.head_repository.full_name,
    headBranch: ev.workflow_run.head_branch,
  };
}

function setup() {
  const gh = new FakeGitHub({ repo: "alice/sample" });
  const logger = new MemoryLogger();
  gh.addPull({
    number: 13,
    headSha: FORK_SHA,
    headRepo: "mallory/sample",
    headRef: EVIL_BRANCH,
    authorLogin: "mallory",
  });
  const ctx = { port: gh, logger, repo: "alice/sample", runUrl: "https://github.com/alice/sample/actions/runs/9002" };
  return { gh, logger, ctx };
}

describe("fork notice flow（workflow_run）", () => {
  it("ブランチ名と SHA でPRを特定、通知コメント1回、pending（fork_no_secrets）。success は呼ばれない", async () => {
    const { gh, ctx } = setup();
    const r = await runForkNoticeFlow(ctx, inputFromFixture());
    expect(r).toEqual({ exitCode: 0, outcome: "notified" });
    expect(gh.callsOf("listOpenPullsByHead")[0]?.args[0]).toEqual({ headOwner: "mallory", headBranch: EVIL_BRANCH });
    const notes = gh.botComments(13).filter((c) => leadMarker(c.body)?.kind === "fork");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.body).toContain(`<!-- pr-quiz:fork v=1 sha=${FORK_SHA} -->`);
    expect(notes[0]?.body).toContain("## pr-quiz を実行できません（フォークからのPR）");
    // 攻撃者が決められるブランチ名はコメントに出さない
    expect(notes[0]?.body).not.toContain("curl");
    expect(gh.latestStatus(FORK_SHA)?.update).toEqual({ state: "pending", reason: "fork_no_secrets" });
    expect(gh.statuses.some((s) => s.update.state === "success")).toBe(false);
  });

  it("同じ SHA で2回目は出さない（Status は pending を貼り直すだけ）", async () => {
    const { gh, ctx } = setup();
    await runForkNoticeFlow(ctx, inputFromFixture());
    await runForkNoticeFlow(ctx, inputFromFixture());
    expect(gh.botComments(13)).toHaveLength(1);
    expect(gh.statuses.every((s) => s.update.state === "pending")).toBe(true);
  });

  it("SHA が合わないPRには何もしない", async () => {
    const { gh, ctx } = setup();
    const r = await runForkNoticeFlow(ctx, { ...inputFromFixture(), headSha: "e".repeat(40) });
    expect(r.outcome).toBe("no_pull");
    expect(gh.writeCount).toBe(0);
  });

  it("フォークでない（同じリポジトリ）・pull_request 以外 → 何もしない", async () => {
    const { gh, ctx } = setup();
    expect((await runForkNoticeFlow(ctx, { ...inputFromFixture(), headRepo: "alice/sample" })).outcome).toBe("not_fork");
    expect((await runForkNoticeFlow(ctx, { ...inputFromFixture(), event: "push" })).outcome).toBe("not_pull_request");
    expect(gh.calls).toHaveLength(0);
  });

  it("ブランチ名に $(...) や改行が入っていても、ログ（ワークフローコマンド）に注入されない", async () => {
    const lines: string[] = [];
    const logger = new ActionsLogger({ write: (l) => lines.push(l) });
    const gh = new FakeGitHub({ repo: "alice/sample" });
    gh.addPull({ number: 13, headSha: FORK_SHA, headRepo: "mallory/sample", headRef: EVIL_BRANCH });
    const r = await runForkNoticeFlow({ port: gh, logger, repo: "alice/sample", runUrl: "u" }, inputFromFixture());
    expect(r.outcome).toBe("notified");
    for (const l of lines) {
      expect(l).not.toContain("\n");
      expect(l).not.toContain("curl");
    }
  });

  it("想定外の形の入力 → 何もしない", async () => {
    const { gh, ctx } = setup();
    expect((await runForkNoticeFlow(ctx, { ...inputFromFixture(), headSha: "not-a-sha" })).outcome).toBe("invalid_input");
    expect((await runForkNoticeFlow(ctx, { ...inputFromFixture(), headOwner: "bad owner" })).outcome).toBe("invalid_input");
    expect(gh.calls).toHaveLength(0);
  });

  it("API エラー → exit 1（success にしない）", async () => {
    const { gh, ctx } = setup();
    gh.failNext("listOpenPullsByHead");
    const r = await runForkNoticeFlow(ctx, inputFromFixture());
    expect(r.exitCode).toBe(1);
    expect(gh.statuses).toHaveLength(0);
  });
});
