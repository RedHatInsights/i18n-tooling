import type { AdapterContext, CatalogAdapter } from "./index.js";

/** Decode raw catalog bytes to text, letting the adapter pick its charset (default UTF-8). */
export function decodeCatalogBytes(bytes: Uint8Array, adapter: CatalogAdapter): string {
  return adapter.decode ? adapter.decode(bytes) : new TextDecoder().decode(bytes);
}

/** Parse adapter-specific catalog text, defaulting to JSON for existing adapters. */
export function parseCatalogDocument(
  content: string,
  adapter: CatalogAdapter,
  context: AdapterContext,
): unknown {
  return adapter.parseDocument ? adapter.parseDocument(content, context) : JSON.parse(content);
}

/** Decode (adapter charset) then parse raw catalog bytes into a document. */
export function parseCatalogBytes(
  bytes: Uint8Array,
  adapter: CatalogAdapter,
  context: AdapterContext,
): unknown {
  return parseCatalogDocument(decodeCatalogBytes(bytes, adapter), adapter, context);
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
