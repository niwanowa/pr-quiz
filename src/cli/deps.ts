// A（出題）と B（採点）の本物の関数を、フローの deps（AbDeps）に詰める。
// A/B を値として import するのは、このファイルだけ（src/flows は依存注入で受け取る）。
// 注: 並行実装中は A/B のファイルがまだ無いので、統合まではこのファイルだけ typecheck が通らない。
import type { AbDeps } from "../flows/ab-contract.js";
import { prepareDiff } from "../questions/diff.js";
import { generateQuiz } from "../questions/generate.js";
import { renderCardQuestion, renderFallbackDetails, renderHeaderIntro } from "../questions/render.js";
import { isFallbackAnswer, parseAnswerComment } from "../grade/parse.js";
import { classifyCardEdit, parseChoiceCard } from "../grade/cards.js";
import { matchFreeAnswer, pickFreeAnswer } from "../grade/free-answer.js";
import { answerDigest, buildAnswerSheet, digestKey, freeAnswerHash, sheetFromFallback } from "../grade/sheet.js";
import { applyGrade, gradeAnswers } from "../grade/grade.js";
import { hintLevelFor } from "../grade/hints.js";
import {
  renderCardResult,
  renderNotice,
  renderParseErrorBody,
  renderPassBody,
  renderProgress,
} from "../grade/render.js";

export const abDeps: AbDeps = {
  prepareDiff,
  generateQuiz,
  renderHeaderIntro,
  renderFallbackDetails,
  renderCardQuestion,
  isFallbackAnswer,
  parseAnswerComment,
  parseChoiceCard,
  classifyCardEdit,
  matchFreeAnswer,
  pickFreeAnswer,
  buildAnswerSheet,
  sheetFromFallback,
  answerDigest,
  digestKey,
  freeAnswerHash,
  gradeAnswers,
  applyGrade,
  hintLevelFor,
  renderCardResult,
  renderProgress,
  renderNotice,
  renderPassBody,
  renderParseErrorBody,
};
