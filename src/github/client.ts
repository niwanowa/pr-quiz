// OctokitGitHub implements GitHubPort（SPEC 5.3）。GITHUB_TOKEN で呼ぶ。
// - getDiff: application/vnd.github.diff。大きすぎて 406 などのときは files API の patch から組み立てる
// - lastEditorLogin: GraphQL の IssueComment.editor（"The actor who edited the comment."）。取れなければ null（リスク19）
// - success は StatusUpdate（SuccessReason 付き）からしか作れない（status.ts）
import { Octokit } from "@octokit/rest";
import { omittedPatchLine } from "./omitted.js";
import type {
  GitHubPort,
  IssueComment,
  LabelEvent,
  Logger,
  PullInfo,
  PullSearch,
  RepoPermission,
} from "../shared/ports.js";
import type { StatusUpdate } from "../shared/types.js";
import { statusPayload } from "./status.js";

export interface OctokitGitHubOptions {
  token: string;
  repo: string;           // owner/name
  statusContext: string;  // "pr-quiz"
  baseUrl?: string;       // GitHub API（既定 https://api.github.com）
  logger?: Logger;
  /** テスト用 */
  fetch?: typeof fetch;
}

type RawUser = { login?: string; type?: string } | null | undefined;

function userType(u: RawUser): "User" | "Bot" {
  return u?.type === "Bot" ? "Bot" : "User";
}

function httpStatus(err: unknown): number {
  const s = (err as { status?: unknown }).status;
  return typeof s === "number" ? s : 0;
}

const PERMISSIONS: ReadonlySet<string> = new Set(["admin", "maintain", "write", "triage", "read", "none"]);

export class OctokitGitHub implements GitHubPort {
  readonly octokit: Octokit;
  private readonly owner: string;
  private readonly name: string;
  private readonly opts: OctokitGitHubOptions;
  private readonly nodeIds = new Map<number, string>();

  constructor(opts: OctokitGitHubOptions) {
    const [owner, name] = opts.repo.split("/");
    if (owner === undefined || name === undefined || owner === "" || name === "") {
      throw new Error("repo must be owner/name");
    }
    this.owner = owner;
    this.name = name;
    this.opts = opts;
    this.octokit = new Octokit({
      auth: opts.token,
      userAgent: "pr-quiz",
      ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
      ...(opts.fetch !== undefined ? { request: { fetch: opts.fetch } } : {}),
      // Octokit 既定のロガーはリクエストの詳細を出すことがあるので黙らせる
      log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    });
  }

  private get base(): { owner: string; repo: string } {
    return { owner: this.owner, repo: this.name };
  }

  async getPull(pr: number): Promise<PullInfo> {
    const { data } = await this.octokit.rest.pulls.get({ ...this.base, pull_number: pr });
    return toPullInfo(data);
  }

  async getDiff(pr: number): Promise<string> {
    try {
      const res = await this.octokit.rest.pulls.get({
        ...this.base,
        pull_number: pr,
        mediaType: { format: "diff" },
      });
      return res.data as unknown as string;
    } catch (err) {
      const status = httpStatus(err);
      if (status !== 406 && status !== 422) throw err;
      this.opts.logger?.warn("差分が大きいため、files API から組み立てます", { status });
      return this.diffFromFiles(pr);
    }
  }

  private async diffFromFiles(pr: number): Promise<string> {
    const files = await this.octokit.paginate(this.octokit.rest.pulls.listFiles, {
      ...this.base,
      pull_number: pr,
      per_page: 100,
    });
    const out: string[] = [];
    for (const f of files) {
      const to = f.filename;
      const from = f.previous_filename ?? f.filename;
      out.push(`diff --git a/${from} b/${to}`);
      out.push(f.status === "added" ? "--- /dev/null" : `--- a/${from}`);
      out.push(f.status === "removed" ? "+++ /dev/null" : `+++ b/${to}`);
      if (f.patch !== undefined && f.patch !== "") {
        out.push(f.patch);
      } else if ((f.additions ?? 0) + (f.deletions ?? 0) > 0 || (f.changes ?? 0) > 0) {
        // patch が省略された大きなファイル: 印を置く（変更なしに見せないため）
        out.push(omittedPatchLine(to, f.additions ?? 0, f.deletions ?? 0));
      }
    }
    return out.join("\n") + "\n";
  }

  async listComments(pr: number): Promise<IssueComment[]> {
    const items = await this.octokit.paginate(this.octokit.rest.issues.listComments, {
      ...this.base,
      issue_number: pr,
      per_page: 100,
    });
    return items.map((c) => this.toComment(c));
  }

  async getComment(id: number): Promise<IssueComment> {
    const { data } = await this.octokit.rest.issues.getComment({ ...this.base, comment_id: id });
    return this.toComment(data);
  }

  async lastEditorLogin(commentId: number): Promise<string | null> {
    try {
      let nodeId = this.nodeIds.get(commentId);
      if (nodeId === undefined) {
        await this.getComment(commentId);
        nodeId = this.nodeIds.get(commentId);
      }
      if (nodeId === undefined) return null;
      const res = await this.octokit.graphql<{
        node: { editor?: { __typename?: string; login?: string } | null } | null;
      }>("query($id: ID!) { node(id: $id) { ... on IssueComment { editor { __typename login } } } }", { id: nodeId });
      return normalizeEditorLogin(res.node?.editor ?? null);
    } catch (err) {
      this.opts.logger?.warn("最後の編集者を取得できませんでした", { status: httpStatus(err) });
      return null;
    }
  }

  async createComment(pr: number, body: string): Promise<number> {
    const { data } = await this.octokit.rest.issues.createComment({ ...this.base, issue_number: pr, body });
    this.nodeIds.set(data.id, data.node_id);
    return data.id;
  }

  async updateComment(id: number, body: string): Promise<void> {
    await this.octokit.rest.issues.updateComment({ ...this.base, comment_id: id, body });
  }

  async addReaction(commentId: number, content: "eyes"): Promise<void> {
    await this.octokit.rest.reactions.createForIssueComment({ ...this.base, comment_id: commentId, content });
  }

  async listLabelEvents(pr: number): Promise<LabelEvent[]> {
    const events = await this.octokit.paginate(this.octokit.rest.issues.listEvents, {
      ...this.base,
      issue_number: pr,
      per_page: 100,
    });
    const out: LabelEvent[] = [];
    for (const e of events) {
      if (e.event !== "labeled" && e.event !== "unlabeled") continue;
      const label = (e as { label?: { name?: string } }).label?.name;
      if (typeof label !== "string") continue;
      out.push({
        label,
        actor: e.actor?.login ?? "",
        actorType: userType(e.actor),
        event: e.event,
        createdAt: e.created_at,
      });
    }
    return out;
  }

  async getPermission(username: string): Promise<RepoPermission> {
    const { data } = await this.octokit.rest.repos.getCollaboratorPermissionLevel({ ...this.base, username });
    // permission は旧来の admin / write / read / none（maintain → write、triage → read に丸められる）。
    // role_name に細かい役割が入る。admin の判定にはどちらでも足りる
    const role = (data as { role_name?: string }).role_name;
    if (typeof role === "string" && PERMISSIONS.has(role)) return role as RepoPermission;
    const p = data.permission;
    return PERMISSIONS.has(p) ? (p as RepoPermission) : "none";
  }

  async listOpenPullsByHead(search: PullSearch): Promise<PullInfo[]> {
    const items = await this.octokit.paginate(this.octokit.rest.pulls.list, {
      ...this.base,
      state: "open",
      head: `${search.headOwner}:${search.headBranch}`,
      per_page: 100,
    });
    return items.map((p) => toPullInfo(p as Parameters<typeof toPullInfo>[0]));
  }

  async setStatus(sha: string, update: StatusUpdate, targetUrl?: string): Promise<void> {
    const p = statusPayload(update);
    await this.octokit.rest.repos.createCommitStatus({
      ...this.base,
      sha,
      state: p.state,
      description: p.description,
      context: this.opts.statusContext,
      ...(targetUrl !== undefined ? { target_url: targetUrl } : {}),
    });
  }

  private toComment(c: {
    id: number;
    node_id: string;
    body?: string | undefined;
    user: RawUser;
    author_association: string;
    created_at: string;
    html_url: string;
  }): IssueComment {
    this.nodeIds.set(c.id, c.node_id);
    return {
      id: c.id,
      body: c.body ?? "",
      userLogin: c.user?.login ?? "",
      userType: userType(c.user),
      authorAssociation: c.author_association,
      createdAt: c.created_at,
      htmlUrl: c.html_url,
    };
  }
}

function toPullInfo(p: {
  number: number;
  state: string;
  draft?: boolean | undefined;
  user: RawUser;
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  base: { repo: { full_name: string } };
  title: string;
  body: string | null;
  labels: Array<{ name?: string | undefined } | string>;
}): PullInfo {
  return {
    number: p.number,
    state: p.state === "closed" ? "closed" : "open",
    draft: p.draft === true,
    authorLogin: p.user?.login ?? "",
    headSha: p.head.sha,
    // フォークが消されていると head.repo は null。そのときは別リポジトリ扱い（フォーク）にする
    headRepo: p.head.repo?.full_name ?? "",
    baseRepo: p.base.repo.full_name,
    title: p.title,
    body: p.body ?? "",
    labels: p.labels
      .map((l) => (typeof l === "string" ? l : l.name ?? ""))
      .filter((l) => l !== ""),
    headRef: p.head.ref,
  };
}

/**
 * GraphQL の editor を REST と同じ login にそろえる。
 * GraphQL の Bot.login には "[bot]" が付かない（"github-actions"）ので、REST の "github-actions[bot]" に合わせる。
 * そろえないと、ボット自身の結果欄の書き換えを「権限の無い人の編集」と取り違える。
 */
export function normalizeEditorLogin(editor: { __typename?: string; login?: string } | null): string | null {
  const login = editor?.login;
  if (typeof login !== "string" || login === "") return null;
  if (editor?.__typename === "Bot" && !/\[bot\]$/i.test(login)) return `${login}[bot]`;
  return login;
}
