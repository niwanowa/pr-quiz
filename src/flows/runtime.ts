// CLI（src/cli/*）から使う実行時の組み立て。環境変数を読み、本物の GitHub・Gemini・ロガーを詰める。
// 読む環境変数: GITHUB_EVENT_PATH / GITHUB_EVENT_NAME / GITHUB_REPOSITORY / GITHUB_TOKEN / GITHUB_SERVER_URL /
//   GITHUB_API_URL / GITHUB_RUN_ID / GITHUB_STEP_SUMMARY / PR_QUIZ_* / GEMINI_API_KEY / QUIZ_STORE_KEY
// シークレットは起動時に ::add-mask:: し、ログに出さない。
import { appendFileSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { loadConfig } from "../shared/config.js";
import type { Clock, RepoOwner } from "../shared/ports.js";
import { GeminiClient } from "../llm/gemini.js";
import { OctokitGitHub } from "../github/client.js";
import { ActionsLogger } from "../log.js";
import type { AbDeps } from "./ab-contract.js";
import type { ActionsIO, FlowContext, FlowResult, ForkNoticeContext } from "./context.js";
import { errName } from "./common.js";

export type Env = Record<string, string | undefined>;

export const systemClock: Clock = {
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

function required(env: Env, name: string): string {
  const v = env[name];
  if (v === undefined || v.trim() === "") throw new Error(`${name} is not set`);
  return v.trim();
}

function nonEmpty(v: string | undefined): string | undefined {
  return v === undefined || v.trim() === "" ? undefined : v.trim();
}

export function readEventPayload(env: Env): Record<string, unknown> {
  const path = required(env, "GITHUB_EVENT_PATH");
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

export function runUrlOf(env: Env): string {
  const server = (nonEmpty(env.GITHUB_SERVER_URL) ?? "https://github.com").replace(/\/+$/, "");
  const repo = nonEmpty(env.GITHUB_REPOSITORY) ?? "";
  const runId = nonEmpty(env.GITHUB_RUN_ID) ?? "";
  return `${server}/${repo}/actions/runs/${runId}`;
}

/** イベントの repository.owner（ユーザー名を決め打ちしない） */
export function ownerOf(payload: Record<string, unknown>): RepoOwner {
  const repo = payload.repository as { owner?: { login?: unknown; type?: unknown } } | undefined;
  const login = repo?.owner?.login;
  const type = repo?.owner?.type;
  if (typeof login !== "string" || login === "") throw new Error("repository.owner.login is missing");
  // User 以外（Organization や未知の型）は、API で admin 権限を確かめる側（fail-closed）に倒す
  return { login, type: type === "User" ? "User" : "Organization" };
}

export function makeIO(env: Env, logger: ActionsLogger): ActionsIO {
  return {
    errorAnnotation: (title, message) => logger.errorWithTitle(title, message),
    appendSummary: (markdown) => {
      const path = nonEmpty(env.GITHUB_STEP_SUMMARY);
      if (path === undefined) return;
      try {
        appendFileSync(path, `${markdown}\n`, "utf8");
      } catch (err) {
        logger.warn("ジョブのサマリーを書けませんでした", { error: errName(err) });
      }
    },
  };
}

export function makeLogger(env: Env): ActionsLogger {
  const logger = new ActionsLogger();
  logger.addSecret(env.GEMINI_API_KEY);
  logger.addSecret(env.QUIZ_STORE_KEY);
  logger.addSecret(env.GITHUB_TOKEN);
  return logger;
}

function makePort(env: Env, logger: ActionsLogger, statusContext: string): OctokitGitHub {
  const api = nonEmpty(env.GITHUB_API_URL);
  return new OctokitGitHub({
    token: required(env, "GITHUB_TOKEN"),
    repo: required(env, "GITHUB_REPOSITORY"),
    statusContext,
    logger,
    ...(api !== undefined ? { baseUrl: api } : {}),
  });
}

export function buildFlowContext(env: Env, ab: AbDeps, logger: ActionsLogger, payload: Record<string, unknown>): FlowContext {
  const config = loadConfig(env);
  const geminiKey = nonEmpty(env.GEMINI_API_KEY);
  const llm = geminiKey === undefined
    ? null
    : new GeminiClient({ apiKey: geminiKey, model: config.model, retry: config.retry, clock: systemClock, logger });
  return {
    port: makePort(env, logger, config.statusContext),
    clock: systemClock,
    logger,
    io: makeIO(env, logger),
    config,
    repo: required(env, "GITHUB_REPOSITORY"),
    owner: ownerOf(payload),
    serverUrl: (nonEmpty(env.GITHUB_SERVER_URL) ?? "https://github.com").replace(/\/+$/, ""),
    runUrl: runUrlOf(env),
    ab,
    llm,
    storeKeyB64: nonEmpty(env.QUIZ_STORE_KEY),
    randomId: () => randomBytes(8).toString("hex"),
  };
}

export function buildForkNoticeContext(env: Env, logger: ActionsLogger): ForkNoticeContext {
  const config = loadConfig(env);
  return {
    port: makePort(env, logger, config.statusContext),
    logger,
    repo: required(env, "GITHUB_REPOSITORY"),
    runUrl: runUrlOf(env),
  };
}

/**
 * エントリの共通部分: 想定のイベント名か確かめて flow を走らせ、exit code を決める。
 * 0 正常（pending のままの正常終了も 0）、1 エラー、2 レート制限。予期しない例外は 1（success にはしない）。
 */
export async function runEntry(
  env: Env,
  expectedEvents: readonly string[],
  run: (logger: ActionsLogger, payload: Record<string, unknown>) => Promise<FlowResult>,
): Promise<number> {
  const logger = makeLogger(env);
  try {
    const eventName = env.GITHUB_EVENT_NAME ?? "";
    if (!expectedEvents.includes(eventName)) {
      logger.error("想定していないイベントです", { event: eventName });
      return 1;
    }
    const payload = readEventPayload(env);
    const result = await run(logger, payload);
    logger.info("pr-quiz: 終了", { outcome: result.outcome, exitCode: result.exitCode });
    return result.exitCode;
  } catch (err) {
    logger.error("pr-quiz: 予期しないエラー", { error: errName(err) });
    return 1;
  }
}
