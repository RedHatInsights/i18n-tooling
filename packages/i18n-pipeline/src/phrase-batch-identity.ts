import { createHash } from "node:crypto";
import type { PhraseBatchRecord } from "./phrase-workflow.js";

export const MAX_SUBMISSION_ATTEMPTS = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Identity of one Phrase submission. The source commit is deliberately excluded so that
 * unrelated commits (or re-dispatches) with unchanged source bytes never create a second
 * Phrase job; repository-side mapping (output paths, adapters, completion policy) is also
 * excluded because it does not change what Phrase translates.
 */
export function batchIdentity(
  input: Pick<PhraseBatchRecord, "repository" | "baseRef" | "config">,
  sourceDigest: string,
): Record<string, unknown> {
  const { sourceCatalog } = input.config;
  return {
    repository: input.repository,
    baseRef: input.baseRef,
    sourceDigest,
    projectUid: input.config.projectUid,
    region: input.config.region,
    sourceCatalog: {
      path: sourceCatalog.path,
      filename: sourceCatalog.filename,
      importSettingsUid: sourceCatalog.importSettingsUid,
      useProjectFileImportSettings: sourceCatalog.useProjectFileImportSettings,
    },
    targetLangs: input.config.targetLocales.map((target) => target.phraseLocale).sort(),
  };
}

export function batchKey(identity: Record<string, unknown>, attempt: number): string {
  return createHash("sha256")
    .update(stableJson(attempt ? { ...identity, attempt } : identity))
    .digest("hex");
}
