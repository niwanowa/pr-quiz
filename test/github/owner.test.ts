// isRepoOwner（SPEC 2.9）。テストのオーナー名は fixture の任意の名前（個人 alice、org acme）
import { describe, expect, it } from "vitest";
import { checkRepoOwner, isAuthorizedResponder, isRepoOwner } from "../../src/github/owner.js";
import { isOwnerSkip } from "../../src/github/skip.js";
import type { LabelEvent, RepoOwner } from "../../src/shared/ports.js";
import { FakeGitHub, httpError } from "../fakes/fake-github.js";

const USER_OWNER: RepoOwner = { login: "alice", type: "User" };
const ORG_OWNER: RepoOwner = { login: "acme", type: "Organization" };
const user = (login: string) => ({ login, type: "User" });

describe("isRepoOwner: 個人のリポジトリ", () => {
  it("login 一致 → true（大文字小文字違いも true）、不一致 → false、API を呼ばない", async () => {
    const gh = new FakeGitHub();
    expect(await isRepoOwner(user("alice"), USER_OWNER, gh)).toBe(true);
    expect(await isRepoOwner(user("ALICE"), USER_OWNER, gh)).toBe(true);
    expect(await isRepoOwner(user("bob"), USER_OWNER, gh)).toBe(false);
    expect(gh.calls).toHaveLength(0);
  });

  it("actor が Bot → false", async () => {
    const gh = new FakeGitHub();
    expect(await isRepoOwner({ login: "alice", type: "Bot" }, USER_OWNER, gh)).toBe(false);
    expect(await isRepoOwner({ login: "github-actions[bot]", type: "User" }, { login: "github-actions[bot]", type: "User" }, gh)).toBe(false);
  });
});

describe("isRepoOwner: Organization のリポジトリ", () => {
  it("permission admin → true、maintain / write / triage / read / none → false", async () => {
    const gh = new FakeGitHub({ repo: "acme/sample" });
    gh.setPermission("carol", "admin");
    for (const [login, p] of [["m", "maintain"], ["w", "write"], ["t", "triage"], ["r", "read"], ["n", "none"]] as const) {
      gh.setPermission(login, p);
      expect(await isRepoOwner(user(login), ORG_OWNER, gh)).toBe(false);
    }
    expect(await isRepoOwner(user("carol"), ORG_OWNER, gh)).toBe(true);
  });

  it("actor の login が org 名と同じでも、permission が admin でなければ false", async () => {
    const gh = new FakeGitHub({ repo: "acme/sample" });
    gh.setPermission("acme", "write");
    expect(await isRepoOwner(user("acme"), ORG_OWNER, gh)).toBe(false);
    expect(gh.callsOf("getPermission")).toHaveLength(1);
  });

  it("API が 403 / 404 / 例外 → false（fail-closed）、failed=true", async () => {
    const gh = new FakeGitHub({ repo: "acme/sample" });
    gh.setPermission("x403", httpError(403, "forbidden"));
    gh.setPermission("xerr", new Error("network"));
    expect(await checkRepoOwner(user("x403"), ORG_OWNER, gh)).toEqual({ owner: false, failed: true });
    expect(await checkRepoOwner(user("x404"), ORG_OWNER, gh)).toEqual({ owner: false, failed: true });
    expect(await checkRepoOwner(user("xerr"), ORG_OWNER, gh)).toEqual({ owner: false, failed: true });
  });

  it("同じ run の中で同じ actor を2回判定しても、API は1回", async () => {
    const gh = new FakeGitHub({ repo: "acme/sample" });
    gh.setPermission("carol", "admin");
    expect(await isRepoOwner(user("carol"), ORG_OWNER, gh)).toBe(true);
    expect(await isRepoOwner(user("Carol"), ORG_OWNER, gh)).toBe(true);
    expect(gh.callsOf("getPermission")).toHaveLength(1);
    // 別の run（別の port）ではキャッシュしない
    const gh2 = new FakeGitHub({ repo: "acme/sample" });
    gh2.setPermission("carol", "write");
    expect(await isRepoOwner(user("carol"), ORG_OWNER, gh2)).toBe(false);
  });
});

describe("isAuthorizedResponder（2.3-2）", () => {
  it("PR作者 or オーナー、Bot でない、association（新しいコメントのとき）", async () => {
    const gh = new FakeGitHub();
    expect(await isAuthorizedResponder(user("dev"), "dev", USER_OWNER, gh, { association: "COLLABORATOR" })).toBe(true);
    expect(await isAuthorizedResponder(user("alice"), "dev", USER_OWNER, gh, { association: "OWNER" })).toBe(true);
    expect(await isAuthorizedResponder(user("bob"), "dev", USER_OWNER, gh, { association: "COLLABORATOR" })).toBe(false);
    expect(await isAuthorizedResponder(user("dev"), "dev", USER_OWNER, gh, { association: "NONE" })).toBe(false);
    expect(await isAuthorizedResponder(user("dev"), "dev", USER_OWNER, gh, { association: "CONTRIBUTOR" })).toBe(false);
    expect(await isAuthorizedResponder({ login: "dev", type: "Bot" }, "dev", USER_OWNER, gh)).toBe(false);
    expect(await isAuthorizedResponder(user("dev"), "dev", USER_OWNER, gh)).toBe(true);
  });
});

function ev(actor: string, event: "labeled" | "unlabeled", at: string, label = "quiz-skip"): LabelEvent {
  return { label, actor, actorType: "User", event, createdAt: at };
}

describe("isOwnerSkip（2.6）", () => {
  const config = { skipLabel: "quiz-skip" };
  for (const [kind, owner, ownerLogin, repo] of [
    ["個人", USER_OWNER, "alice", "alice/sample"],
    ["org", ORG_OWNER, "carol", "acme/sample"],
  ] as const) {
    describe(kind, () => {
      const make = () => {
        const gh = new FakeGitHub({ repo });
        gh.setPermission("carol", "admin");
        gh.setPermission("bob", "write");
        return gh;
      };

      it("オーナーが付けた → 有効", async () => {
        const d = await isOwnerSkip({ labels: ["quiz-skip"] }, [ev(ownerLogin, "labeled", "2026-12-10T03:00:00Z")], owner, make(), config);
        expect(d).toEqual({ kind: "owner", actor: ownerLogin });
      });

      it("オーナー以外 → 無効", async () => {
        const d = await isOwnerSkip({ labels: ["quiz-skip"] }, [ev("bob", "labeled", "2026-12-10T03:00:00Z")], owner, make(), config);
        expect(d).toEqual({ kind: "not_owner", actor: "bob" });
      });

      it("オーナーが付けたあと他人が付け直した → 無効", async () => {
        const events = [
          ev(ownerLogin, "labeled", "2026-12-10T03:00:00Z"),
          ev("bob", "unlabeled", "2026-12-10T03:01:00Z"),
          ev("bob", "labeled", "2026-12-10T03:02:00Z"),
          ev(ownerLogin, "labeled", "2026-12-10T03:00:30Z", "bug"),
        ];
        const d = await isOwnerSkip({ labels: ["quiz-skip"] }, events, owner, make(), config);
        expect(d.kind).toBe("not_owner");
      });

      it("外れている → 無効（判定しない）", async () => {
        const gh = make();
        const d = await isOwnerSkip({ labels: [] }, [ev(ownerLogin, "labeled", "2026-12-10T03:00:00Z")], owner, gh, config);
        expect(d).toEqual({ kind: "not_labeled" });
        expect(gh.calls).toHaveLength(0);
      });
    });
  }

  it("ラベルはあるのに labeled のイベントが無い → 無効", async () => {
    const d = await isOwnerSkip({ labels: ["quiz-skip"] }, [], USER_OWNER, new FakeGitHub(), { skipLabel: "quiz-skip" });
    expect(d.kind).toBe("owner_check_failed");
  });

  it("org で permission API が失敗 → owner_check_failed", async () => {
    const gh = new FakeGitHub({ repo: "acme/sample" });
    gh.setPermission("carol", httpError(403, "forbidden"));
    const d = await isOwnerSkip({ labels: ["quiz-skip"] }, [ev("carol", "labeled", "2026-12-10T03:00:00Z")], ORG_OWNER, gh, { skipLabel: "quiz-skip" });
    expect(d).toEqual({ kind: "owner_check_failed", actor: "carol" });
  });
});
