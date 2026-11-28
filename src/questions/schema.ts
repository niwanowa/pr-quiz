// 出題リクエストの応答スキーマ（SPEC 3.1）。
// Gemini の responseSchema（OpenAPI のサブセット）で書く。使うのは type / properties / required / items / enum / description だけ。
// additionalProperties は使わない。type は REST の例に合わせて大文字（OBJECT / ARRAY / STRING / BOOLEAN）。

/** モデル出力の選択肢（並べ替え前。correct フラグ付き） */
export interface ModelChoice {
  text: string;
  correct: boolean;
}

export interface ModelRubricPoint {
  id: string;
  text: string;
  required: boolean;
}

export interface ModelHints {
  weak: string;
  stronger: string;
}

export type ModelQuestion =
  | { kind: "choice"; prompt: string; choices: ModelChoice[]; lookAt: string[]; hints: ModelHints }
  | { kind: "free"; prompt: string; rubric: ModelRubricPoint[]; lookAt: string[]; hints: ModelHints };

/** 3.1 の形 */
export interface ModelOutput {
  questions: ModelQuestion[];
}

export const GENERATE_JSON_SCHEMA: Record<string, unknown> = Object.freeze({
  type: "OBJECT",
  properties: {
    questions: {
      type: "ARRAY",
      description: "クイズの問い。記述（free）は最後に置く",
      items: {
        type: "OBJECT",
        properties: {
          kind: {
            type: "STRING",
            enum: ["choice", "free"],
            description: "choice = 4択、free = 記述",
          },
          prompt: { type: "STRING", description: "問題文（日本語）" },
          choices: {
            type: "ARRAY",
            description: "kind が choice のときだけ。ちょうど4つ、correct が true はちょうど1つ",
            items: {
              type: "OBJECT",
              properties: {
                text: { type: "STRING", description: "選択肢の文（1行）" },
                correct: { type: "BOOLEAN", description: "正解なら true" },
              },
              required: ["text", "correct"],
            },
          },
          rubric: {
            type: "ARRAY",
            description: "kind が free のときだけ。2〜4点。完答が押さえる点を先に書き、required を true にする",
            items: {
              type: "OBJECT",
              properties: {
                id: { type: "STRING", description: "p1, p2, ..." },
                text: { type: "STRING", description: "要点の文" },
                required: { type: "BOOLEAN", description: "合格に必須なら true" },
              },
              required: ["id", "text", "required"],
            },
          },
          lookAt: {
            type: "ARRAY",
            description: "見る場所。差分に出てくるファイルパスだけを1〜3件",
            items: { type: "STRING" },
          },
          hints: {
            type: "OBJECT",
            properties: {
              weak: { type: "STRING", description: "弱いヒント（見るファイルや考える観点）" },
              stronger: { type: "STRING", description: "やや強いヒント（関数名や具体的な場面）" },
            },
            required: ["weak", "stronger"],
          },
        },
        required: ["kind", "prompt", "lookAt", "hints"],
      },
    },
  },
  required: ["questions"],
}) as Record<string, unknown>;
