import { suggestFeoLocale } from "./feo-locale.js";
import { batchIdentity, batchKey, MAX_SUBMISSION_ATTEMPTS } from "./phrase-batch-identity.js";
import type { PhraseJobPart } from "./phrase-client.js";
import { validatePhraseWorkflowConfig, validateRepoPath } from "./phrase-config.js";
import type {
  PhraseBatchPhase,
  PhraseBatchRecord,
  PhraseLocalePhase,
  PhraseLocaleRecord,
  PhraseWorkflowConfig,
} from "./phrase-workflow.js";

export class PhraseStateRecordError extends Error {
  constructor(path: string, reason: string) {
    super(`${path}: ${reason}`);
    this.name = "PhraseStateRecordError";
  }
}

export const GITHUB_PULL_REQUEST_ORIGIN = "https://github.com";
export const FULL_GIT_COMMIT_SHA = /^[0-9a-f]{40}$/;

function localeBranchPrefix(batchKey: string): string {
  return `i18n/phrase-${batchKey.slice(0, 16)}-`;
}

function localeBranchSlug(repositoryLocale: string): string {
  return repositoryLocale.replace(/[^A-Za-z0-9._-]+/g, "-");
}

export function localePullRequestBranch(batchKey: string, repositoryLocale: string): string {
  return `${localeBranchPrefix(batchKey)}${localeBranchSlug(repositoryLocale)}`;
}

export function assertGitRef(ref: string): void {
  if (
    !ref.trim() ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.includes("..") ||
    ref.includes("\\") ||
    [" ", "~", "^", ":", "?", "*", "["].some((character) => ref.includes(character)) ||
    ref.includes("@{")
  ) {
    throw new TypeError("Invalid Git ref name");
  }
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PhraseStateRecordError(path, "must be an object");
  }
  return value as Record<string, unknown>;
}

type Check = (value: unknown, path: string) => unknown;
type Fields<T> = { [K in keyof T]-?: Check };

function shape<T>(fields: Fields<T>) {
  return (value: unknown, path: string): T => {
    const record = object(value, path);
    // Project only declared fields for semantic config validation. The decoder returns the original.
    return Object.fromEntries(
      Object.entries<Check>(fields).flatMap(([key, check]) => {
        const present = Object.hasOwn(record, key);
        const checked = check(present ? record[key] : undefined, `${path}.${key}`);
        return present ? [[key, checked]] : [];
      }),
    ) as T;
  };
}

function assertWellFormed(value: unknown, path: string): void {
  if (typeof value === "string" && !value.isWellFormed()) {
    throw new PhraseStateRecordError(path, "must contain well-formed Unicode");
  }
}

function requireValue(description: string, matches: (value: unknown) => boolean): Check {
  return (value, path) => {
    assertWellFormed(value, path);
    if (!matches(value)) throw new PhraseStateRecordError(path, `must be ${description}`);
    return value;
  };
}

const string = requireValue("a string", (value) => typeof value === "string");
const boolean = requireValue("a boolean", (value) => typeof value === "boolean");
const integer = requireValue(
  "a non-negative integer",
  (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
);
const text = requireValue(
  "a non-empty string",
  (value) => typeof value === "string" && !!value.trim(),
);
const pattern = (description: string, expression: RegExp) =>
  requireValue(description, (value) => typeof value === "string" && expression.test(value));
const sha = pattern("a full lowercase 40-hex Git SHA", FULL_GIT_COMMIT_SHA);
const digest = pattern("a 64-hex digest", /^[0-9a-f]{64}$/);
const timestamp = requireValue(
  "a timestamp",
  (value) => typeof value === "string" && Number.isFinite(Date.parse(value)),
);
const oneOf = <T extends string | true>(...values: T[]) =>
  requireValue(values.join(" or "), (value) => values.some((allowed) => value === allowed));
const optional =
  (check: Check): Check =>
  (value, path) =>
    value === undefined ? undefined : check(value, path);
function array<T>(value: unknown, path: string, check: (entry: unknown, path: string) => T): T[] {
  if (!Array.isArray(value)) throw new PhraseStateRecordError(path, "must be an array");
  return Array.from(value, (entry, index) => check(entry, `${path}[${index}]`));
}
const strings: Check = (value, path) => array(value, path, string);
function adapterOptions(value: unknown, path: string): Record<string, unknown> {
  const options = object(value, path);
  // Options are open-ended adapter data. Walk only this decoded field, not unknown extras.
  const objects = new Set<object>([options]);
  for (const entry of objects) {
    for (const [key, child] of Object.entries(entry)) {
      assertWellFormed(key, path);
      assertWellFormed(child, path);
      if (typeof child === "object" && child !== null) objects.add(child);
    }
  }
  return options;
}
const repoPath: Check = (value, path) => {
  text(value, path);
  try {
    validateRepoPath(value as string, path);
  } catch {
    throw new PhraseStateRecordError(path, "must be a repository-relative path without traversal");
  }
  return value;
};
const policy = oneOf("per-locale", "all-locales");
const target = shape<PhraseWorkflowConfig["targetLocales"][number]>({
  phraseLocale: text,
  repositoryLocale: text,
  outputPath: repoPath,
});
const source = shape<PhraseWorkflowConfig["sourceCatalog"]>({
  path: repoPath,
  filename: pattern("a file name, not a path", /^[^\\/]+$/),
  adapter: text,
  locale: text,
  options: optional(adapterOptions),
  importSettingsUid: optional(string),
  useProjectFileImportSettings: optional(boolean),
});
const frontend = shape<NonNullable<PhraseWorkflowConfig["frontendTemplate"]>>({
  path: repoPath,
  generateSourceCatalog: optional(boolean),
});
const completion = shape<PhraseWorkflowConfig["completionPolicy"]>({
  default: policy,
  byLocale: optional((value, path) => {
    for (const entry of Object.values(object(value, path))) {
      policy(entry, path);
    }
    return value;
  }),
});
const configShape = shape<PhraseWorkflowConfig>({
  projectUid: text,
  region: oneOf("eu", "us"),
  sourceCatalog: source,
  targetAdapter: optional(string),
  targetOptions: optional(adapterOptions),
  frontendTemplate: optional(frontend),
  targetLocales: (value, path) => array(value, path, target),
  completionPolicy: completion,
});

function canonicalFeoLocale(id: string): string {
  return suggestFeoLocale(id) ?? id;
}

function decodeConfig(value: unknown, path: string): PhraseWorkflowConfig {
  const config = configShape(value, path);
  try {
    validatePhraseWorkflowConfig({
      ...config,
      // Preserve the stored spelling and its branch; only the validation copy is canonical.
      targetLocales: config.frontendTemplate
        ? config.targetLocales.map((locale) => ({
            ...locale,
            repositoryLocale: canonicalFeoLocale(locale.repositoryLocale),
          }))
        : config.targetLocales,
    });
  } catch {
    // Config validation messages can quote stored values; do not print them in Actions logs.
    throw new PhraseStateRecordError(path, "invalid workflow config");
  }
  return config;
}

export function assertPhraseConfigBinding(
  record: PhraseBatchRecord,
  current: PhraseWorkflowConfig,
  repository: string,
): void {
  const mismatch = (field: string): never => {
    throw new PhraseStateRecordError(field, "does not match the current reconcile config");
  };
  if (record.repository.toLowerCase() !== repository.toLowerCase()) mismatch("repository");
  if (record.config.region !== current.region) mismatch("config.region");
  if (record.config.frontendTemplate?.path !== current.frontendTemplate?.path) {
    mismatch("config.frontendTemplate.path");
  }
  if (
    Boolean(record.config.frontendTemplate?.generateSourceCatalog) !==
    Boolean(current.frontendTemplate?.generateSourceCatalog)
  ) {
    mismatch("config.frontendTemplate.generateSourceCatalog");
  }
  const currentTargets = new Map(
    current.targetLocales.map((target) => [target.phraseLocale, target]),
  );
  const localeId = (id: string) => (current.frontendTemplate ? canonicalFeoLocale(id) : id);
  for (const target of record.config.targetLocales) {
    const configured = currentTargets.get(target.phraseLocale);
    if (!configured)
      throw new PhraseStateRecordError(
        "config.targetLocales",
        "stored Phrase locale is not configured",
      );
    if (configured.outputPath !== target.outputPath) mismatch("config.targetLocales.outputPath");
    if (localeId(configured.repositoryLocale) !== localeId(target.repositoryLocale)) {
      mismatch("config.targetLocales.repositoryLocale");
    }
  }
}

const job = shape<PhraseJobPart>({
  uid: text,
  targetLang: text,
  workflowLevel: integer,
  filename: optional(string),
  dateCreated: optional(string),
  sourceFileUid: optional(string),
  lastWorkflowLevel: optional(integer),
  imported: optional(boolean),
  status: optional(string),
  importStatus: optional(
    shape<NonNullable<PhraseJobPart["importStatus"]>>({
      status: oneOf("RUNNING", "ERROR", "OK"),
      errorMessage: optional((value, path) => (value === null ? null : string(value, path))),
    }),
  ),
});

export function phrasePullRequestNumber(
  url: unknown,
  repository: string,
  origin: string,
): number | undefined {
  if (typeof url !== "string" || !url.startsWith(`${origin}/`)) return;
  const match = /^\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(url.slice(origin.length));
  if (!match || match[1]!.toLowerCase() !== repository.toLowerCase()) return;
  const number = Number(match[2]);
  if (Number.isSafeInteger(number) && number > 0) return number;
}

function localeShape(repository: string, origin: string) {
  return shape<PhraseLocaleRecord>({
    phase: oneOf<PhraseLocalePhase>(
      "pending",
      "exporting",
      "failed",
      "validation-failed",
      "pr-created",
    ),
    validationErrors: optional(strings),
    validationWarnings: optional(strings),
    pullRequestUrl: optional(
      requireValue(
        "a pull request URL in the batch repository",
        (value) => phrasePullRequestNumber(value, repository, origin) !== undefined,
      ),
    ),
    failureReason: optional(string),
    toolingCommitSha: optional(sha),
    toolingCommitShas: optional((value, path) => array(value, path, sha)),
    pendingToolingCommitSha: optional(sha),
    pullRequestBranch: optional(
      pattern("a Phrase tooling branch", /^i18n\/phrase-[a-f0-9]{16}-[A-Za-z0-9._-]+$/),
    ),
    pullRequestBatchKey: optional(digest),
    pullRequestFinalized: optional(boolean),
    pullRequestMerged: optional(boolean),
    pullRequestSupersededNoticePosted: optional(oneOf(true)),
    pullRequestSupersededReviewerCommits: optional(oneOf(true)),
    pullRequestSupersededDivergentIds: optional(strings),
    pullRequestSupersededCheckedAt: optional(timestamp),
    pullRequestBodyDigest: optional(digest),
    pullRequestBodyPending: optional(boolean),
    pullRequestCommentPending: optional(boolean),
    pullRequestAssigneesPending: optional(boolean),
    pullRequestAssignees: optional(strings),
    pullRequestReexportDelegated: optional(boolean),
  });
}

export function decodePhraseBatchRecord(
  value: unknown,
  key: string,
  pullRequestOrigin = GITHUB_PULL_REQUEST_ORIGIN,
): PhraseBatchRecord {
  const record = object(value, "record");
  if (record.schema !== 1) throw new PhraseStateRecordError("schema", "unsupported state schema");
  return decodeV1(record, key, pullRequestOrigin);
}

function decodeV1(record: Record<string, unknown>, key: string, origin: string): PhraseBatchRecord {
  const fields: Omit<Fields<PhraseBatchRecord>, "schema" | "config" | "locales" | "jobs"> = {
    key: (value, path) => {
      digest(value, path);
      if (value !== key) throw new PhraseStateRecordError(path, "does not match the batch key");
    },
    attempt: optional(integer),
    phase: oneOf<PhraseBatchPhase>(
      "creating",
      "unknown",
      "importing",
      "ready",
      "completed",
      "failed",
      "superseded",
      "cancelled",
    ),
    repository: pattern("a GitHub owner/name", /^[\w.-]+\/[\w.-]+$/),
    baseRef: (value, path) => {
      text(value, path);
      try {
        assertGitRef(value as string);
      } catch {
        throw new PhraseStateRecordError(path, "invalid Git ref name");
      }
    },
    sourceCommit: sha,
    sourceDigest: digest,
    createdAt: timestamp,
    warningCount: integer,
    importAsyncRequestId: optional(string),
    failureReason: optional(string),
    voidedEmptySubmission: optional(oneOf(true)),
    retryParentBatchKey: optional(digest),
    retryParentDelegated: optional(boolean),
  };
  // Validate the containers before traversing them.
  const locales = object(record.locales, "locales");
  const config = decodeConfig(record.config, "config");
  for (const [field, check] of Object.entries(fields)) check(record[field], field);
  const batch = record as unknown as PhraseBatchRecord;
  const identity = batchIdentity(batch, batch.sourceDigest);
  const attempt = batch.attempt ?? 0;
  if (key !== batchKey(identity, attempt)) {
    throw new PhraseStateRecordError("key", "does not match the submission identity");
  }
  const knownLocales = new Set(config.targetLocales.map(({ phraseLocale }) => phraseLocale));
  array(record.jobs, "jobs", (value, path) => {
    if (!knownLocales.has(job(value, path).targetLang)) {
      throw new PhraseStateRecordError(`${path}.targetLang`, "is not in config.targetLocales");
    }
  });
  const checkLocale = localeShape(batch.repository, origin);
  let allowedPullRequestBatchKeys: Set<string> | undefined;
  for (const [locale, value] of Object.entries(locales)) {
    if (!knownLocales.has(locale))
      throw new PhraseStateRecordError("locales", "contains an entry not in config.targetLocales");
    const { pullRequestBranch, pullRequestBatchKey } = checkLocale(value, "locales entry");
    if (pullRequestBatchKey !== undefined) {
      if (!allowedPullRequestBatchKeys) {
        // A PR can survive multiple retries. Never hash more attempts than submit can create.
        const attempts = Math.min(attempt + 1, MAX_SUBMISSION_ATTEMPTS);
        allowedPullRequestBatchKeys = new Set(
          Array.from({ length: attempts }, (_, attempt) => batchKey(identity, attempt)),
        );
      }
      if (!allowedPullRequestBatchKeys.has(pullRequestBatchKey)) {
        throw new PhraseStateRecordError(
          "locales entry.pullRequestBatchKey",
          "does not belong to this submission's attempts",
        );
      }
    }
    if (pullRequestBranch !== undefined) {
      const prefix = localeBranchPrefix(pullRequestBatchKey ?? key);
      if (!pullRequestBranch.startsWith(prefix)) {
        throw new PhraseStateRecordError(
          "locales entry.pullRequestBranch",
          "does not match the owning batch",
        );
      }
      const suffix = pullRequestBranch.slice(prefix.length);
      // A rename can leave an old suffix, but that suffix cannot belong to another target.
      if (
        config.targetLocales.some(
          ({ phraseLocale, repositoryLocale }) =>
            phraseLocale !== locale &&
            (suffix.toLowerCase() === localeBranchSlug(repositoryLocale).toLowerCase() ||
              (config.frontendTemplate &&
                canonicalFeoLocale(suffix) === canonicalFeoLocale(repositoryLocale))),
        )
      ) {
        throw new PhraseStateRecordError(
          "locales entry.pullRequestBranch",
          "matches another configured target locale",
        );
      }
    }
  }
  return batch;
}
