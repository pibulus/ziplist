/**
 * Response Parser Service
 *
 * Responsible for parsing and sanitizing responses from LLM models
 * Handles various edge cases like markdown code blocks, invalid JSON, etc.
 */

/**
 * Cleans raw response text from code blocks, markdown formatting, etc.
 * @param {string} text - Raw response text from the model
 * @returns {string} Cleaned text with only the useful content
 */
export function cleanResponseText(text) {
  if (!text) return "";

  // Remove any markdown code block markers. Do NOT strip angle-bracket spans:
  // item text like "Email <bob@example.com>" is legitimate JSON content.
  let cleaned = text.replace(/```(json|javascript|js)?/g, "");

  // Remove any trailing or leading whitespace
  cleaned = cleaned.trim();

  return cleaned;
}

/**
 * Attempts to extract a valid JSON object from a potentially malformed response
 * @param {string} text - Raw response text that might contain JSON
 * @returns {object|null} Parsed JSON object or null if parsing failed
 */
export function extractJSON(text) {
  if (!text) return null;

  const cleaned = cleanResponseText(text);

  // First try: Direct JSON parsing
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    console.warn("First JSON parse attempt failed:", e);
  }

  // Second try: Find JSON-like structure within text using regex
  try {
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (jsonMatch && jsonMatch[0]) {
      return JSON.parse(jsonMatch[0]);
    }
  } catch (e) {
    console.warn("Second JSON parse attempt failed:", e);
  }

  // Third try: Fix common JSON syntax errors and try again
  try {
    // Fix missing commas between array items
    let fixedText = cleaned.replace(/"\s*"(?!\s*[,\]])/g, '", "');

    // Fix trailing commas in arrays/objects
    fixedText = fixedText.replace(/,(\s*[\]}])/g, "$1");

    // Try to parse the fixed JSON
    return JSON.parse(fixedText);
  } catch (e) {
    console.warn("Third JSON parse attempt with fixes failed:", e);
  }

  // If all parsing attempts fail, return null
  return null;
}

function looksLikeStructuredResponse(text) {
  const cleaned = cleanResponseText(text);
  if (/^\s*\[/.test(cleaned)) return true;
  return /^\s*\{/.test(cleaned) && /"?(items|complete)"?\s*:/i.test(cleaned);
}

function normalizeParsedItem(item) {
  if (typeof item === "string") return item;

  if (item && typeof item === "object") {
    const text = item.text || item.title || item.name || item.task;
    return typeof text === "string" ? text : "";
  }

  return "";
}

function normalizeParsedArray(value) {
  return Array.isArray(value)
    ? value
        .map(normalizeParsedItem)
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
}

/**
 * Parse items from a model response, with fallbacks for different formats
 * @param {string} responseText - Raw response text from the model
 * @param {object|null} [parsedJSON] - Already parsed JSON, when available
 * @returns {string[]} Array of extracted items
 */
export function parseItemsFromResponse(responseText, parsedJSON = undefined) {
  if (!responseText) return [];

  // Try to extract items from JSON structure first
  const jsonData =
    parsedJSON === undefined ? extractJSON(responseText) : parsedJSON;

  if (Array.isArray(jsonData)) {
    return normalizeParsedArray(jsonData);
  }

  if (jsonData && jsonData.items && Array.isArray(jsonData.items)) {
    return normalizeParsedArray(jsonData.items);
  }

  if (looksLikeStructuredResponse(responseText)) {
    return [];
  }

  // Fallback: If JSON parsing fails, try to extract items line by line
  const lines = responseText
    .split(/\n+/)
    .map((line) => {
      // Clean up each line
      let cleaned = line.trim();

      // Remove common list markers
      cleaned = cleaned
        .replace(/^[-\u2022*+]|\d+[.)]|\[\s*\]|\[\s*x\s*\]/, "")
        .trim();

      // Remove quotes that might be from a json array
      cleaned = cleaned.replace(/^["']|["']$/g, "").trim();
      cleaned = cleaned.replace(/,$/, "").trim();

      return cleaned;
    })
    .filter((line) => line.length > 0)
    .filter((line) => !/^[{}[\],]+$/.test(line))
    .filter((line) => !/^"?(items|complete)"?\s*:/i.test(line));

  return lines;
}

/**
 * Main parser function that handles model responses and extracts useful content
 * @param {string} responseText - Raw response from the model
 * @returns {object} Structured data with parsed items and metadata
 */
export function parseModelResponse(responseText) {
  const jsonData = extractJSON(responseText);
  const items = parseItemsFromResponse(responseText, jsonData);
  const complete = jsonData ? normalizeParsedArray(jsonData.complete) : [];
  const structuredResponse =
    Boolean(jsonData) || looksLikeStructuredResponse(responseText);

  return {
    success: items.length > 0 || complete.length > 0,
    items,
    complete,
    title: normalizeSuggestedTitle(jsonData?.title),
    structuredResponse,
    raw: responseText,
    timestamp: new Date().toISOString(),
  };
}

/**
 * A suggested list name is decoration, not data — anything odd gets dropped
 * rather than cleaned up, because a wrong name on someone's list is worse
 * than no name. Two words, letters and spaces, and never "... List".
 */
export function normalizeSuggestedTitle(value) {
  if (typeof value !== "string") return "";

  const cleaned = value
    .replace(/["'`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s+list$/i, "");

  if (!cleaned) return "";
  if (cleaned.split(" ").length > 2) return "";
  if (cleaned.length > 24) return "";
  if (!/^[\p{L}\p{N} &-]+$/u.test(cleaned)) return "";

  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}
