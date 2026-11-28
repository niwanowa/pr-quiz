// B（採点とヒント）の公開 API。C はここから import してもよい（各ファイルから直接でも同じ）。
export { parseAnswerComment, isFallbackAnswer } from "./parse.js";
export { parseChoiceCard, classifyCardEdit } from "./cards.js";
export { matchFreeAnswer, pickFreeAnswer } from "./free-answer.js";
export type { FreeAnswerPick, FreeAnswerPicks } from "./free-answer.js";
export { buildAnswerSheet, sheetFromFallback, answerDigest, digestKey, freeAnswerHash } from "./sheet.js";
export { gradeChoice } from "./choice.js";
export { buildFreeGradePrompt, escapeDelimiters } from "./prompt.js";
export { FREE_GRADE_JSON_SCHEMA } from "./schema.js";
export { gradeFree, FREE_GRADE_MAX_OUTPUT_TOKENS } from "./free.js";
export { gradeAnswers, applyGrade } from "./grade.js";
export { hintLevelFor } from "./hints.js";
export {
  renderCardResult, renderProgress, renderNotice, renderPassBody, renderParseErrorBody,
  MISSING_KIND_LABELS, CARD_PROBLEM_TEXT, PROGRESS_TEXT,
} from "./render.js";
