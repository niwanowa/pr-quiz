// GitHub と時計とロガーのインターフェース（SPEC 4.5）。実装者 A/B/C はこのファイルを編集しない。
import type { StatusUpdate } from "./types.js";

export interface IssueComment {
  id: number;
  body: string;
  userLogin: string;
  userType: "User" | "Bot";
  authorAssociation: string;
  createdAt: string;
  htmlUrl?: string;
}

export interface PullInfo {
  number: number;
  state: "open" | "closed";
  draft: boolean;
  authorLogin: string;
  headSha: string;
  headRepo: string;
  baseRepo: string;
  title: string;
  body: string;
  labels: string[];
  headRef?: string;
}

export interface LabelEvent {
  label: string;
  actor: string;
  actorType: "User" | "Bot";
  event: "labeled" | "unlabeled";
  createdAt: string;
}

/** イベントの repository.owner から取る。ユーザー名を決め打ちしない */
export interface RepoOwner { login: string; type: "User" | "Organization" }

export type RepoPermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

/** フォーク通知（2.8 b）でPRを探すときの絞り込み */
export interface PullSearch { headOwner: string; headBranch: string }

export interface GitHubPort {
  getPull(pr: number): Promise<PullInfo>;
  getDiff(pr: number): Promise<string>;               // 406時の files API フォールバック込み
  listComments(pr: number): Promise<IssueComment[]>;  // ページング込み
  getComment(id: number): Promise<IssueComment>;      // 書き換え直前の取り直し用
  /** GraphQL IssueComment.userContentEdits の最後の editor の login。取れなければ null（未確認、リスク19） */
  lastEditorLogin(commentId: number): Promise<string | null>;
  createComment(pr: number, body: string): Promise<number>;
  updateComment(id: number, body: string): Promise<void>;
  addReaction(commentId: number, content: "eyes"): Promise<void>;
  listLabelEvents(pr: number): Promise<LabelEvent[]>;
  /** GET /repos/{owner}/{repo}/collaborators/{username}/permission。Organization のリポジトリのオーナー判定だけで使う */
  getPermission(username: string): Promise<RepoPermission>;
  /** GET /repos/{base}/pulls?state=open&head={owner}:{branch}（フォーク通知用） */
  listOpenPullsByHead(search: PullSearch): Promise<PullInfo[]>;
  /** success は SuccessReason 付きでしか呼べない（fail-open防止） */
  setStatus(sha: string, update: StatusUpdate, targetUrl?: string): Promise<void>;
}

export interface Clock {
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export type LogFields = Record<string, string | number | boolean>;

/** fields は文字列・数値・真偽値だけ（オブジェクトを丸ごと出せないようにする） */
export interface Logger {
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}
