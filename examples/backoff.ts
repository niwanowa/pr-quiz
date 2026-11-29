/** 失敗回数に応じた待ち時間（ミリ秒）。attempt は 0 始まり */
export function backoffMs(attempt: number, baseMs = 2000, maxMs = 60000): number {
  if (!Number.isInteger(attempt) || attempt < 0) {
    throw new Error("attempt must be an integer >= 0");
  }
  if (baseMs <= 0 || maxMs <= 0) {
    throw new Error("baseMs and maxMs must be positive");
  }
  const raw = baseMs * 2 ** attempt;
  return raw > maxMs ? maxMs : raw;
}

/** 上限回数に達していなければ再試行してよい */
export function shouldRetry(attempt: number, maxAttempts = 4): boolean {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error("maxAttempts must be an integer >= 1");
  }
  return attempt + 1 < maxAttempts;
}
