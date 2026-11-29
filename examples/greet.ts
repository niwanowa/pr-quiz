/** 時刻に合わせた短い挨拶を返す（pr-quiz の試験用サンプル） */
export function greet(name: string, hour: number): string {
  const trimmed = name.trim();
  if (trimmed === "") {
    throw new Error("name is required");
  }
  if (hour < 0 || hour > 23) {
    throw new Error("hour must be between 0 and 23");
  }
  const label = hour < 12 ? "おはよう" : hour < 18 ? "こんにちは" : "こんばんは";
  return `${label}、${trimmed}さん`;
}
