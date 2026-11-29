// LLM クライアントのインターフェース（SPEC 4.5）。実装者 A/B/C はこのファイルを編集しない。

export interface LlmRequest {
  system: string;
  user: string;
  jsonSchema: Record<string, unknown>; // 応答のJSONスキーマ
  temperature: number;                 // 出題 0.4、採点 0
  maxOutputTokens: number;
}

export interface LlmClient {
  readonly model: string;
  /** JSONをパースして返す。429は内部で再試行し、使い切ったら RateLimitError。それ以外は LlmError */
  generateJson(req: LlmRequest): Promise<unknown>;
}
