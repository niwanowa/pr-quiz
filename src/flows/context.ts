// フローが受け取るもの（依存注入）。CLI（src/cli/*）が本物を詰め、テストはフェイクを詰める。
import type { QuizConfig } from "../shared/config.js";
import type { LlmClient } from "../shared/llm.js";
import type { Clock, GitHubPort, Logger, RepoOwner } from "../shared/ports.js";
import type { AbDeps } from "./ab-contract.js";

/** Actions のジョブに直接出すもの（::error の注釈と、ジョブのサマリー） */
export interface ActionsIO {
  errorAnnotation(title: string, message: string): void;
  appendSummary(markdown: string): void;
}

export interface FlowContext {
  port: GitHubPort;
  clock: Clock;
  logger: Logger;
  io: ActionsIO;
  config: QuizConfig;
  /** owner/name */
  repo: string;
  /** イベントの repository.owner（ユーザー名を決め打ちしない） */
  owner: RepoOwner;
  /** https://github.com など（カードへのリンクを作る） */
  serverUrl: string;
  /** この run の URL（コメントの <sub> 行と Status の target_url） */
  runUrl: string;
  /** A（出題）と B（採点）の関数 */
  ab: AbDeps;
  /** GEMINI_API_KEY が無ければ null */
  llm: LlmClient | null;
  /** QUIZ_STORE_KEY（base64）。無ければ undefined */
  storeKeyB64: string | undefined;
  /** 16桁 hex の quizId を作る */
  randomId(): string;
}

/** フォーク通知だけは A/B もシークレットも使わない */
export type ForkNoticeContext = Pick<FlowContext, "port" | "logger" | "repo" | "runUrl">;

export interface FlowResult {
  /** 0 正常（pending のままの正常終了も 0）、1 エラー、2 レート制限 */
  exitCode: 0 | 1 | 2;
  /** ログとテスト用の短い結果名 */
  outcome: string;
}
