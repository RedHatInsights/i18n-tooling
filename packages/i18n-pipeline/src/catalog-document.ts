import { CatalogFormatError } from "./catalog-format-error.js";
import type { AdapterContext, CatalogAdapter } from "./index.js";

/** Parse adapter-specific catalog text, defaulting to JSON for existing adapters. */
export function parseCatalogDocument(
  content: string,
  adapter: CatalogAdapter,
  context: AdapterContext,
): unknown {
  return adapter.parseDocument ? adapter.parseDocument(content, context) : JSON.parse(content);
}

/**
 * Decode a translated target file downloaded from Phrase. The charset is explicit, not guessed:
 * `outputCharset` (a per-config override honoring Phrase's import-setting charset) wins, else the
 * adapter's known {@link CatalogAdapter.phraseExportCharset}, else UTF-8. Only the download path
 * uses this; repository catalogs are always read and written as UTF-8.
 */
export function decodePhraseExport(
  bytes: Uint8Array,
  adapter: CatalogAdapter,
  outputCharset?: string,
): string {
  const charset = outputCharset ?? adapter.phraseExportCharset ?? "utf-8";
  // WHATWG `TextDecoder` maps the "iso-8859-1" label to Windows-1252, which diverges from true
  // ISO-8859-1/Latin-1 across 0x80–0x9F (e.g. byte 0x85 decodes to "…" U+2026 instead of U+0085).
  // Java `.properties` exports are genuine ISO-8859-1, so decode those bytes with Node's "latin1"
  // for an exact 1:1 byte-to-codepoint mapping; keep `TextDecoder` for every other charset.
  if (isLatin1(charset)) {
    return Buffer.from(bytes).toString("latin1");
  }
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    throw new CatalogFormatError(
      `Unsupported Phrase export charset "${charset}" for adapter "${adapter.id}"`,
    );
  }
}

/** Whether a charset label denotes ISO-8859-1/Latin-1, which Node's "latin1" decodes faithfully. */
function isLatin1(charset: string): boolean {
  const normalized = charset
    .trim()
    .toLowerCase()
    .replace(/[\s_-]/g, "");
  return normalized === "iso88591" || normalized === "latin1" || normalized === "l1";
}

/** Decode (via the resolved Phrase export charset) then parse a downloaded catalog. */
export function parsePhraseExport(
  bytes: Uint8Array,
  adapter: CatalogAdapter,
  context: AdapterContext,
  outputCharset?: string,
): unknown {
  return parseCatalogDocument(decodePhraseExport(bytes, adapter, outputCharset), adapter, context);
}

/** Serialize a catalog document, defaulting to formatted JSON for existing adapters. */
export function serializeCatalogDocument(
  document: unknown,
  adapter: CatalogAdapter,
  context: AdapterContext,
): string {
  if (adapter.serializeDocument) {
    const serialized = adapter.serializeDocument(document, context);
    if (typeof serialized !== "string") {
      throw new TypeError(
        `Catalog adapter "${adapter.id}" serializeDocument() must return a string`,
      );
    }
    return serialized;
  }

  const serialized = JSON.stringify(document, null, 2);
  if (serialized === undefined) {
    throw new TypeError(`Catalog adapter "${adapter.id}" did not produce a JSON document`);
  }
  return `${serialized}\n`;
}
