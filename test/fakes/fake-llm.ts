// FakeLlmClient（SPEC 4.1）。テストはネットワークに出ない。
import type { LlmClient, LlmRequest } from "../../src/shared/llm.js";

/** 1回の呼び出しへの応答。値を返す・例外を投げる・リクエストを見て決める、のどれか */
export type FakeLlmReply =
  | { kind: "json"; value: unknown }
  | { kind: "error"; error: unknown }
  | { kind: "fn"; fn: (req: LlmRequest) => unknown | Promise<unknown> };

export class FakeLlmClient implements LlmClient {
  readonly model: string;
  readonly calls: LlmRequest[] = [];
  private readonly queue: FakeLlmReply[] = [];
  private fallback: FakeLlmReply | null = null;

  constructor(model = "fake-model") {
    this.model = model;
  }

  /** 次の呼び出しで value を返す */
  replyJson(value: unknown): this {
    this.queue.push({ kind: "json", value });
    return this;
  }

  /** 次の呼び出しで error を投げる */
  replyError(error: unknown): this {
    this.queue.push({ kind: "error", error });
    return this;
  }

  /** 次の呼び出しを fn で決める */
  replyWith(fn: (req: LlmRequest) => unknown | Promise<unknown>): this {
    this.queue.push({ kind: "fn", fn });
    return this;
  }

  /** キューが空のときに毎回使う応答（未設定なら例外） */
  setDefault(reply: FakeLlmReply | null): this {
    this.fallback = reply;
    return this;
  }

  get callCount(): number {
    return this.calls.length;
  }

  get pending(): number {
    return this.queue.length;
  }

  async generateJson(req: LlmRequest): Promise<unknown> {
    this.calls.push(req);
    const reply = this.queue.shift() ?? this.fallback;
    if (reply === null) {
      throw new Error(`FakeLlmClient: 想定外の呼び出し（${this.calls.length}回目）`);
    }
    switch (reply.kind) {
      case "json":
        return structuredClone(reply.value);
      case "error":
        throw reply.error;
      case "fn":
        return await reply.fn(req);
    }
  }
}
