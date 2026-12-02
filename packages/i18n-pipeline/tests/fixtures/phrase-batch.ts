import { batchIdentity, batchKey } from "../../src/phrase-batch-identity.js";
import type { PhraseBatchRecord } from "../../src/phrase-workflow.js";

type IdentityFields = Pick<
  PhraseBatchRecord,
  "repository" | "baseRef" | "config" | "sourceDigest" | "attempt"
>;

export function withDerivedKey<T extends IdentityFields>(record: T): T & { key: string } {
  return {
    ...record,
    key: batchKey(batchIdentity(record, record.sourceDigest), record.attempt ?? 0),
  };
}
