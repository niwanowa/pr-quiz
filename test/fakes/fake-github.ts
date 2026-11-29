// FakeGitHub（GitHubPort のメモリ実装。SPEC 4.1）。テストはネットワークに出ない。
import type {
  Clock,
  GitHubPort,
  IssueComment,
  LabelEvent,
  LogFields,
  Logger,
  PullInfo,
  PullSearch,
  RepoPermission,
} from "../../src/shared/ports.js";
import type { StatusUpdate } from "../../src/shared/types.js";

export const BOT_LOGIN = "github-actions[bot]";

export interface StoredComment extends IssueComment {
  pr: number;
  updatedAt: string;
  /** 本文の履歴（古い順。最後が今の本文） */
  history: string[];
  /** 最後に編集した人（lastEditorLogin が返す。null なら取れない扱い） */
  lastEditor: string | null;
}

export interface StatusRecord {
  sha: string;
  update: StatusUpdate;
  targetUrl?: string;
}

export type FakeGitHubMethod = keyof GitHubPort;

export interface FakeCall {
  method: FakeGitHubMethod;
  args: unknown[];
}

const WRITE_METHODS: ReadonlySet<FakeGitHubMethod> = new Set<FakeGitHubMethod>([
  "createComment",
  "updateComment",
  "addReaction",
  "setStatus",
]);

/** 決まった時刻から1秒ずつ進む時計。sleep は待たずに時計を進める */
export class FakeClock implements Clock {
  private t: number;
  readonly sleeps: number[] = [];
  constructor(start = "2026-12-10T03:00:00.000Z") {
    this.t = Date.parse(start);
  }
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.t += ms;
  }
}

/** メモリに記録するロガー。テストで「秘密がログに出ていない」を確かめる */
export class MemoryLogger implements Logger {
  readonly lines: Array<{ level: "info" | "warn" | "error"; msg: string; fields?: LogFields }> = [];
  info(msg: string, fields?: LogFields): void {
    this.lines.push(fields === undefined ? { level: "info", msg } : { level: "info", msg, fields });
  }
  warn(msg: string, fields?: LogFields): void {
    this.lines.push(fields === undefined ? { level: "warn", msg } : { level: "warn", msg, fields });
  }
  error(msg: string, fields?: LogFields): void {
    this.lines.push(fields === undefined ? { level: "error", msg } : { level: "error", msg, fields });
  }
  /** すべての行を1つの文字列にする（findLeak に渡す用） */
  text(): string {
    return this.lines
      .map((l) => `${l.level} ${l.msg} ${l.fields ? JSON.stringify(l.fields) : ""}`)
      .join("\n");
  }
}

export interface FakeGitHubOptions {
  repo?: string;          // "owner/name"
  clock?: FakeClock;
}

export class FakeGitHub implements GitHubPort {
  readonly repo: string;
  readonly clock: FakeClock;
  readonly pulls = new Map<number, PullInfo>();
  readonly diffs = new Map<number, string>();
  readonly comments: StoredComment[] = [];
  readonly labelEvents = new Map<number, LabelEvent[]>();
  /** username（小文字）→ permission。Error を入れると getPermission がその例外を投げる */
  readonly permissions = new Map<string, RepoPermission | Error>();
  readonly statuses: StatusRecord[] = [];
  readonly reactions: Array<{ commentId: number; content: "eyes" }> = [];
  readonly calls: FakeCall[] = [];
  /** lastEditorLogin を常に null にする（GraphQL が使えない場合の再現） */
  lastEditorUnavailable = false;
  private readonly failures = new Map<FakeGitHubMethod, unknown[]>();
  private nextCommentId = 1000;

  constructor(opts: FakeGitHubOptions = {}) {
    this.repo = opts.repo ?? "alice/sample";
    this.clock = opts.clock ?? new FakeClock();
  }

  // ---- テスト用の準備 ----

  addPull(p: Partial<PullInfo> & { number: number }): PullInfo {
    const pull: PullInfo = {
      state: "open",
      draft: false,
      authorLogin: "alice",
      headSha: "a".repeat(40),
      headRepo: this.repo,
      baseRepo: this.repo,
      title: "テスト用のPR",
      body: "",
      labels: [],
      ...p,
    };
    this.pulls.set(pull.number, pull);
    return pull;
  }

  setDiff(pr: number, diff: string): void {
    this.diffs.set(pr, diff);
  }

  addLabelEvent(pr: number, ev: LabelEvent): void {
    const list = this.labelEvents.get(pr) ?? [];
    list.push(ev);
    this.labelEvents.set(pr, list);
  }

  setPermission(username: string, perm: RepoPermission | Error): void {
    this.permissions.set(username.toLowerCase(), perm);
  }

  /** 人やボットのコメントを直接置く（createdAt は時計から。時計は1秒進む） */
  seedComment(c: {
    pr: number;
    body: string;
    userLogin?: string;
    userType?: "User" | "Bot";
    authorAssociation?: string;
    createdAt?: string;
  }): StoredComment {
    const createdAt = c.createdAt ?? this.tick();
    const userLogin = c.userLogin ?? "alice";
    const stored: StoredComment = {
      id: this.nextCommentId++,
      pr: c.pr,
      body: c.body,
      userLogin,
      userType: c.userType ?? (userLogin.endsWith("[bot]") ? "Bot" : "User"),
      authorAssociation: c.authorAssociation ?? "OWNER",
      createdAt,
      updatedAt: createdAt,
      htmlUrl: `https://github.com/${this.repo}/pull/${c.pr}#issuecomment-${this.nextCommentId - 1}`,
      history: [c.body],
      lastEditor: userLogin,
    };
    this.comments.push(stored);
    return stored;
  }

  /** 人がコメントを編集した（カードのチェック操作も含む）。編集前の本文を返す（changes.body.from 用） */
  humanEdit(id: number, body: string, editor: string): string {
    const c = this.mustFind(id);
    const from = c.body;
    c.body = body;
    c.history.push(body);
    c.updatedAt = this.tick();
    c.lastEditor = editor;
    return from;
  }

  /** 次の method 呼び出しで error を投げる（複数回呼べば、その回数だけ） */
  failNext(method: FakeGitHubMethod, error: unknown = new Error(`fake failure: ${method}`)): void {
    const list = this.failures.get(method) ?? [];
    list.push(error);
    this.failures.set(method, list);
  }

  // ---- 確認用 ----

  commentsOn(pr: number): StoredComment[] {
    return this.comments.filter((c) => c.pr === pr);
  }

  botComments(pr: number): StoredComment[] {
    return this.commentsOn(pr).filter((c) => c.userLogin === BOT_LOGIN);
  }

  findComment(id: number): StoredComment | undefined {
    return this.comments.find((c) => c.id === id);
  }

  latestStatus(sha: string): StatusRecord | undefined {
    for (let i = this.statuses.length - 1; i >= 0; i--) {
      const s = this.statuses[i];
      if (s !== undefined && s.sha === sha) return s;
    }
    return undefined;
  }

  /** 書き込み（createComment / updateComment / addReaction / setStatus）の回数 */
  get writeCount(): number {
    return this.calls.filter((c) => WRITE_METHODS.has(c.method)).length;
  }

  callsOf(method: FakeGitHubMethod): FakeCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  // ---- GitHubPort ----

  async getPull(pr: number): Promise<PullInfo> {
    this.record("getPull", [pr]);
    const p = this.pulls.get(pr);
    if (p === undefined) throw httpError(404, `pull ${pr} not found`);
    return structuredClone(p);
  }

  async getDiff(pr: number): Promise<string> {
    this.record("getDiff", [pr]);
    const d = this.diffs.get(pr);
    if (d === undefined) throw httpError(404, `diff ${pr} not found`);
    return d;
  }

  async listComments(pr: number): Promise<IssueComment[]> {
    this.record("listComments", [pr]);
    return this.commentsOn(pr).map(toIssueComment);
  }

  async getComment(id: number): Promise<IssueComment> {
    this.record("getComment", [id]);
    return toIssueComment(this.mustFind(id));
  }

  async lastEditorLogin(commentId: number): Promise<string | null> {
    this.record("lastEditorLogin", [commentId]);
    if (this.lastEditorUnavailable) return null;
    return this.mustFind(commentId).lastEditor;
  }

  async createComment(pr: number, body: string): Promise<number> {
    this.record("createComment", [pr, body]);
    return this.seedComment({
      pr,
      body,
      userLogin: BOT_LOGIN,
      userType: "Bot",
      authorAssociation: "NONE",
    }).id;
  }

  async updateComment(id: number, body: string): Promise<void> {
    this.record("updateComment", [id, body]);
    const c = this.mustFind(id);
    c.body = body;
    c.history.push(body);
    c.updatedAt = this.tick();
    c.lastEditor = BOT_LOGIN;
  }

  async addReaction(commentId: number, content: "eyes"): Promise<void> {
    this.record("addReaction", [commentId, content]);
    this.mustFind(commentId);
    this.reactions.push({ commentId, content });
  }

  async listLabelEvents(pr: number): Promise<LabelEvent[]> {
    this.record("listLabelEvents", [pr]);
    return structuredClone(this.labelEvents.get(pr) ?? []);
  }

  async getPermission(username: string): Promise<RepoPermission> {
    this.record("getPermission", [username]);
    const p = this.permissions.get(username.toLowerCase());
    if (p === undefined) throw httpError(404, `user ${username} is not a collaborator`);
    if (p instanceof Error) throw p;
    return p;
  }

  async listOpenPullsByHead(search: PullSearch): Promise<PullInfo[]> {
    this.record("listOpenPullsByHead", [search]);
    const out: PullInfo[] = [];
    for (const p of this.pulls.values()) {
      if (p.state !== "open") continue;
      const owner = p.headRepo.split("/")[0] ?? "";
      if (owner.toLowerCase() !== search.headOwner.toLowerCase()) continue;
      if ((p.headRef ?? "") !== search.headBranch) continue;
      out.push(structuredClone(p));
    }
    return out;
  }

  async setStatus(sha: string, update: StatusUpdate, targetUrl?: string): Promise<void> {
    this.record("setStatus", [sha, update, targetUrl]);
    this.statuses.push(targetUrl === undefined ? { sha, update } : { sha, update, targetUrl });
  }

  // ---- 内部 ----

  private record(method: FakeGitHubMethod, args: unknown[]): void {
    this.calls.push({ method, args });
    const list = this.failures.get(method);
    if (list !== undefined && list.length > 0) {
      const err = list.shift();
      throw err;
    }
  }

  private mustFind(id: number): StoredComment {
    const c = this.findComment(id);
    if (c === undefined) throw httpError(404, `comment ${id} not found`);
    return c;
  }

  private tick(): string {
    this.clock.advance(1000);
    return this.clock.now().toISOString();
  }
}

function toIssueComment(c: StoredComment): IssueComment {
  const out: IssueComment = {
    id: c.id,
    body: c.body,
    userLogin: c.userLogin,
    userType: c.userType,
    authorAssociation: c.authorAssociation,
    createdAt: c.createdAt,
  };
  if (c.htmlUrl !== undefined) out.htmlUrl = c.htmlUrl;
  return out;
}

/** Octokit の RequestError に似た形（status を持つ Error） */
export function httpError(status: number, message: string): Error & { status: number } {
  const e = new Error(message) as Error & { status: number };
  e.status = status;
  return e;
}
