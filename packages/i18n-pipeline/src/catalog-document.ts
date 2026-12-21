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
 * Decode a translated target file downloaded from Phrase using the charset Phrase serializes
 * that catalog format in (default UTF-8). Only the download path uses this; repository catalogs
 * are always read and written as UTF-8.
 */
export function decodePhraseExport(bytes: Uint8Array, adapter: CatalogAdapter): string {
  return adapter.decodePhraseExport
    ? adapter.decodePhraseExport(bytes)
    : new TextDecoder().decode(bytes);
}

/** Decode (via the adapter's Phrase export charset) then parse a downloaded catalog. */
export function parsePhraseExport(
  bytes: Uint8Array,
  adapter: CatalogAdapter,
  context: AdapterContext,
): unknown {
  return parseCatalogDocument(decodePhraseExport(bytes, adapter), adapter, context);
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
