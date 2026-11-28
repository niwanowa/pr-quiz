// オーナー判定（SPEC 2.9）。quiz-skip と回答者ルールの「オーナー」は、すべてこの1か所で判定する。
// ユーザー名を決め打ちしない。そのとき動いているリポジトリの repository.owner から毎回判定する。
// - actor が Bot → オーナーではない
// - 個人のリポジトリ（owner.type == "User"）: login の一致（大文字小文字は区別しない）。API は呼ばない
// - Organization: GET /repos/{owner}/{repo}/collaborators/{actor}/permission が admin ならオーナー扱い
// - API が失敗したら fail-closed（オーナーではない）
// - 結果は1回の run の中でだけキャッシュする（port ごと）
import type { GitHubPort, Logger, RepoOwner } from "../shared/ports.js";

export interface Actor { login: string; type: string }

export interface OwnerCheck {
  owner: boolean;
  /** API が失敗して判定できなかった（fail-closed で owner=false） */
  failed: boolean;
}

const caches = new WeakMap<GitHubPort, Map<string, Promise<OwnerCheck>>>();

export function isBotActor(actor: Actor): boolean {
  return actor.type === "Bot" || /\[bot\]$/i.test(actor.login);
}

export function checkRepoOwner(actor: Actor, owner: RepoOwner, port: GitHubPort, logger?: Logger): Promise<OwnerCheck> {
  if (isBotActor(actor) || actor.login.trim() === "") {
    return Promise.resolve({ owner: false, failed: false });
  }
  if (owner.type === "User") {
    return Promise.resolve({
      owner: actor.login.toLowerCase() === owner.login.toLowerCase(),
      failed: false,
    });
  }
  if (owner.type !== "Organization") {
    logger?.warn("オーナー判定: repository.owner.type が想定外のため、オーナーではないとします");
    return Promise.resolve({ owner: false, failed: true });
  }

  let cache = caches.get(port);
  if (cache === undefined) {
    cache = new Map();
    caches.set(port, cache);
  }
  const key = `${owner.login.toLowerCase()}|${actor.login.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;

  const p = (async (): Promise<OwnerCheck> => {
    try {
      const perm = await port.getPermission(actor.login);
      return { owner: perm === "admin", failed: false };
    } catch (err) {
      const status = typeof (err as { status?: unknown }).status === "number" ? (err as { status: number }).status : 0;
      logger?.warn("オーナー判定: permission API が失敗したため、オーナーではないとします", { status });
      return { owner: false, failed: true };
    }
  })();
  cache.set(key, p);
  return p;
}

export async function isRepoOwner(actor: Actor, owner: RepoOwner, port: GitHubPort, logger?: Logger): Promise<boolean> {
  return (await checkRepoOwner(actor, owner, port, logger)).owner;
}

const ANSWER_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * 回答を受け付ける人か（2.3-2）: Bot でない、PR作者かオーナー。
 * association（新しいコメントのとき）は呼び出し側が渡す。undefined なら見ない（カードの編集）。
 */
export async function isAuthorizedResponder(
  actor: Actor,
  prAuthor: string,
  owner: RepoOwner,
  port: GitHubPort,
  opts: { association?: string; logger?: Logger } = {},
): Promise<boolean> {
  if (isBotActor(actor)) return false;
  if (opts.association !== undefined && !ANSWER_ASSOCIATIONS.has(opts.association)) return false;
  if (actor.login.toLowerCase() === prAuthor.toLowerCase()) return true;
  return isRepoOwner(actor, owner, port, opts.logger);
}
