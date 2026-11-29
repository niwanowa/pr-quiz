// Logger 実装（SPEC 5.3 / 12）。GitHub Actions のワークフローコマンドで出す。
// - 値の改行・`%`・`::` を無害化する（ワークフローコマンドの注入対策）
// - 知っているシークレットの値は、出力の直前に *** に置き換える（二重の防御。ふだんは渡さない）
// - SecretQuiz・ルーブリック・ヒント・正解・回答本文は、呼び出し側が渡さない（fields は文字列・数値・真偽値だけ）
import type { LogFields, Logger } from "./shared/ports.js";

export type WriteLine = (line: string) => void;

const defaultWrite: WriteLine = (line) => {
  process.stdout.write(`${line}\n`);
};

/** ワークフローコマンドのメッセージ部分の無害化（@actions/core の escapeData と同じ + `::` 崩し） */
export function escapeCommandData(s: string): string {
  return s
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A")
    .replace(/::/g, ": :");
}

/** ワークフローコマンドのプロパティ値（title= など）の無害化 */
export function escapeCommandProperty(s: string): string {
  return escapeCommandData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

function formatFields(fields: LogFields | undefined): string {
  if (fields === undefined) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    const key = k.replace(/[^A-Za-z0-9_.-]/g, "_");
    parts.push(`${key}=${typeof v === "string" ? JSON.stringify(v) : String(v)}`);
  }
  return parts.length === 0 ? "" : ` ${parts.join(" ")}`;
}

export class ActionsLogger implements Logger {
  private readonly write: WriteLine;
  private readonly redactions: string[] = [];

  constructor(opts: { write?: WriteLine } = {}) {
    this.write = opts.write ?? defaultWrite;
  }

  /**
   * シークレットの値を登録する。`::add-mask::` で Actions のログからも隠す。
   * 空・短すぎる値（4文字未満）は登録しない（ふつうの文字が全部 *** になるのを防ぐ）。
   */
  addSecret(value: string | undefined): void {
    if (value === undefined) return;
    const v = value.trim();
    if (v.length < 4) return;
    this.redactions.push(v);
    // add-mask は値そのものを出す必要がある（Actions がその行もマスクする）
    // `::` は崩さない（崩すと元の値がマスクされない）。改行と % だけをエスケープする
    this.write(`::add-mask::${v.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`);
  }

  info(msg: string, fields?: LogFields): void {
    this.write(this.safePlain(`${msg}${formatFields(fields)}`));
  }

  /** ::notice::（目立たせたい情報。注釈の数に上限があるので多用しない） */
  notice(msg: string, fields?: LogFields): void {
    this.write(`::notice::${escapeCommandData(this.redact(`${msg}${formatFields(fields)}`))}`);
  }

  warn(msg: string, fields?: LogFields): void {
    this.write(`::warning::${escapeCommandData(this.redact(`${msg}${formatFields(fields)}`))}`);
  }

  error(msg: string, fields?: LogFields): void {
    this.write(`::error::${escapeCommandData(this.redact(`${msg}${formatFields(fields)}`))}`);
  }

  /** title 付きの ::error（フォークPRの説明など） */
  errorWithTitle(title: string, msg: string): void {
    this.write(
      `::error title=${escapeCommandProperty(this.redact(title))}::${escapeCommandData(this.redact(msg))}`,
    );
  }

  private redact(s: string): string {
    let out = s;
    for (const r of this.redactions) out = out.split(r).join("***");
    return out;
  }

  /** ふつうの行。改行を崩し、行頭の `::` でワークフローコマンドとして解釈されないようにする */
  private safePlain(s: string): string {
    return escapeCommandData(this.redact(s));
  }
}
