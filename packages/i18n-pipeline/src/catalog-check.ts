import {
  parse as parseIcuMessage,
  TYPE,
  type MessageFormatElement,
} from "@formatjs/icu-messageformat-parser";
import type { Catalog, MessageSyntax } from "./index.js";
import { extractQutePlaceholders } from "./qute.js";

export interface ArgumentMismatch {
  id: string;
  source: string[];
  target: string[];
}

export interface CatalogCheckResult {
  missingIds: string[];
  extraIds: string[];
  argumentMismatches: ArgumentMismatch[];
}

function collectArguments(elements: MessageFormatElement[], names: Set<string>): void {
  for (const element of elements) {
    switch (element.type) {
      case TYPE.argument:
      case TYPE.date:
      case TYPE.number:
      case TYPE.time:
      case TYPE.select:
      case TYPE.plural:
        names.add(element.value);
        if (element.type === TYPE.select || element.type === TYPE.plural) {
          for (const option of Object.values(element.options)) {
            collectArguments(option.value, names);
          }
        }
        break;
      case TYPE.tag:
        collectArguments(element.children, names);
        break;
    }
  }
}

export function getIcuArgumentNames(pattern: string, messageId: string, role: string): string[] {
  try {
    const names = new Set<string>();
    collectArguments(parseIcuMessage(pattern), names);
    return [...names].sort();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${role} catalog message "${messageId}" has invalid ICU syntax: ${detail}`, {
      cause: error,
    });
  }
}

/**
 * Collects a message's placeholder/argument names using the catalog's dialect: Qute
 * placeholders for `"qute"` catalogs, ICU arguments otherwise. Qute messages must not be
 * parsed as ICU — the apostrophe-before-brace quoting rule and ICU-only argument syntax
 * would both report false parity results.
 */
function argumentNames(pattern: string, messageId: string, role: string, syntax: MessageSyntax) {
  return syntax === "qute"
    ? extractQutePlaceholders(pattern)
    : getIcuArgumentNames(pattern, messageId, role);
}

export function checkCatalogs(source: Catalog, target: Catalog): CatalogCheckResult {
  const syntax: MessageSyntax = source.syntax ?? target.syntax ?? "icu";
  const sourceIds = Object.keys(source.messages);
  const targetIds = Object.keys(target.messages);
  const targetIdSet = new Set(targetIds);
  const sourceIdSet = new Set(sourceIds);
  const sharedIds = sourceIds.filter((id) => targetIdSet.has(id)).sort();
  const argumentMismatches: ArgumentMismatch[] = [];

  for (const id of sharedIds) {
    const sourceArguments = argumentNames(source.messages[id]!.pattern, id, "Source", syntax);
    const targetArguments = argumentNames(target.messages[id]!.pattern, id, "Target", syntax);
    if (
      sourceArguments.length !== targetArguments.length ||
      sourceArguments.some((name, index) => name !== targetArguments[index])
    ) {
      argumentMismatches.push({ id, source: sourceArguments, target: targetArguments });
    }
  }

  return {
    missingIds: sourceIds.filter((id) => !targetIdSet.has(id)).sort(),
    extraIds: targetIds.filter((id) => !sourceIdSet.has(id)).sort(),
    argumentMismatches,
  };
}
