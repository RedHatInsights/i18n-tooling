import { spawn } from "node:child_process";
import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { basename, isAbsolute, posix, resolve } from "node:path";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { checkCatalogs } from "./catalog-check.js";
import { parseCatalogDocument } from "./catalog-document.js";
import {
  FEC_UTILITIES_PACKAGE,
  fecSchemaAcceptsLocales,
  readInstalledFecSchema,
} from "./feo-fec-schema.js";
import {
  FEO_MAX_LOCALES,
  assertFeoLocaleId,
  overlongFeoTranslationsWarning,
} from "./feo-locale.js";
import {
  extractFeoCatalog,
  feoTemplateLocales,
  inlineFeoLocale,
  serializeFeoCatalog,
  type FeoCatalog,
} from "./feo-template.js";
import { describeArgumentMismatch, lintSourceCatalog, lintTargetCatalog } from "./icu-lint.js";
import { parsePhraseTmsConfig, targetAdapterId } from "./phrase-config.js";
import type {
  AdapterContext,
  Catalog,
  CatalogAdapter,
  CatalogAdapterRegistry,
  CatalogRole,
} from "./index.js";

const OUTPUT_PLACEHOLDER = "{output}";
const DEFAULT_CATALOG_EXTENSION = ".json";
/** ANSI escape sequences (color codes); generators emit them when CI forces color. */
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

function stderrWarningLines(stderr: string): string[] {
  return (stderr.replace(ANSI_ESCAPE, "").match(/^.*\[WARN\].*$/gm) ?? []).map((line) =>
    line.trim(),
  );
}
/** Where onboarding writes Phrase configs; `validate-ci` discovers its config in the same places. */
const PHRASE_CONFIG_DIRECTORIES = ["i18n", ".github/i18n"];

export interface CatalogFileReference {
  path: string;
  adapter: string;
  locale: string;
  options?: Record<string, unknown>;
}

export interface CatalogValidationCheck {
  source: CatalogFileReference;
  targets: CatalogFileReference[];
}

export interface FeoTemplateValidation {
  template: string;
  source: string;
  locales: Record<string, string>;
}

/**
 * A checked-in file that must match fresh generator output. With an adapter, both files are
 * parsed as catalogs; without one, both are compared as plain JSON (for runtime aggregates).
 */
export interface GeneratedCatalogCheck {
  path: string;
  adapter?: string;
  locale?: string;
  role?: CatalogRole;
  options?: Record<string, unknown>;
  command: string;
  args: string[];
  updateCommand?: string;
  /** How a stale file is reported; defaults to "error". */
  severity?: "error" | "warning";
  /**
   * Fail when the generator prints `[WARN]` lines to stderr even though it exits 0.
   * Extractors such as `@formatjs/cli` report duplicate message ids and non-literal
   * `defaultMessage` values as warnings; both silently drop or merge catalog entries,
   * so a green generator run can still have produced a broken catalog.
   */
  strictStderrWarnings?: boolean;
}

/** A directory whose catalog files must all be declared by the validation plan. */
export interface CatalogDirectory {
  path: string;
  extension: string;
}

export interface CatalogValidationConfig {
  version: 1;
  /**
   * Repository-relative Phrase TMS config whose source and target locales become a check. Its
   * targets may lag behind the source by whole messages until delivery; shared messages must
   * still match.
   */
  tmsConfig?: string;
  checks: CatalogValidationCheck[];
  generated: GeneratedCatalogCheck[];
  catalogDirectories: CatalogDirectory[];
  /** Built-in FEO extraction and locale inlining checks. */
  feo?: FeoTemplateValidation[];
  /** Optional source-code lint settings used by `validate-ci`; `validate-project` ignores them. */
  sourceLint?: SourceLintConfig;
}

export interface SourceLintConfig {
  files?: string[];
  /** Glob patterns excluded from source lint; applied as ESLint global ignores. */
  ignores?: string[];
  catalog?: string;
}

export interface CatalogValidationOptions {
  /** Base checkout used to detect removals from TMS-delivered targets. */
  baseRoot?: string;
}

export interface CatalogValidationResult {
  problems: string[];
  /** Lint findings that do not fail validation; see {@link lintSourceCatalog}. */
  warnings: string[];
  sourceCount: number;
  targetCount: number;
  generatedCount: number;
  /** TMS targets that are missing, empty or behind their source until the next delivery. */
  pendingTargetCount: number;
  /**
   * One line per translation not delivered yet (an FEO locale, or a missing, empty or lagging
   * TMS target). Expected before delivery, so they are reported apart from warnings.
   */
  pending: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordValue(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${label} must be a JSON object`);
  return value;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${label} is required`);
  return value;
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: string[], label: string): void {
  const unknownKey = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknownKey) throw new TypeError(`${label} has unknown property "${unknownKey}"`);
}

function validateRepoPath(path: string, label: string): void {
  const segments = path.split("/");
  if (
    !path.trim() ||
    isAbsolute(path) ||
    /^[A-Za-z]:/.test(path) ||
    path.startsWith("~/") ||
    path.includes("\\") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new TypeError(`${label} must be a repository-relative path without parent traversal`);
  }
}

function parseCatalogReference(value: unknown, label: string): CatalogFileReference {
  const reference = recordValue(value, label);
  rejectUnknownKeys(reference, ["path", "adapter", "locale", "options"], label);
  const path = requiredString(reference.path, `${label}.path`);
  validateRepoPath(path, `${label}.path`);
  const adapter = requiredString(reference.adapter, `${label}.adapter`);
  const locale = requiredString(reference.locale, `${label}.locale`);
  let options: Record<string, unknown> | undefined;
  if (reference.options !== undefined) {
    if (!isRecord(reference.options)) throw new TypeError(`${label}.options must be a JSON object`);
    options = reference.options;
  }
  return { path, adapter, locale, ...(options ? { options } : {}) };
}

function parseGeneratedCheck(value: unknown, label: string): GeneratedCatalogCheck {
  const entry = recordValue(value, label);
  rejectUnknownKeys(
    entry,
    [
      "path",
      "adapter",
      "locale",
      "options",
      "role",
      "command",
      "args",
      "updateCommand",
      "severity",
      "strictStderrWarnings",
    ],
    label,
  );
  const command = requiredString(entry.command, `${label}.command`);
  if (!Array.isArray(entry.args) || entry.args.some((argument) => typeof argument !== "string")) {
    throw new TypeError(`${label}.args must be an array of strings`);
  }
  const args = entry.args as string[];
  if (!args.some((argument) => argument.includes(OUTPUT_PLACEHOLDER))) {
    throw new TypeError(`${label}.args must include the ${OUTPUT_PLACEHOLDER} placeholder`);
  }
  let updateCommand: string | undefined;
  if (entry.updateCommand !== undefined) {
    updateCommand = requiredString(entry.updateCommand, `${label}.updateCommand`);
  }
  if (entry.severity !== undefined && entry.severity !== "error" && entry.severity !== "warning") {
    throw new TypeError(`${label}.severity must be "error" or "warning"`);
  }
  const severity = entry.severity as GeneratedCatalogCheck["severity"];
  const strictStderrWarnings = entry.strictStderrWarnings;
  if (strictStderrWarnings !== undefined && typeof strictStderrWarnings !== "boolean") {
    throw new TypeError(`${label}.strictStderrWarnings must be a boolean`);
  }
  const generator = {
    command,
    args,
    ...(updateCommand ? { updateCommand } : {}),
    ...(severity ? { severity } : {}),
    ...(strictStderrWarnings ? { strictStderrWarnings: true } : {}),
  };

  if (entry.adapter === undefined) {
    const catalogKey = ["locale", "role", "options"].find((key) => entry[key] !== undefined);
    if (catalogKey) throw new TypeError(`${label}.${catalogKey} requires an adapter`);
    const path = requiredString(entry.path, `${label}.path`);
    validateRepoPath(path, `${label}.path`);
    return { path, ...generator };
  }

  const reference = parseCatalogReference(
    {
      path: entry.path,
      adapter: entry.adapter,
      locale: entry.locale,
      ...(entry.options === undefined ? {} : { options: entry.options }),
    },
    label,
  );
  if (entry.role !== "source" && entry.role !== "target") {
    throw new TypeError(`${label}.role must be "source" or "target"`);
  }
  return { ...reference, role: entry.role, ...generator };
}

function parseCatalogDirectory(value: unknown, label: string): CatalogDirectory {
  const entry = recordValue(value, label);
  rejectUnknownKeys(entry, ["path", "extension"], label);
  const path = requiredString(entry.path, `${label}.path`);
  validateRepoPath(path, `${label}.path`);
  let extension = DEFAULT_CATALOG_EXTENSION;
  if (entry.extension !== undefined) {
    extension = requiredString(entry.extension, `${label}.extension`);
    if (!/^\.[^/\\]+$/.test(extension)) {
      throw new TypeError(`${label}.extension must start with "." and contain no path separator`);
    }
  }
  return { path, extension };
}

function parseSourceLintConfig(value: unknown): SourceLintConfig {
  const sourceLint = recordValue(value, 'Catalog validation config "sourceLint"');
  const label = 'Catalog validation config "sourceLint"';
  rejectUnknownKeys(sourceLint, ["files", "ignores", "catalog"], label);

  let files: string[] | undefined;
  if (sourceLint.files !== undefined) {
    if (!Array.isArray(sourceLint.files)) {
      throw new TypeError(`${label}.files must be an array`);
    }
    files = sourceLint.files.map((value, index) => {
      const path = requiredString(value, `${label}.files[${index}]`);
      validateRepoPath(path, `${label}.files[${index}]`);
      return path;
    });
  }

  let ignores: string[] | undefined;
  if (sourceLint.ignores !== undefined) {
    if (!Array.isArray(sourceLint.ignores)) {
      throw new TypeError(`${label}.ignores must be an array`);
    }
    ignores = sourceLint.ignores.map((value, index) => {
      const patternLabel = `${label}.ignores[${index}]`;
      const pattern = requiredString(value, patternLabel);
      if (pattern.startsWith("!")) {
        throw new TypeError(
          `${patternLabel} must be a positive pattern; negations are not supported`,
        );
      }
      validateRepoPath(pattern, patternLabel);
      return pattern;
    });
  }

  let catalog: string | undefined;
  if (sourceLint.catalog !== undefined) {
    catalog = requiredString(sourceLint.catalog, `${label}.catalog`);
    validateRepoPath(catalog, `${label}.catalog`);
  }

  return {
    ...(files === undefined ? {} : { files }),
    ...(ignores === undefined ? {} : { ignores }),
    ...(catalog ? { catalog } : {}),
  };
}

function parseFeoTemplateValidation(value: unknown, index: number): FeoTemplateValidation {
  const label = `Catalog validation config "feo[${index}]"`;
  const entry = recordValue(value, label);
  rejectUnknownKeys(entry, ["template", "source", "locales"], label);

  const template = requiredString(entry.template, `${label}.template`);
  validateRepoPath(template, `${label}.template`);
  const source = requiredString(entry.source, `${label}.source`);
  validateRepoPath(source, `${label}.source`);
  const localeEntries = recordValue(entry.locales, `${label}.locales`);
  if (Object.keys(localeEntries).length > FEO_MAX_LOCALES) {
    throw new TypeError(
      `${label}.locales lists ${Object.keys(localeEntries).length} locales; a Frontend holds at ` +
        `most ${FEO_MAX_LOCALES}`,
    );
  }
  const locales = Object.fromEntries(
    Object.entries(localeEntries).map(([locale, value]) => {
      const localeLabel = `${label}.locales[${JSON.stringify(locale)}]`;
      assertFeoLocaleId(locale, `${label}.locales key`);
      const path = requiredString(value, localeLabel);
      validateRepoPath(path, localeLabel);
      return [locale, path] as const;
    }),
  );

  return { template, source, locales };
}

function optionalArray(value: unknown, label: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  return value;
}

/** Parses and strictly validates the consumer-owned catalog-validation JSON config. */
export function parseCatalogValidationConfig(value: unknown): CatalogValidationConfig {
  const root = recordValue(value, "Catalog validation config");
  rejectUnknownKeys(
    root,
    ["version", "tmsConfig", "checks", "generated", "catalogDirectories", "feo", "sourceLint"],
    "Catalog validation config",
  );
  if (root.version !== 1) throw new TypeError('Catalog validation config "version" must be 1');

  let tmsConfig: string | undefined;
  if (root.tmsConfig !== undefined) {
    tmsConfig = requiredString(root.tmsConfig, 'Catalog validation config "tmsConfig"');
    validateRepoPath(tmsConfig, 'Catalog validation config "tmsConfig"');
  }

  if (!Array.isArray(root.checks)) {
    throw new TypeError('Catalog validation config "checks" must be an array');
  }
  const checks = root.checks.map((value, index) => {
    const label = `Catalog validation config "checks[${index}]"`;
    const check = recordValue(value, label);
    rejectUnknownKeys(check, ["source", "targets"], label);
    if (!Array.isArray(check.targets)) throw new TypeError(`${label}.targets must be an array`);
    return {
      source: parseCatalogReference(check.source, `${label}.source`),
      targets: check.targets.map((target, targetIndex) =>
        parseCatalogReference(target, `${label}.targets[${targetIndex}]`),
      ),
    };
  });

  const generated = optionalArray(root.generated, 'Catalog validation config "generated"').map(
    (value, index) => parseGeneratedCheck(value, `Catalog validation config "generated[${index}]"`),
  );
  const catalogDirectories = optionalArray(
    root.catalogDirectories,
    'Catalog validation config "catalogDirectories"',
  ).map((value, index) =>
    parseCatalogDirectory(value, `Catalog validation config "catalogDirectories[${index}]"`),
  );
  const feo =
    root.feo === undefined
      ? undefined
      : optionalArray(root.feo, 'Catalog validation config "feo"').map((value, index) =>
          parseFeoTemplateValidation(value, index),
        );
  const sourceLint =
    root.sourceLint === undefined ? undefined : parseSourceLintConfig(root.sourceLint);

  if (!tmsConfig && !checks.length && !generated.length && !feo?.length) {
    throw new TypeError(
      'Catalog validation config needs "tmsConfig" or at least one "checks", "generated", or "feo" entry',
    );
  }
  return {
    version: 1,
    ...(tmsConfig ? { tmsConfig } : {}),
    checks,
    generated,
    catalogDirectories,
    ...(feo === undefined ? {} : { feo }),
    ...(sourceLint === undefined ? {} : { sourceLint }),
  };
}

interface LoadedCatalog {
  document: unknown;
  catalog: Catalog;
}

interface PlannedTarget extends CatalogFileReference {
  /**
   * Written by asynchronous TMS delivery, so it may be missing, empty or behind the source.
   * Messages on both sides are still compared; IDs on one side only are pending, not errors.
   */
  tmsDelivered?: boolean;
}

interface PlannedCheck {
  source: CatalogFileReference;
  targets: PlannedTarget[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasCauseCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    error.cause instanceof Error &&
    "code" in error.cause &&
    error.cause.code === code
  );
}

function contextFor(
  locale: string,
  role: CatalogRole,
  options: Record<string, unknown> | undefined,
): AdapterContext {
  return { locale, role, options: options ?? {} };
}

async function readProjectFile(projectRoot: string, path: string, label: string): Promise<string> {
  try {
    return await readFile(resolve(projectRoot, path), "utf8");
  } catch (error) {
    throw new Error(`${label} "${path}" could not be read: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

async function readProjectFileBytes(
  projectRoot: string,
  path: string,
  label: string,
): Promise<Buffer> {
  try {
    return await readFile(resolve(projectRoot, path));
  } catch (error) {
    throw new Error(`${label} "${path}" could not be read: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function loadCatalogFile(
  projectRoot: string,
  path: string,
  label: string,
  adapter: CatalogAdapter,
  context: AdapterContext,
): Promise<LoadedCatalog> {
  const content = await readProjectFile(projectRoot, path, label);

  let document: unknown;
  try {
    document = parseCatalogDocument(content, adapter, context);
  } catch (error) {
    const format = adapter.parseDocument ? `adapter "${adapter.id}"` : "JSON";
    throw new Error(`${label} "${path}" is not valid ${format}: ${errorMessage(error)}`, {
      cause: error,
    });
  }

  try {
    return { document, catalog: adapter.read(document, context) };
  } catch (error) {
    throw new Error(`${label} "${path}" failed adapter validation: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

async function loadTargetWithBase(
  projectRoot: string,
  targetReference: PlannedTarget,
  registry: Pick<CatalogAdapterRegistry, "get">,
  baseRoot: string | undefined,
  problems: string[],
): Promise<{ baseTarget?: Catalog; target?: LoadedCatalog }> {
  const { path, tmsDelivered } = targetReference;
  const targetBaseRoot = tmsDelivered ? baseRoot : undefined;
  const targetMissing = tmsDelivered && !(await fileExists(resolve(projectRoot, path)));
  if (targetMissing && !targetBaseRoot) return {};

  const adapter = registry.get(targetReference.adapter);
  const context = contextFor(targetReference.locale, "target", targetReference.options);
  let baseTarget: Catalog | undefined;
  if (targetBaseRoot) {
    try {
      const base = await loadCatalogFile(
        targetBaseRoot,
        resolve(targetBaseRoot, path),
        "Base target catalog",
        adapter,
        context,
      );
      baseTarget = base.catalog;
    } catch (error) {
      if (!hasCauseCode(error, "ENOENT") && !hasCauseCode(error, "ENOTDIR")) {
        problems.push(errorMessage(error));
      }
    }
  }
  const target = targetMissing
    ? undefined
    : await loadCatalogFile(projectRoot, path, "Target catalog", adapter, context);
  return { baseTarget, target };
}

async function loadJsonFile(projectRoot: string, path: string, label: string): Promise<unknown> {
  const content = await readProjectFile(projectRoot, path, label);
  try {
    return JSON.parse(content) as unknown;
  } catch (error) {
    throw new Error(`${label} "${path}" is not valid JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

/** Turns the TMS source catalog and target locale mapping into one catalog check. */
async function loadTmsCheck(projectRoot: string, path: string): Promise<PlannedCheck> {
  const content = await readProjectFile(projectRoot, path, "TMS config");
  let workflow;
  try {
    workflow = parsePhraseTmsConfig(JSON.parse(content) as unknown).workflow;
  } catch (error) {
    throw new Error(`TMS config "${path}" is invalid: ${errorMessage(error)}`, { cause: error });
  }
  const { sourceCatalog } = workflow;
  return {
    source: {
      path: sourceCatalog.path,
      adapter: sourceCatalog.adapter,
      locale: sourceCatalog.locale,
      ...(sourceCatalog.options ? { options: sourceCatalog.options } : {}),
    },
    targets: workflow.targetLocales.map((target) => ({
      path: target.outputPath,
      adapter: targetAdapterId(workflow),
      locale: target.repositoryLocale,
      ...(workflow.targetOptions ? { options: workflow.targetOptions } : {}),
      tmsDelivered: true,
    })),
  };
}

function runGenerator(
  command: string,
  args: string[],
  cwd: string,
  captureStderr = false,
): Promise<string | undefined> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["inherit", "inherit", captureStderr ? "pipe" : "inherit"],
    });
    let stderr = "";
    if (captureStderr && child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
        process.stderr.write(chunk);
      });
    }
    child.once("error", (error) => {
      rejectPromise(
        new Error(`Could not start catalog generator "${command}": ${error.message}`, {
          cause: error,
        }),
      );
    });
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolvePromise(captureStderr ? stderr : undefined);
      } else {
        const status = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
        rejectPromise(new Error(`Catalog generator "${command}" failed with ${status}`));
      }
    });
  });
}

/** Returns sorted IDs delivered at base, still in the source, and missing from the target. */
export function removedDeliveredIds(
  base: Catalog,
  source: Catalog,
  target: Catalog | undefined,
): Set<string> {
  return new Set(
    Object.keys(base.messages)
      .filter(
        (id) =>
          Object.hasOwn(source.messages, id) && (!target || !Object.hasOwn(target.messages, id)),
      )
      .sort(),
  );
}

interface CatalogComparison {
  problems: string[];
  /** Set when a TMS-delivered target has IDs on one side only. */
  pending?: string;
}

/**
 * Compares a target with its source. Every target must match the source's arguments for each
 * message both define. A TMS-delivered target may lag behind the source by whole messages: new
 * source IDs wait for translation and retired target IDs disappear on the next delivery, so
 * neither blocks a source change. Removals detected against the base are errors, not lag.
 * An explicit target must also have exactly the source's IDs.
 */
function compareCatalogs(
  source: Catalog,
  target: Catalog,
  sourcePath: string,
  targetReference: PlannedTarget,
  removedIds?: ReadonlySet<string>,
): CatalogComparison {
  const result = checkCatalogs(source, target);
  const prefix = `Catalog check ${sourcePath} -> ${targetReference.path}: `;
  const { tmsDelivered } = targetReference;
  const problems: string[] = [];
  if (!tmsDelivered && result.missingIds.length)
    problems.push(`${prefix}missing from target: ${result.missingIds.join(", ")}`);
  if (!tmsDelivered && result.extraIds.length)
    problems.push(`${prefix}extra in target: ${result.extraIds.join(", ")}`);
  for (const mismatch of result.argumentMismatches) {
    problems.push(
      `${prefix}argument mismatch for ` +
        describeArgumentMismatch(source.messages[mismatch.id]!.pattern, mismatch) +
        // A delivered translation keeps its arguments until TMS translates the changed message.
        (tmsDelivered
          ? "; a translated message must keep its arguments, so give the changed message a new ID"
          : ""),
    );
  }
  const untranslated = removedIds
    ? result.missingIds.filter((id) => !removedIds.has(id))
    : result.missingIds;
  const lag = [
    ...(untranslated.length ? [`untranslated: ${untranslated.join(", ")}`] : []),
    ...(result.extraIds.length ? [`retired: ${result.extraIds.join(", ")}`] : []),
  ];
  if (!tmsDelivered || !lag.length) return { problems };
  return {
    problems,
    pending:
      `TMS target "${targetReference.path}" is behind its source until the next delivery; ` +
      `${lag.join("; ")}.`,
  };
}

async function checkGeneratedCatalog(
  projectRoot: string,
  entry: GeneratedCatalogCheck,
  registry: Pick<CatalogAdapterRegistry, "get">,
): Promise<{ upToDate: boolean; stderrWarnings: string[] }> {
  const temporaryDirectory = await mkdtemp(resolve(tmpdir(), "i18n-pipeline-"));
  const outputName = basename(entry.path);
  const outputPath = resolve(temporaryDirectory, outputName);
  try {
    const args = entry.args.map((argument) => argument.replaceAll(OUTPUT_PLACEHOLDER, outputPath));
    const stderr = await runGenerator(entry.command, args, projectRoot, true);
    const stderrWarnings = entry.strictStderrWarnings && stderr ? stderrWarningLines(stderr) : [];
    if (!entry.adapter) {
      const [checkedIn, generated] = await Promise.all([
        loadJsonFile(projectRoot, entry.path, "Checked-in generated file"),
        loadJsonFile(temporaryDirectory, outputName, "Generated output"),
      ]);
      return { upToDate: isDeepStrictEqual(checkedIn, generated), stderrWarnings };
    }
    const adapter = registry.get(entry.adapter);
    const context = contextFor(entry.locale ?? "und", entry.role ?? "source", entry.options);
    const [checkedIn, generated] = await Promise.all([
      loadCatalogFile(projectRoot, entry.path, "Checked-in generated catalog", adapter, context),
      loadCatalogFile(temporaryDirectory, outputName, "Generated output", adapter, context),
    ]);
    return {
      upToDate: isDeepStrictEqual(checkedIn.document, generated.document),
      stderrWarnings,
    };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function undeclaredCatalogProblems(
  projectRoot: string,
  directories: CatalogDirectory[],
  declaredPaths: Set<string>,
): Promise<string[]> {
  const problems: string[] = [];
  for (const directory of directories) {
    let names: string[];
    try {
      names = (await readdir(resolve(projectRoot, directory.path), { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith(directory.extension))
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      problems.push(
        `Catalog directory "${directory.path}" could not be read: ${errorMessage(error)}`,
      );
      continue;
    }
    for (const name of names) {
      const path = `${directory.path}/${name}`;
      if (!declaredPaths.has(path)) {
        problems.push(
          `Catalog "${path}" is not declared by the validation plan. ` +
            "Add it to the TMS target locales or the validation config, or remove it.",
        );
      }
    }
  }
  return problems;
}

function shellArgument(value: string): string {
  if (/^[A-Za-z0-9_./-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function feoExtractCommand(entry: FeoTemplateValidation): string {
  return (
    `i18n-pipeline feo extract --template ${shellArgument(entry.template)} ` +
    `--output ${shellArgument(entry.source)}`
  );
}

function feoInlineCommand(entry: FeoTemplateValidation, locale: string, path: string): string {
  return (
    `i18n-pipeline feo inline --template ${shellArgument(entry.template)} ` +
    `--source ${shellArgument(entry.source)} --target ${shellArgument(path)} ` +
    `--locale ${locale}`
  );
}

function feoSourceProblem(entry: FeoTemplateValidation, detail: string): string {
  return (
    `FEO source catalog "${entry.source}" for template "${entry.template}" could not be ` +
    `checked: ${detail}. Run \`${feoExtractCommand(entry)}\` to update it.`
  );
}

function feoLocaleProblem(
  entry: FeoTemplateValidation,
  locale: string,
  path: string,
  detail: string,
  englishDrift: boolean,
): string {
  const fix = englishDrift
    ? `Fix the locale file, then run \`${feoExtractCommand(entry)}\` followed by ` +
      `\`${feoInlineCommand(entry, locale, path)}\` to update the source and template.`
    : `Fix the locale file, then run \`${feoInlineCommand(entry, locale, path)}\` to update the template.`;
  return (
    `FEO locale "${locale}" in "${path}" could not be checked against ` +
    `template "${entry.template}" and source catalog "${entry.source}": ${detail}. ${fix}`
  );
}

/**
 * Maps each Frontend template a Phrase config writes `spec.locales` into to that config's path.
 * Phrase configs are found by the `phrase-tms*.json` naming convention, since the FEO Phrase config
 * is registered with the i18n hub rather than referenced by this config. They are looked for next to
 * `tmsConfig`, or, in a repository with no app catalog and so no `tmsConfig`, in the conventional
 * config directories.
 */
async function phraseFrontendTemplates(
  projectRoot: string,
  tmsConfig: string | undefined,
): Promise<Map<string, string>> {
  const templates = new Map<string, string>();
  const directories = tmsConfig ? [posix.dirname(tmsConfig)] : PHRASE_CONFIG_DIRECTORIES;
  for (const directory of directories) {
    await addPhraseFrontendTemplates(projectRoot, directory, templates);
  }
  return templates;
}

async function addPhraseFrontendTemplates(
  projectRoot: string,
  directory: string,
  templates: Map<string, string>,
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(resolve(projectRoot, directory));
  } catch {
    return;
  }
  for (const name of names.filter((file) => /^phrase-tms.*\.json$/.test(file)).sort()) {
    const path = directory === "." ? name : `${directory}/${name}`;
    try {
      const value = JSON.parse(await readFile(resolve(projectRoot, path), "utf8")) as unknown;
      const template =
        isRecord(value) && isRecord(value.frontendTemplate)
          ? value.frontendTemplate.path
          : undefined;
      if (typeof template === "string" && !templates.has(template)) templates.set(template, path);
    } catch {
      // An unreadable Phrase config is reported by the checks that load it.
    }
  }
}

/**
 * Checks that the consumer's FEC schema accepts `spec.locales`. `localizedBy` names why the
 * template gets `spec.locales`; without it, the template is not localized yet, a rejecting schema
 * is only a warning, and a check that cannot run is not reported.
 */
async function checkFecLocalesSupport(
  projectRoot: string,
  entry: FeoTemplateValidation,
  localizedBy: string | undefined,
  warnings: string[],
): Promise<string[]> {
  const skipped = (detail: string) => {
    if (!localizedBy) return;
    warnings.push(
      `FEC schema support for spec.locales in "${entry.template}" was not checked: ${detail}.`,
    );
  };
  let installed;
  try {
    installed = await readInstalledFecSchema(projectRoot);
  } catch (error) {
    skipped(`${FEC_UTILITIES_PACKAGE} could not be read (${errorMessage(error)})`);
    return [];
  }
  if (!installed) {
    skipped(
      `${FEC_UTILITIES_PACKAGE} is not installed; install the repository's dependencies ` +
        "from its lockfile (for npm, `npm ci`) to check it",
    );
    return [];
  }
  let accepted: boolean;
  try {
    accepted = fecSchemaAcceptsLocales(installed.schema);
  } catch (error) {
    skipped(`"${installed.schemaPath}" has an unexpected layout (${errorMessage(error)})`);
    return [];
  }
  if (accepted) return [];

  const rejection =
    `the Frontend CRD schema in ${FEC_UTILITIES_PACKAGE} ${installed.version} ` +
    `("${installed.schemaPath}") does not accept spec.locales, so FEC rejects the template ` +
    "once translations are inlined. Update that package in the lockfile to a release whose " +
    `schema accepts spec.locales (4.14.0 or later; for npm, \`npm update ${FEC_UTILITIES_PACKAGE}\`)`;
  if (!localizedBy) {
    warnings.push(
      `FEC schema: FEO template "${entry.template}" is not localized yet, but ${rejection}.`,
    );
    return [];
  }
  return [
    `FEC schema: FEO template "${entry.template}" is localized (${localizedBy}), but ${rejection}.`,
  ];
}

async function checkFeoTemplate(
  projectRoot: string,
  entry: FeoTemplateValidation,
  warnings: string[],
  pending: string[],
  phraseConfig?: string,
): Promise<string[]> {
  const problems: string[] = [];
  let templateBytes: Buffer;
  let template: string;
  try {
    templateBytes = await readProjectFileBytes(projectRoot, entry.template, "FEO template");
    template = templateBytes.toString("utf8");
  } catch (error) {
    problems.push(
      `FEO template "${entry.template}" for source catalog "${entry.source}" could not be ` +
        `read: ${errorMessage(error)}. Restore or fix the template, then run ` +
        `\`${feoExtractCommand(entry)}\` to regenerate the source catalog.`,
    );
    return problems;
  }

  let currentCatalog: FeoCatalog;
  let expectedSource: string;
  let templateLocales: string[];
  try {
    currentCatalog = extractFeoCatalog(template);
    expectedSource = serializeFeoCatalog(currentCatalog);
    templateLocales = feoTemplateLocales(template);
  } catch (error) {
    problems.push(
      `FEO template "${entry.template}" and source catalog "${entry.source}" could not be ` +
        `checked: ${errorMessage(error)}. Fix the template, then run ` +
        `\`${feoExtractCommand(entry)}\` to regenerate the source catalog.`,
    );
    return problems;
  }
  for (const [key, { defaultMessage }] of Object.entries(currentCatalog)) {
    // FEO strings are rendered literally; braces only look like ICU arguments to translators.
    const placeholder = /\{[^{}]*\}/.exec(defaultMessage)?.[0];
    if (placeholder) {
      warnings.push(
        `FEO text "${key}" in "${entry.template}" contains ${JSON.stringify(placeholder)}, which ` +
          "reads as an ICU placeholder. FEO strings are shown literally, so users see it as typed, " +
          "and Phrase locks it against translation. Remove it or reword the text.",
      );
    }
  }

  let sourceContents: string;
  let sourceBytes: Buffer;
  let sourceValue: unknown;
  try {
    sourceBytes = await readProjectFileBytes(projectRoot, entry.source, "FEO source catalog");
    sourceContents = sourceBytes.toString("utf8");
    try {
      sourceValue = JSON.parse(sourceContents) as unknown;
    } catch (error) {
      throw new Error(
        `FEO source catalog "${entry.source}" is not valid JSON: ${errorMessage(error)}`,
        {
          cause: error,
        },
      );
    }
    if (!isRecord(sourceValue)) {
      throw new TypeError(`FEO source catalog "${entry.source}" must be a JSON object`);
    }
  } catch (error) {
    problems.push(feoSourceProblem(entry, errorMessage(error)));
    return problems;
  }

  const source = sourceValue as FeoCatalog;
  const deliveredLocales: string[] = [];
  const englishDrift = !sourceBytes.equals(Buffer.from(expectedSource, "utf8"));
  if (englishDrift) {
    problems.push(
      `FEO source catalog "${entry.source}" is not byte-identical to the extraction output ` +
        `from "${entry.template}". Run \`${feoExtractCommand(entry)}\` to update it.`,
    );
  }

  for (const [locale, localePath] of Object.entries(entry.locales)) {
    let target: Record<string, unknown>;
    try {
      const targetContents = await readProjectFile(
        projectRoot,
        localePath,
        `FEO locale "${locale}" catalog`,
      );
      let targetValue: unknown;
      try {
        targetValue = JSON.parse(targetContents) as unknown;
      } catch (error) {
        throw new Error(
          `FEO locale "${locale}" catalog "${localePath}" is not valid JSON: ${errorMessage(error)}`,
          { cause: error },
        );
      }
      if (!isRecord(targetValue)) {
        throw new TypeError(`FEO locale "${locale}" catalog "${localePath}" must be a JSON object`);
      }
      target = targetValue;
    } catch (error) {
      if (hasCauseCode(error, "ENOENT") && !templateLocales.includes(locale)) {
        pending.push(
          `FEO locale "${locale}" is not delivered yet: catalog "${localePath}" is missing and ` +
            `template "${entry.template}" has no spec.locales block for it; skipping.`,
        );
        continue;
      }
      problems.push(feoLocaleProblem(entry, locale, localePath, errorMessage(error), englishDrift));
      continue;
    }
    deliveredLocales.push(locale);

    // Only visible until the source catalog is re-extracted; afterwards nothing in the files
    // shows that the translation predates the new English.
    const staleKeys = Object.keys(target).filter(
      (key) =>
        Object.hasOwn(source, key) &&
        Object.hasOwn(currentCatalog, key) &&
        source[key]?.defaultMessage !== currentCatalog[key]!.defaultMessage,
    );
    if (staleKeys.length) {
      problems.push(
        `FEO locale "${locale}" in "${localePath}" still has translations for English that ` +
          `changed in template "${entry.template}": ${staleKeys.join(", ")}. Remove these keys ` +
          `from the locale file so they are translated again, then run ` +
          `\`${feoExtractCommand(entry)}\` followed by ` +
          `\`${feoInlineCommand(entry, locale, localePath)}\`.`,
      );
    }

    // Inlining against the template's own English keeps source drift, reported above, from
    // repeating as a stale-English error for every locale.
    let expectedTemplate: string;
    try {
      expectedTemplate = inlineFeoLocale(
        template,
        currentCatalog,
        target as Record<string, string>,
        locale,
      );
    } catch (error) {
      problems.push(feoLocaleProblem(entry, locale, localePath, errorMessage(error), englishDrift));
      continue;
    }
    const overlong = overlongFeoTranslationsWarning(locale, target);
    if (overlong) warnings.push(`${overlong} (in "${localePath}").`);

    if (!templateBytes.equals(Buffer.from(expectedTemplate, "utf8"))) {
      const updateCommand = englishDrift
        ? `Run \`${feoExtractCommand(entry)}\`, then \`${feoInlineCommand(entry, locale, localePath)}\` to update the source and template.`
        : `Run \`${feoInlineCommand(entry, locale, localePath)}\` to update the template.`;
      problems.push(
        `FEO locale "${locale}" in "${localePath}" is not byte-identical to the ` +
          `inlined output for template "${entry.template}" and source catalog "${entry.source}". ` +
          updateCommand,
      );
    }
  }

  for (const locale of templateLocales) {
    try {
      assertFeoLocaleId(locale, `FEO template "${entry.template}" spec.locales block`);
    } catch (error) {
      problems.push(
        `${errorMessage(error)}. Rename the block in the template; \`feo inline\` for the ` +
          "canonical id renames it.",
      );
      continue;
    }
    if (Object.hasOwn(entry.locales, locale)) continue;
    problems.push(
      `FEO template "${entry.template}" has spec.locales for "${locale}", but its "feo" entry ` +
        `does not list that locale, so it is not checked. Add "${locale}" with its locale file ` +
        `to the entry's "locales", or remove the block from the template.`,
    );
  }

  const localizedBy = templateLocales.length
    ? `it has spec.locales for ${templateLocales.join(", ")}`
    : deliveredLocales.length
      ? `locale catalogs for ${deliveredLocales.join(", ")} exist`
      : phraseConfig
        ? `Phrase config "${phraseConfig}" writes spec.locales into it`
        : undefined;
  problems.push(...(await checkFecLocalesSupport(projectRoot, entry, localizedBy, warnings)));

  return problems;
}

/** Runs every configured catalog comparison and generated-file sync check. */
export async function validateCatalogProject(
  projectRoot: string,
  config: CatalogValidationConfig,
  registry: Pick<CatalogAdapterRegistry, "get">,
  { baseRoot }: CatalogValidationOptions = {},
): Promise<CatalogValidationResult> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const pending: string[] = [];
  const lintedSources = new Set<string>();
  let sourceCount = 0;
  let targetCount = 0;
  let generatedCount = 0;
  let pendingTargetCount = 0;

  for (const entry of config.generated) {
    try {
      generatedCount += 1;
      const current = await checkGeneratedCatalog(projectRoot, entry, registry);
      if (current.stderrWarnings.length > 0) {
        problems.push(
          `Generated catalog "${entry.path}" generator emitted warnings that strictStderrWarnings treats as errors:\n` +
            current.stderrWarnings.map((line) => `  ${line}`).join("\n"),
        );
      }
      if (!current.upToDate) {
        const update = entry.updateCommand
          ? `Run \`${entry.updateCommand}\` and commit the result.`
          : "Regenerate the file and commit the result.";
        (entry.severity === "warning" ? warnings : problems).push(
          `Generated catalog "${entry.path}" is out of date. ${update}`,
        );
      }
    } catch (error) {
      problems.push(
        `Generated catalog "${entry.path}" could not be checked: ${errorMessage(error)}`,
      );
    }
  }

  const phraseTemplates = config.feo?.length
    ? await phraseFrontendTemplates(projectRoot, config.tmsConfig)
    : new Map<string, string>();
  for (const entry of config.feo ?? []) {
    problems.push(
      ...(await checkFeoTemplate(
        projectRoot,
        entry,
        warnings,
        pending,
        phraseTemplates.get(entry.template),
      )),
    );
  }

  const checks: PlannedCheck[] = [...config.checks];
  if (config.tmsConfig) {
    try {
      checks.push(await loadTmsCheck(projectRoot, config.tmsConfig));
    } catch (error) {
      problems.push(errorMessage(error));
    }
  }

  const declaredPaths = new Set(config.generated.map((entry) => entry.path));
  for (const entry of config.feo ?? []) {
    declaredPaths.add(entry.source);
    for (const localePath of Object.values(entry.locales)) declaredPaths.add(localePath);
  }
  for (const check of checks) {
    declaredPaths.add(check.source.path);
    for (const target of check.targets) declaredPaths.add(target.path);
  }

  for (const check of checks) {
    let source: LoadedCatalog;
    try {
      const sourceAdapter = registry.get(check.source.adapter);
      source = await loadCatalogFile(
        projectRoot,
        check.source.path,
        "Source catalog",
        sourceAdapter,
        contextFor(check.source.locale, "source", check.source.options),
      );
      sourceCount += 1;
    } catch (error) {
      problems.push(errorMessage(error));
      continue;
    }
    if (!lintedSources.has(check.source.path)) {
      lintedSources.add(check.source.path);
      warnings.push(
        ...lintSourceCatalog(source.catalog).map(
          (warning) => `Source catalog ${check.source.path}: ${warning.message}`,
        ),
      );
    }

    for (const targetReference of check.targets) {
      const { path, tmsDelivered } = targetReference;
      try {
        const { baseTarget, target } = await loadTargetWithBase(
          projectRoot,
          targetReference,
          registry,
          baseRoot,
          problems,
        );
        const removedIds =
          baseTarget && removedDeliveredIds(baseTarget, source.catalog, target?.catalog);
        if (removedIds?.size) {
          problems.push(
            `Catalog check ${check.source.path} -> ${path}: ` +
              `delivered translation removed while its source remains: ${[...removedIds].join(", ")}`,
          );
        }

        if (!target) {
          if (!removedIds?.size) {
            pendingTargetCount += 1;
            pending.push(`TMS target "${path}" is not delivered yet; skipping.`);
          }
          continue;
        }
        // Apps that import every locale file often commit `{}` placeholders before delivery.
        if (
          tmsDelivered &&
          Object.keys(target.catalog.messages).length === 0 &&
          Object.keys(source.catalog.messages).length > 0
        ) {
          if (!removedIds?.size) {
            pendingTargetCount += 1;
            pending.push(
              `TMS target "${path}" is an empty placeholder; counted as pending until translations are delivered.`,
            );
          }
          continue;
        }
        targetCount += 1;
        const comparison = compareCatalogs(
          source.catalog,
          target.catalog,
          check.source.path,
          targetReference,
          removedIds,
        );
        problems.push(...comparison.problems);
        if (comparison.pending) {
          pendingTargetCount += 1;
          pending.push(comparison.pending);
        }
        for (const finding of lintTargetCatalog(source.catalog, target.catalog)) {
          const message = `Target catalog ${targetReference.path}: ${finding.message}`;
          (finding.severity === "error" ? problems : warnings).push(message);
        }
      } catch (error) {
        problems.push(errorMessage(error));
      }
    }
  }

  problems.push(
    ...(await undeclaredCatalogProblems(projectRoot, config.catalogDirectories, declaredPaths)),
  );

  return {
    problems,
    warnings,
    pending,
    sourceCount,
    targetCount,
    generatedCount,
    pendingTargetCount,
  };
}
