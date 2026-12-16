/**
 * Qute-aware message helpers used by the `java-properties` adapter and the parity check.
 *
 * Quarkus Qute message bundles are not ICU MessageFormat: `{name}` is a Qute expression,
 * `{#if}`/`{/if}` are sections, `{! ... !}` is a comment, and `\{`/`\}` are literal braces.
 * Parsing these patterns as ICU is wrong in both directions — ICU treats an apostrophe
 * before `{` as a quote (so `L'{link}` loses the placeholder) and accepts ICU-only syntax
 * such as `{count, number}` that Qute cannot render. These helpers therefore inspect the
 * brace structure directly instead of delegating to the ICU parser.
 */

/**
 * Extract the unique Qute placeholders (`{expression}`) from a message pattern, deduplicated
 * and in sorted order, so a source and a translation can be compared for placeholder parity.
 * Escaped braces (`\{`, `\}`) and Qute comments (`{! ... !}`) are ignored; the inner expression
 * text of each placeholder is returned verbatim (translators must not alter it).
 *
 * Deduplication matches the ICU parity path ({@link getIcuArgumentNames}, which collects into a
 * `Set`): parity is about which placeholders appear, not how many times. A translation that
 * repeats or drops a repeated placeholder must not be flagged as a mismatch.
 */
export function extractQutePlaceholders(pattern: string): string[] {
  const placeholders = new Set<string>();
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") {
      i++;
      continue;
    }
    if (char !== "{") {
      continue;
    }
    if (pattern[i + 1] === "!") {
      const end = pattern.indexOf("!}", i + 2);
      if (end === -1) {
        break;
      }
      i = end + 1;
      continue;
    }
    let depth = 1;
    let inner = "";
    let j = i + 1;
    for (; j < pattern.length; j++) {
      const inside = pattern[j];
      if (inside === "\\") {
        inner += inside + (pattern[j + 1] ?? "");
        j++;
        continue;
      }
      if (inside === "{") {
        depth++;
      } else if (inside === "}") {
        depth--;
        if (depth === 0) {
          break;
        }
      }
      inner += inside;
    }
    if (depth !== 0) {
      break;
    }
    placeholders.add(inner);
    i = j;
  }
  return [...placeholders].sort();
}

/**
 * Returns a human-readable problem description when a pattern has unbalanced or unterminated
 * Qute braces, or `undefined` when the brace structure is well formed. This replaces ICU
 * syntax validation for Qute message bundles.
 */
export function quteSyntaxProblem(
  pattern: string,
  messageId: string,
  adapterId: string,
): string | undefined {
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") {
      i++;
      continue;
    }
    if (char === "{") {
      if (pattern[i + 1] === "!") {
        const end = pattern.indexOf("!}", i + 2);
        if (end === -1) {
          return `${adapterId} message "${messageId}" has an unterminated Qute comment ("{!")`;
        }
        i = end + 1;
        continue;
      }
      depth++;
    } else if (char === "}") {
      depth--;
      if (depth < 0) {
        return `${adapterId} message "${messageId}" has an unexpected "}" with no matching "{"`;
      }
    }
  }
  if (depth !== 0) {
    return `${adapterId} message "${messageId}" has an unclosed "{"`;
  }
  return undefined;
}
