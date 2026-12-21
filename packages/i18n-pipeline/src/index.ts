import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseIcuMessage } from "@formatjs/icu-messageformat-parser";
import { resolve as resolveModule } from "import-meta-resolve";
import { CatalogFormatError } from "./catalog-format-error.js";
import { parseJavaProperties, serializeJavaProperties } from "./java-properties.js";
import { OpenApiProblemDetailsAdapter } from "./openapi-problem-details-adapter.js";
import { quteSyntaxProblem } from "./qute.js";
export {
  checkCatalogs,
  getIcuArgumentNames,
  type ArgumentMismatch,
  type CatalogCheckResult,
} from "./catalog-check.js";
export { CatalogFormatError } from "./catalog-format-error.js";
export {
  decodePhraseExport,
  parseCatalogDocument,
  parsePhraseExport,
  serializeCatalogDocument,
} from "./catalog-document.js";
export {
  extractFeoCatalog,
  feoTemplateLocales,
  formatFeoCatalog,
  inlineFeoLocale,
  serializeFeoCatalog,
  type FeoCatalog,
} from "./feo-template.js";
export {
  extractFeoEnvironmentCatalog,
  extractFeoEnvironmentCatalogs,
  inlineFeoEnvironmentLocale,
  type FeoEnvironmentTemplateInput,
} from "./feo-environment.js";
export {
  argumentMismatchHint,
  describeArgumentMismatch,
  lintSourceCatalog,
  lintSourceMessage,
  lintTargetCatalog,
  lintTargetMessage,
  type IcuLintFinding,
  type IcuLintRule,
  type IcuLintSeverity,
} from "./icu-lint.js";
export {
  parseCatalogValidationConfig,
  validateCatalogProject,
  type CatalogDirectory,
  type CatalogFileReference,
  type CatalogValidationCheck,
  type CatalogValidationConfig,
  type CatalogValidationOptions,
  type CatalogValidationResult,
  type FeoTemplateValidation,
  type GeneratedCatalogCheck,
} from "./catalog-validation.js";
export {
  PhraseAsyncRequestError,
  PhraseApiError,
  PhraseAuthError,
  PhraseClient,
  PhraseTransportError,
  phraseEndpoints,
  phraseJobUrl,
  phraseProjectUrl,
  type CreatePhraseJobInput,
  type PhraseAsyncRequest,
  type PhraseAuthMethod,
  type PhraseClientOptions,
  type PhraseJobCreation,
  type PhraseJobPart,
  type PhraseRegion,
  type PhraseServiceAccountCredentials,
} from "./phrase-client.js";
export {
  PhraseBatchStateConflictError,
  PhraseCatalogValidationError,
  PhraseRepositoryError,
  PhraseReviewerOwnedBranchError,
  PhraseWorkflow,
  PhraseWorkflowError,
  type LocaleCompletionPolicy,
  type PhraseBatchPhase,
  type PhraseBatchRecord,
  type PhraseBatchStateStore,
  type PhraseLocalePullRequestCreated,
  type PhraseLocalePullRequestUpdate,
  type PhraseLocalePullRequestUpdateResult,
  type PhraseLocaleRecord,
  type PhraseLocalePhase,
  type PhraseLocalePullRequest,
  type PhrasePullRequestState,
  type PhraseReconcileResult,
  type PhraseSubmitInput,
  type PhraseSubmitOutcome,
  type PhraseTargetLocale,
  type PhraseWorkflowConfig,
  type PhraseWorkflowDependencies,
  type PhraseWorkflowRepository,
  type StoredPhraseBatch,
} from "./phrase-workflow.js";
export {
  parsePhraseTmsConfig,
  resolvePhraseTmsConfig,
  validatePhraseWorkflowConfig,
  type PhraseTmsConfig,
} from "./phrase-config.js";
export { PHRASE_TMS_PRESETS, type PhraseTmsPresetName } from "./phrase-presets.js";
export { extractQutePlaceholders, quteSyntaxProblem } from "./qute.js";
export {
  GitHubPhraseRepository,
  GitHubRepositoryError,
  type GitHubPhraseRepositoryOptions,
} from "./github-phrase-repository.js";

export type CatalogRole = "source" | "target";

/**
 * The placeholder/validation dialect of a catalog's messages. Absent/`"icu"` means Java
 * MessageFormat/ICU parity and lint, which every existing adapter uses. The dialect is fixed by
 * the adapter: `java-properties` is ICU, `qute-properties` is Qute (so parity and lint treat its
 * messages as Qute templates, not ICU). Binding the dialect to the adapter id — rather than a
 * per-side option — makes it impossible to validate the source and target under different dialects.
 */
export type MessageSyntax = "icu" | "qute";

export interface AdapterContext {
  locale: string;
  role: CatalogRole;
  options: Readonly<Record<string, unknown>>;
}

export interface CatalogMessage {
  pattern: string;
  description?: string | Record<string, unknown>;
  metadata: Readonly<Record<string, unknown>>;
}

export interface Catalog {
  locale: string;
  messages: Record<string, CatalogMessage>;
  /** Message dialect for parity and lint; absent means {@link MessageSyntax} `"icu"`. */
  syntax?: MessageSyntax;
}

export interface CatalogAdapter {
  readonly id: string;
  /**
   * Decode a translated target file downloaded from Phrase. Phrase serializes each catalog
   * format in a fixed charset — UTF-8 for JSON, ISO-8859-1 for Java `.properties` — so the
   * download is decoded with that explicit, known charset rather than guessed from byte
   * validity. Guessing is unsound: a lone-accent ISO-8859-1 export can itself be valid UTF-8
   * (e.g. `É` + no-break space is bytes `C9 A0`, which decodes to `ɠ`), so a strict-UTF-8
   * attempt would silently mis-decode it. Defaults to UTF-8 when omitted. Only the Phrase
   * download path uses this; repository catalogs are always read and written as UTF-8.
   */
  decodePhraseExport?(bytes: Uint8Array): string;
  parseDocument?(content: string, context: AdapterContext): unknown;
  serializeDocument?(document: unknown, context: AdapterContext): string;
  read(document: unknown, context: AdapterContext): Catalog;
  write(catalog: Catalog, context: AdapterContext): unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parserErrorLocation(error: unknown): { line: number; column: number } | undefined {
  if (!isRecord(error) || !isRecord(error.location) || !isRecord(error.location.start)) {
    return undefined;
  }
  const { line, column } = error.location.start;
  return typeof line === "number" && typeof column === "number" ? { line, column } : undefined;
}

function readableParserError(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  if (!/^[A-Z][A-Z0-9_]*$/.test(detail)) return detail;
  const words = detail.toLowerCase().replaceAll("_", " ");
  const readable = words.startsWith("expect ") ? `Expected ${words.slice(7)}` : words;
  return `${readable.charAt(0).toUpperCase()}${readable.slice(1)} (${detail})`;
}

function icuSyntaxProblem(
  pattern: string,
  messageId: string,
  adapterId: string,
): string | undefined {
  try {
    parseIcuMessage(pattern);
    return undefined;
  } catch (error) {
    const location = parserErrorLocation(error);
    const locationText = location
      ? ` at pattern line ${location.line}, column ${location.column}`
      : "";
    return (
      `${adapterId} message "${messageId}" has invalid ICU syntax${locationText}: ` +
      readableParserError(error)
    );
  }
}

function assertValidIcuPattern(
  pattern: unknown,
  messageId: string,
  adapterId: string,
): asserts pattern is string {
  if (typeof pattern !== "string") {
    throw new CatalogFormatError(`${adapterId} message "${messageId}" must be a string`);
  }

  const problem = icuSyntaxProblem(pattern, messageId, adapterId);
  if (problem) throw new CatalogFormatError(problem);
}

function throwIcuSyntaxProblems(problems: string[]): void {
  if (problems.length) {
    throw new CatalogFormatError(
      `ICU validation failed:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`,
    );
  }
}

function throwMessageSyntaxProblems(problems: string[], syntax: MessageSyntax): void {
  if (problems.length) {
    const label = syntax === "qute" ? "Qute" : "ICU";
    throw new CatalogFormatError(
      `${label} validation failed:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`,
    );
  }
}

export class FormatJsJsonAdapter implements CatalogAdapter {
  readonly id = "formatjs-json";

  read(document: unknown, context: AdapterContext): Catalog {
    if (!isRecord(document)) {
      throw new CatalogFormatError("FormatJS catalog must be a JSON object");
    }

    const messages = Object.create(null) as Record<string, CatalogMessage>;
    const icuProblems: string[] = [];
    for (const [messageId, rawMessage] of Object.entries(document)) {
      if (!messageId) {
        throw new CatalogFormatError("FormatJS message IDs must be non-empty strings");
      }
      if (context.role === "target") {
        const pattern =
          typeof rawMessage === "string"
            ? rawMessage
            : isRecord(rawMessage) && typeof rawMessage.defaultMessage === "string"
              ? rawMessage.defaultMessage
              : undefined;
        if (pattern === undefined) {
          throw new CatalogFormatError(
            `FormatJS target entry "${messageId}" must be a message string or descriptor`,
          );
        }
        const icuProblem = icuSyntaxProblem(pattern, messageId, this.id);
        if (icuProblem) icuProblems.push(icuProblem);
        messages[messageId] = { pattern, metadata: {} };
        continue;
      }

      if (!isRecord(rawMessage)) {
        throw new CatalogFormatError(
          `FormatJS source entry "${messageId}" must be a descriptor object`,
        );
      }
      if (typeof rawMessage.defaultMessage !== "string") {
        throw new CatalogFormatError(
          `FormatJS source entry "${messageId}" needs a string defaultMessage`,
        );
      }
      const icuProblem = icuSyntaxProblem(rawMessage.defaultMessage, messageId, this.id);
      if (icuProblem) icuProblems.push(icuProblem);

      const description = rawMessage.description;
      if (description !== undefined && typeof description !== "string" && !isRecord(description)) {
        throw new CatalogFormatError(
          `FormatJS source entry "${messageId}" description must be a string or object`,
        );
      }

      const { defaultMessage: pattern, description: _description, ...metadata } = rawMessage;
      messages[messageId] = {
        pattern,
        ...(description === undefined ? {} : { description }),
        metadata,
      };
    }

    throwIcuSyntaxProblems(icuProblems);
    return { locale: context.locale, messages };
  }

  write(catalog: Catalog, context: AdapterContext): unknown {
    if (context.role === "target") {
      return Object.fromEntries(
        Object.entries(catalog.messages).map(([id, message]) => {
          assertValidIcuPattern(message.pattern, id, this.id);
          return [id, message.pattern];
        }),
      );
    }

    return Object.fromEntries(
      Object.entries(catalog.messages).map(([id, message]) => {
        assertValidIcuPattern(message.pattern, id, this.id);
        return [
          id,
          {
            ...message.metadata,
            defaultMessage: message.pattern,
            ...(message.description === undefined ? {} : { description: message.description }),
          },
        ];
      }),
    );
  }
}

export class IcuJsonAdapter implements CatalogAdapter {
  readonly id = "icu-json";

  read(document: unknown, context: AdapterContext): Catalog {
    if (!isRecord(document)) {
      throw new CatalogFormatError("ICU JSON catalog must be a JSON object");
    }

    const messages = Object.create(null) as Record<string, CatalogMessage>;
    const icuProblems: string[] = [];
    for (const [messageId, pattern] of Object.entries(document)) {
      if (!messageId) {
        throw new CatalogFormatError("ICU JSON message IDs must be non-empty strings");
      }
      if (typeof pattern !== "string") {
        throw new CatalogFormatError(`ICU JSON entry "${messageId}" must be a message string`);
      }
      const icuProblem = icuSyntaxProblem(pattern, messageId, this.id);
      if (icuProblem) icuProblems.push(icuProblem);
      messages[messageId] = { pattern, metadata: {} };
    }

    throwIcuSyntaxProblems(icuProblems);
    return { locale: context.locale, messages };
  }

  write(catalog: Catalog): unknown {
    return Object.fromEntries(
      Object.entries(catalog.messages).map(([id, message]) => {
        assertValidIcuPattern(message.pattern, id, this.id);
        return [id, message.pattern];
      }),
    );
  }
}

/**
 * UTF-8 Java `.properties` catalog adapter. The message dialect is fixed at construction and
 * baked into the adapter id, so source and target can never be validated under different dialects:
 * `java-properties` validates/lints as Java MessageFormat/ICU, `qute-properties` as Quarkus Qute.
 */
export class JavaPropertiesAdapter implements CatalogAdapter {
  constructor(
    readonly id: string,
    private readonly syntax: MessageSyntax,
  ) {}

  private syntaxProblem(pattern: string, messageId: string): string | undefined {
    return this.syntax === "qute"
      ? quteSyntaxProblem(pattern, messageId, this.id)
      : icuSyntaxProblem(pattern, messageId, this.id);
  }

  /**
   * Decode a Phrase-exported `.properties` target file. Phrase serializes Java `.properties`
   * as ISO-8859-1 (the format's historical default), so decode the download with that exact
   * charset rather than guessing from UTF-8 validity. Quarkus authors and loads the committed
   * bundles as UTF-8; the serialized output written back to the repository is UTF-8, so the
   * round-trip ends UTF-8 while the Phrase download leg is read as ISO-8859-1.
   */
  decodePhraseExport(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString("latin1");
  }

  parseDocument(content: string): unknown {
    return parseJavaProperties(content);
  }

  serializeDocument(document: unknown): string {
    if (!isRecord(document)) {
      throw new CatalogFormatError(`${this.id} document must be an object of key -> string`);
    }
    const entries = Object.create(null) as Record<string, string>;
    for (const [key, value] of Object.entries(document)) {
      if (typeof value !== "string") {
        throw new CatalogFormatError(`${this.id} entry "${key}" must be a string`);
      }
      entries[key] = value;
    }
    return serializeJavaProperties(entries);
  }

  read(document: unknown, context: AdapterContext): Catalog {
    if (!isRecord(document)) {
      throw new CatalogFormatError(`${this.id} catalog must be an object of key -> string`);
    }

    const messages = Object.create(null) as Record<string, CatalogMessage>;
    const problems: string[] = [];
    for (const [messageId, pattern] of Object.entries(document)) {
      if (!messageId) {
        throw new CatalogFormatError(`${this.id} message IDs must be non-empty strings`);
      }
      if (typeof pattern !== "string") {
        throw new CatalogFormatError(`${this.id} entry "${messageId}" must be a message string`);
      }
      const problem = this.syntaxProblem(pattern, messageId);
      if (problem) problems.push(problem);
      messages[messageId] = { pattern, metadata: {} };
    }

    throwMessageSyntaxProblems(problems, this.syntax);
    return { locale: context.locale, messages, syntax: this.syntax };
  }

  write(catalog: Catalog): unknown {
    const entries = Object.entries(catalog.messages).map(([id, message]): [string, string] => {
      if (typeof message.pattern !== "string") {
        throw new CatalogFormatError(`${this.id} message "${id}" must be a string`);
      }
      return [id, message.pattern];
    });
    const problems = entries
      .map(([id, pattern]) => this.syntaxProblem(pattern, id))
      .filter((problem): problem is string => problem !== undefined);
    throwMessageSyntaxProblems(problems, this.syntax);
    return Object.fromEntries(entries);
  }
}

const builtInCatalogAdapters: readonly CatalogAdapter[] = [
  new FormatJsJsonAdapter(),
  new IcuJsonAdapter(),
  new JavaPropertiesAdapter("java-properties", "icu"),
  new JavaPropertiesAdapter("qute-properties", "qute"),
  new OpenApiProblemDetailsAdapter(),
];

export const BUILT_IN_CATALOG_ADAPTER_IDS: readonly string[] = builtInCatalogAdapters.map(
  (adapter) => adapter.id,
);

export class CatalogAdapterRegistry {
  private readonly adapters = new Map<string, CatalogAdapter>(
    builtInCatalogAdapters.map((adapter) => [adapter.id, adapter]),
  );

  register(adapter: CatalogAdapter): void {
    if (!adapter.id || /\s/.test(adapter.id)) {
      throw new TypeError("Catalog adapter IDs must be non-empty and contain no whitespace");
    }
    if (this.adapters.has(adapter.id)) {
      throw new Error(`Catalog adapter "${adapter.id}" is already registered`);
    }
    this.adapters.set(adapter.id, adapter);
  }

  get(adapterId: string): CatalogAdapter {
    const adapter = this.adapters.get(adapterId);
    if (adapter) return adapter;

    const available = [...this.adapters.keys()].sort().join(", ");
    throw new Error(`Unknown catalog adapter "${adapterId}". Available: ${available}`);
  }
}

export function convertCatalog(
  document: unknown,
  sourceAdapter: CatalogAdapter,
  targetAdapter: CatalogAdapter,
  sourceContext: AdapterContext,
  targetContext: AdapterContext,
): unknown {
  const catalog = sourceAdapter.read(document, sourceContext);
  return targetAdapter.write(catalog, targetContext);
}

export async function createCatalogAdapterRegistry(
  projectRoot = process.cwd(),
): Promise<CatalogAdapterRegistry> {
  const registry = new CatalogAdapterRegistry();
  const manifestPath = resolve(projectRoot, "package.json");
  let manifestContents: string;
  try {
    manifestContents = await readFile(manifestPath, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return registry;
    throw error;
  }
  const manifest: unknown = JSON.parse(manifestContents);
  if (!isRecord(manifest)) {
    throw new TypeError("Project package.json must contain a JSON object");
  }

  if (manifest.i18nTooling === undefined) return registry;
  if (!isRecord(manifest.i18nTooling)) {
    throw new TypeError('package.json "i18nTooling" must be an object');
  }
  const configuredAdapters = manifest.i18nTooling.catalogAdapters;
  if (configuredAdapters === undefined) return registry;
  if (!isRecord(configuredAdapters)) {
    throw new TypeError('package.json "i18nTooling.catalogAdapters" must be an object');
  }

  const manifestUrl = pathToFileURL(manifestPath).href;
  for (const [adapterId, moduleSpecifier] of Object.entries(configuredAdapters)) {
    if (typeof moduleSpecifier !== "string" || !moduleSpecifier.trim()) {
      throw new TypeError(`Module for catalog adapter "${adapterId}" must be a string`);
    }
    let specifier: string;
    if (moduleSpecifier.startsWith(".") || isAbsolute(moduleSpecifier)) {
      specifier = pathToFileURL(resolve(projectRoot, moduleSpecifier)).href;
    } else {
      try {
        specifier = resolveModule(moduleSpecifier, manifestUrl);
      } catch {
        specifier = moduleSpecifier;
      }
    }

    let pluginModule: unknown;
    try {
      pluginModule = await import(specifier);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Could not load catalog adapter "${adapterId}" from "${moduleSpecifier}": ${detail}`,
        { cause: error },
      );
    }

    const adapter = isRecord(pluginModule) ? pluginModule.default : undefined;
    if (
      !isRecord(adapter) ||
      typeof adapter.id !== "string" ||
      typeof adapter.read !== "function" ||
      typeof adapter.write !== "function" ||
      (adapter.parseDocument !== undefined && typeof adapter.parseDocument !== "function") ||
      (adapter.serializeDocument !== undefined && typeof adapter.serializeDocument !== "function")
    ) {
      throw new TypeError(
        `Module for catalog adapter "${adapterId}" must default-export an adapter with id, read(), write(), and optional parseDocument()/serializeDocument()`,
      );
    }
    if (adapter.id !== adapterId) {
      throw new TypeError(
        `Configured catalog adapter ID "${adapterId}" does not match plugin ID "${adapter.id}"`,
      );
    }
    registry.register(adapter as unknown as CatalogAdapter);
  }

  return registry;
}
