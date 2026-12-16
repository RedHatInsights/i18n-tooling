/**
 * UTF-8 Java `.properties` codec for the `java-properties` catalog adapter.
 *
 * Quarkus Qute message bundles are authored and loaded as UTF-8, so accented
 * characters are kept literally (no `\\uXXXX` escaping on write) and values carry
 * Qute named placeholders (`{integrationLink}`). This codec only translates between
 * `.properties` text and a flat `{ key: value }` document; Qute syntax validation lives
 * in the adapter that wraps it.
 *
 * The codec refuses input it cannot round-trip through Quarkus' reader without changing
 * the message's meaning rather than silently mangling it: a malformed `\\uXXXX` escape, a
 * value or key that would be split or truncated by continuation handling, and the Qute
 * brace escapes `\\{`/`\\}` — which Java `.properties` and Qute disagree on — are rejected
 * with a {@link CatalogFormatError}.
 */
import { CatalogFormatError } from "./catalog-format-error.js";

/**
 * Collapse physical lines into logical lines: skip blank and comment (`#`/`!`) lines,
 * strip leading whitespace, and join continuation lines (a line ending in an odd number
 * of backslashes continues on the next line).
 */
function splitLogicalLines(content: string): string[] {
  const rawLines = content.split(/\r\n|\r|\n/);
  const logical: string[] = [];
  let buffer: string | null = null;
  for (const line of rawLines) {
    const withoutIndent = line.replace(/^[ \t\f]+/, "");
    if (buffer === null) {
      if (withoutIndent === "" || withoutIndent.startsWith("#") || withoutIndent.startsWith("!")) {
        continue;
      }
      buffer = withoutIndent;
    } else {
      buffer += withoutIndent;
    }
    const trailingBackslashes = (buffer.match(/\\*$/)?.[0] ?? "").length;
    if (trailingBackslashes % 2 === 1) {
      buffer = buffer.slice(0, -1);
    } else {
      logical.push(buffer);
      buffer = null;
    }
  }
  if (buffer !== null) {
    logical.push(buffer);
  }
  return logical;
}

const HEX4 = /^[0-9a-fA-F]{4}$/;

/** Resolve `.properties` escape sequences (`\n`, `\t`, `\uXXXX`, `\:`, ...). */
function unescape(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char !== "\\") {
      out += char;
      continue;
    }
    if (i + 1 >= text.length) {
      throw new CatalogFormatError(
        "java-properties value ends with a dangling backslash; escape it as \\\\",
      );
    }
    const next = text[i + 1];
    i++;
    if (next === "n") {
      out += "\n";
    } else if (next === "t") {
      out += "\t";
    } else if (next === "r") {
      out += "\r";
    } else if (next === "f") {
      out += "\f";
    } else if (next === "{" || next === "}") {
      // Java `.properties` drops the backslash (`\{` -> `{`), but Qute reads `\{` as a
      // literal brace. The two disagree, so neither reading is safe to assume.
      throw new CatalogFormatError(
        `java-properties cannot represent the Qute brace escape "\\${next}"; ` +
          "author braces as plain {name} placeholders or rephrase to avoid a literal brace",
      );
    } else if (next === "u") {
      const hex = text.slice(i + 1, i + 5);
      if (!HEX4.test(hex)) {
        throw new CatalogFormatError(
          `java-properties has a malformed \\u escape "\\u${hex}"; expected four hex digits`,
        );
      }
      out += String.fromCharCode(parseInt(hex, 16));
      i += 4;
    } else {
      out += next;
    }
  }
  return out;
}

/** Split a logical line into `[key, value]`, honouring `=`/`:`/whitespace separators and escapes. */
function splitKeyValue(line: string): [string, string] {
  let index = 0;
  let key = "";
  while (index < line.length) {
    const char = line[index];
    if (char === "\\") {
      key += char + (line[index + 1] ?? "");
      index += 2;
      continue;
    }
    if (char === "=" || char === ":" || char === " " || char === "\t" || char === "\f") {
      break;
    }
    key += char;
    index++;
  }
  while (index < line.length && " \t\f".includes(line[index] ?? "")) {
    index++;
  }
  if (index < line.length && (line[index] === "=" || line[index] === ":")) {
    index++;
    while (index < line.length && " \t\f".includes(line[index] ?? "")) {
      index++;
    }
  }
  return [unescape(key), unescape(line.slice(index))];
}

/** Escape a value for `.properties`: backslashes, control chars, and a leading space. */
function escapeValue(value: string): string {
  if (value.endsWith("\\")) {
    // After escaping, a trailing backslash becomes `\\`, which Quarkus' reader (3.40.2)
    // still consumes as a line continuation, swallowing the next entry. Refuse it.
    throw new CatalogFormatError(
      "java-properties cannot safely represent a value ending in a backslash",
    );
  }
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === "\\") {
      out += "\\\\";
    } else if (char === "\n") {
      out += "\\n";
    } else if (char === "\r") {
      out += "\\r";
    } else if (char === "\t") {
      out += "\\t";
    } else if (char === "\f") {
      out += "\\f";
    } else if (char === " " && i === 0) {
      out += "\\ ";
    } else {
      out += char;
    }
  }
  return out;
}

/** Escape a key for `.properties`: separators, comment markers, control chars, and backslashes. */
function escapeKey(key: string): string {
  let out = "";
  for (const char of key) {
    if (char === "\\") {
      out += "\\\\";
    } else if (char === "\n") {
      out += "\\n";
    } else if (char === "\r") {
      out += "\\r";
    } else if (char === "\t") {
      out += "\\t";
    } else if (char === "\f") {
      out += "\\f";
    } else if (char === " " || char === "=" || char === ":" || char === "#" || char === "!") {
      out += `\\${char}`;
    } else {
      out += char;
    }
  }
  return out;
}

/** Parse `.properties` text into a flat, insertion-ordered `{ key: value }` document. */
export function parseJavaProperties(content: string): Record<string, string> {
  const document: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const line of splitLogicalLines(content)) {
    const [key, value] = splitKeyValue(line);
    if (!key) {
      throw new CatalogFormatError(`java-properties line has an empty key: "${line}"`);
    }
    document[key] = value;
  }
  return document;
}

const MANAGED_HEADER = "# Managed by i18n-tooling (Phrase). Do not edit translations by hand.";

/** Serialize a flat document to `.properties` text with a managed-file header. */
export function serializeJavaProperties(document: Record<string, string>): string {
  const body = Object.entries(document)
    .map(([key, value]) => `${escapeKey(key)}=${escapeValue(value)}`)
    .join("\n");
  return body.length ? `${MANAGED_HEADER}\n${body}\n` : `${MANAGED_HEADER}\n`;
}
