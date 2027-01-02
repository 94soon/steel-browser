import type { DefuddleResponse } from "defuddle";
import { defuddle } from "./defuddle.js";

const MIN_EXTRACTED_WORDS = 50;
const EMPTY_DOCUMENT = "<html></html>";

const BASE_OPTIONS = {
  debug: false,
  separateMarkdown: true,
  useAsync: false,
};

const isThin = (result: DefuddleResponse): boolean =>
  !(result.contentMarkdown ?? "").trim() ||
  (!result.extractorType && result.wordCount < MIN_EXTRACTED_WORDS);

const stripNonContentTags = (html: string): string =>
  html
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript\s*>/gi, " ");

export const getDefuddleContent = async (
  htmlString: string,
  url?: string,
): Promise<DefuddleResponse> => {
  if (!htmlString.trim()) {
    htmlString = EMPTY_DOCUMENT;
  }
  const primary = await defuddle({ html: htmlString, url, options: BASE_OPTIONS });
  if (!isThin(primary)) {
    return primary;
  }

  const fallback = await defuddle({
    html: stripNonContentTags(htmlString),
    url,
    options: {
      ...BASE_OPTIONS,
      contentSelector: "body",
      removeExactSelectors: false,
      removePartialSelectors: false,
      removeLowScoring: false,
      removeContentPatterns: false,
    },
  });
  if (fallback.wordCount <= primary.wordCount) {
    return primary;
  }

  return {
    ...primary,
    content: fallback.content,
    contentMarkdown: fallback.contentMarkdown,
    wordCount: fallback.wordCount,
  };
};
