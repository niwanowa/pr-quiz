// 記述の採点の応答スキーマ（Gemini の generationConfig.responseJsonSchema。JSON Schema の type / properties / required / items / enum）。
import { MISSING_KINDS } from "../shared/types.js";

export const FREE_GRADE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    points: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          covered: { type: "boolean" },
        },
        required: ["id", "covered"],
      },
    },
    missingKinds: {
      type: "array",
      items: { type: "string", enum: [...MISSING_KINDS] },
    },
  },
  required: ["points", "missingKinds"],
};
