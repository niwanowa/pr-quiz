// MissingKind の固定文言（SPEC 3.6.2）。結果欄の表示と採点プロンプトの説明で共通。
import type { MissingKind } from "../shared/types.js";

export const MISSING_KIND_LABELS: Readonly<Record<MissingKind, string>> = {
  purpose: "変更の目的・理由",
  behavior: "変更後の動き（何がどう変わるか）",
  edge_case: "境界の場合（空・ゼロ・未設定など）",
  error_handling: "失敗したときの扱い",
  data_flow: "データの流れ（どこから来てどこへ行くか）",
  side_effect: "副作用・ほかの箇所への影響",
  alternative: "ほかのやり方との違い",
  concurrency: "同時実行・順序",
  security: "安全性・権限",
  other: "そのほかの要点",
};
