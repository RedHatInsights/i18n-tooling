import { FEO_MAX_LOCALES, assertFeoLocaleId } from "./feo-locale.js";
import { PHRASE_TMS_PRESETS, type PhraseTmsPresetName } from "./phrase-presets.js";
import type { LocaleCompletionPolicy, PhraseWorkflowConfig } from "./phrase-workflow.js";

export interface PhraseTmsConfig {
  workflow: PhraseWorkflowConfig;
  stateBranch: string;
  stateDirectory: string;
}

export const DEFAULT_STATE_BRANCH = "i18n-tms-state";
export const DEFAULT_STATE_DIRECTORY = ".github/i18n-state/batches";

const COMPLETION_POLICIES: readonly LocaleCompletionPolicy[] = ["per-locale", "all-locales"];
const CREDENTIAL_WORDS = new Set([
  "token",
  "tokens",
  "secret",
  "secrets",
  "password",
  "passwd",
  "authorization",
  "apikey",
  "credential",
  "credentials",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordValue(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${label} must be a JSON object`);
  return value;
}

function optionalRecord(value: unknown, label: string): Record<string, unknown> | undefined {
  return value === undefined ? undefined : recordValue(value, label);
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${label} is required`);
  return value;
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim())
    throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: string[], label: string): void {
  const unknownKey = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknownKey) throw new TypeError(`${label} has unknown property "${unknownKey}"`);
}

function completionPolicy(value: unknown, label: string): LocaleCompletionPolicy {
  if (!COMPLETION_POLICIES.includes(value as LocaleCompletionPolicy)) {
    throw new TypeError(`${label} must be "per-locale" or "all-locales"`);
  }
  return value as LocaleCompletionPolicy;
}

/** Splits camelCase, snake_case, and kebab-case keys into lowercase words. */
function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isCredentialKey(key: string): boolean {
  const words = keyWords(key);
  return words.some(
    (word, index) =>
      CREDENTIAL_WORDS.has(word) ||
      (word === "key" && (words[index - 1] === "api" || words[index - 1] === "private")),
  );
}

/** Rejects credential-like keys anywhere in the config so tokens never reach batch-state files. */
export function rejectCredentialFields(value: unknown, location = "config"): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectCredentialFields(item, `${location}[${index}]`));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (isCredentialKey(key)) {
      throw new TypeError(
        `${location}.${key} must not contain credentials; use protected workflow secrets`,
      );
    }
    rejectCredentialFields(child, `${location}.${key}`);
  }
}

export function validateRepoPath(path: string, label: string): void {
  const segments = path.split("/");
  if (
    !path.trim() ||
    path.includes("\\") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new TypeError(`${label} must be a repository-relative path without parent traversal`);
  }
}

function cloneConfigValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneConfigValue);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, cloneConfigValue(child)]),
    );
  }
  return value;
}

function mergeConfigValues(base: unknown, override: unknown): unknown {
  if (!isRecord(base) || !isRecord(override)) return cloneConfigValue(override);
  const merged = new Map(
    Object.entries(base).map(([key, value]) => [key, cloneConfigValue(value)]),
  );
  for (const [key, value] of Object.entries(override)) {
    merged.set(
      key,
      Object.hasOwn(base, key) ? mergeConfigValues(base[key], value) : cloneConfigValue(value),
    );
  }
  return Object.fromEntries(merged);
}

/** Expands a named preset and the config-only locale/output path conveniences. */
export function resolvePhraseTmsConfig(value: unknown): Record<string, unknown> {
  rejectCredentialFields(value);
  const input = recordValue(value, "TMS config");
  const hasPreset = Object.hasOwn(input, "preset");
  let presetName: PhraseTmsPresetName | undefined;
  if (hasPreset) {
    if (typeof input.preset !== "string") {
      throw new TypeError('TMS config "preset" must be a string');
    }
    if (!Object.hasOwn(PHRASE_TMS_PRESETS, input.preset)) {
      const available = Object.keys(PHRASE_TMS_PRESETS).join(", ");
      throw new TypeError(
        `Unknown TMS config preset "${input.preset}". Available presets: ${available}`,
      );
    }
    presetName = input.preset as PhraseTmsPresetName;
  }

  rejectUnknownKeys(
    input,
    [
      "preset",
      "locales",
      "targetOutputPath",
      "provider",
      "project",
      "state",
      "sourceCatalog",
      "targetAdapter",
      "targetOptions",
      "frontendTemplate",
      "targetLocales",
      "completionPolicy",
    ],
    "TMS config",
  );

  if (Object.hasOwn(input, "provider") && input.provider !== "phrase") {
    throw new TypeError('TMS config "provider" must be "phrase"');
  }
  if (!hasPreset && input.provider !== "phrase") {
    throw new TypeError('TMS config "provider" must be "phrase"');
  }

  const hasLocales = Object.hasOwn(input, "locales");
  if (hasLocales && !presetName) {
    throw new TypeError('TMS config "locales" is only valid with a preset');
  }
  if (hasLocales && Object.hasOwn(input, "targetLocales")) {
    throw new TypeError('TMS config "locales" cannot be combined with "targetLocales"');
  }

  const targetOutputPath = optionalString(input.targetOutputPath, 'TMS config "targetOutputPath"');
  if (targetOutputPath !== undefined && !targetOutputPath.includes("{locale}")) {
    throw new TypeError('TMS config "targetOutputPath" must contain "{locale}"');
  }

  const repositoryConfig = Object.fromEntries(
    Object.entries(input).filter(
      ([key]) => !["preset", "locales", "targetOutputPath"].includes(key),
    ),
  );
  const resolved = (
    presetName
      ? mergeConfigValues(PHRASE_TMS_PRESETS[presetName], repositoryConfig)
      : cloneConfigValue(repositoryConfig)
  ) as Record<string, unknown>;

  if (hasLocales) {
    if (!Array.isArray(input.locales) || input.locales.length === 0) {
      throw new TypeError('TMS config "locales" must be a non-empty array');
    }
    const targets = resolved.targetLocales;
    if (!Array.isArray(targets)) {
      throw new TypeError('TMS config "targetLocales" must be an array');
    }
    const availableLocales = targets.flatMap((target) =>
      isRecord(target) && typeof target.repositoryLocale === "string"
        ? [target.repositoryLocale]
        : [],
    );
    const availableSet = new Set(availableLocales);
    const selectedLocales = new Set<string>();
    const selectedTargets: unknown[] = [];
    for (const locale of input.locales) {
      if (typeof locale !== "string" || !locale.trim()) {
        throw new TypeError('Each entry in TMS config "locales" must be a non-empty string');
      }
      if (selectedLocales.has(locale)) {
        throw new TypeError(`Duplicate repository locale in TMS config "locales": ${locale}`);
      }
      if (!availableSet.has(locale)) {
        throw new TypeError(
          `Unknown repository locale "${locale}" in TMS config "locales". Available: ${availableLocales.join(", ")}`,
        );
      }
      selectedLocales.add(locale);
      selectedTargets.push(
        targets.find((target) => isRecord(target) && target.repositoryLocale === locale),
      );
    }
    resolved.targetLocales = selectedTargets;
  }

  if (targetOutputPath !== undefined && Array.isArray(resolved.targetLocales)) {
    resolved.targetLocales = resolved.targetLocales.map((target) => {
      if (!isRecord(target) || target.outputPath !== undefined) return target;
      if (typeof target.repositoryLocale !== "string") return target;
      return {
        ...target,
        outputPath: targetOutputPath.replaceAll("{locale}", target.repositoryLocale),
      };
    });
  }

  return resolved;
}

/**
 * Target catalogs use the source adapter unless the config names another. Stored batch configs
 * keep `targetAdapter` optional, so resolve it here rather than when parsing.
 */
export function targetAdapterId(config: PhraseWorkflowConfig): string {
  return config.targetAdapter ?? config.sourceCatalog.adapter;
}

/** Semantic checks shared by the CLI and direct `PhraseWorkflow` callers. */
export function validatePhraseWorkflowConfig(config: PhraseWorkflowConfig): void {
  rejectCredentialFields(config);
  if (!config.projectUid.trim()) throw new TypeError("Phrase project UID is required");
  validateRepoPath(config.sourceCatalog.path, "Source catalog path");
  if (!config.sourceCatalog.filename.trim() || /[\\/]/.test(config.sourceCatalog.filename)) {
    throw new TypeError("Phrase source filename must be a file name, not a path");
  }
  if (!config.sourceCatalog.adapter.trim())
    throw new TypeError("Source catalog adapter is required");
  if (!config.sourceCatalog.locale.trim()) throw new TypeError("Source catalog locale is required");
  if (config.sourceCatalog.importSettingsUid && config.sourceCatalog.useProjectFileImportSettings) {
    throw new TypeError("Choose either an import settings UID or project file import settings");
  }
  if (config.region !== "eu" && config.region !== "us")
    throw new TypeError("Phrase region must be eu or us");
  if (!config.targetLocales.length) throw new TypeError("At least one target locale is required");
  if (!config.completionPolicy || !COMPLETION_POLICIES.includes(config.completionPolicy.default)) {
    throw new TypeError("A valid completion policy is required");
  }
  const phraseLocales = new Set<string>();
  const repositoryLocales = new Set<string>();
  if (config.frontendTemplate) {
    validateRepoPath(config.frontendTemplate.path, "Frontend template path");
    if (config.sourceCatalog.adapter !== "formatjs-json" || config.sourceCatalog.locale !== "en") {
      throw new TypeError("Frontend template requires formatjs-json and en");
    }
    if (
      config.frontendTemplate.path === config.sourceCatalog.path ||
      config.targetLocales.some((locale) => locale.outputPath === config.frontendTemplate?.path)
    ) {
      throw new TypeError("Frontend template must have its own path");
    }
    if (config.targetLocales.length > FEO_MAX_LOCALES) {
      throw new TypeError(
        `Frontend template allows at most ${FEO_MAX_LOCALES} target locales, got ${config.targetLocales.length}`,
      );
    }
  }
  const outputPaths = new Set<string>();
  for (const locale of config.targetLocales) {
    if (!locale.phraseLocale.trim() || !locale.repositoryLocale.trim()) {
      throw new TypeError("Each target locale needs Phrase language and repository locale");
    }
    if (config.frontendTemplate) {
      assertFeoLocaleId(locale.repositoryLocale, "Target repository locale");
    }
    validateRepoPath(locale.outputPath, "Target output path");
    if (locale.outputPath === config.sourceCatalog.path) {
      throw new TypeError("Target output path must not overwrite the source catalog");
    }
    if (phraseLocales.has(locale.phraseLocale)) {
      throw new TypeError(`Duplicate Phrase target locale: ${locale.phraseLocale}`);
    }
    if (repositoryLocales.has(locale.repositoryLocale)) {
      throw new TypeError(`Duplicate repository target locale: ${locale.repositoryLocale}`);
    }
    if (outputPaths.has(locale.outputPath))
      throw new TypeError(`Duplicate target output path: ${locale.outputPath}`);
    const policy = config.completionPolicy.byLocale?.[locale.phraseLocale];
    if (policy !== undefined && !COMPLETION_POLICIES.includes(policy)) {
      throw new TypeError(`Invalid completion policy for ${locale.phraseLocale}`);
    }
    phraseLocales.add(locale.phraseLocale);
    repositoryLocales.add(locale.repositoryLocale);
    outputPaths.add(locale.outputPath);
  }
  for (const locale of Object.keys(config.completionPolicy.byLocale ?? {})) {
    if (!phraseLocales.has(locale))
      throw new TypeError(`Completion policy references unknown locale: ${locale}`);
  }
}

/**
 * Parses consumer JSON (see schemas/phrase-tms-config.schema.json) into workflow config.
 * Structural checks live here; semantic checks run through `validatePhraseWorkflowConfig`.
 */
function parseResolvedPhraseTmsConfig(value: unknown): PhraseTmsConfig {
  rejectCredentialFields(value);
  const root = recordValue(value, "TMS config");
  rejectUnknownKeys(
    root,
    [
      "provider",
      "project",
      "state",
      "sourceCatalog",
      "targetAdapter",
      "targetOptions",
      "frontendTemplate",
      "targetLocales",
      "completionPolicy",
    ],
    "TMS config",
  );
  if (root.provider !== "phrase") throw new TypeError('TMS config "provider" must be "phrase"');

  const project = recordValue(root.project, 'TMS config "project"');
  rejectUnknownKeys(project, ["uid", "region"], 'TMS config "project"');
  const region = requiredString(project.region, 'TMS config "project.region"');
  if (region !== "eu" && region !== "us")
    throw new TypeError('TMS config "project.region" must be "eu" or "us"');

  const source = recordValue(root.sourceCatalog, 'TMS config "sourceCatalog"');
  rejectUnknownKeys(
    source,
    [
      "path",
      "filename",
      "adapter",
      "locale",
      "options",
      "importSettingsUid",
      "useProjectFileImportSettings",
      "outputCharset",
    ],
    'TMS config "sourceCatalog"',
  );
  const sourcePath = requiredString(source.path, 'TMS config "sourceCatalog.path"');
  const sourceFilename =
    optionalString(source.filename, 'TMS config "sourceCatalog.filename"') ??
    sourcePath.split(/[\\/]/).at(-1) ??
    "";
  const sourceOptions = optionalRecord(source.options, 'TMS config "sourceCatalog.options"');
  const importSettingsUid = optionalString(
    source.importSettingsUid,
    'TMS config "sourceCatalog.importSettingsUid"',
  );
  const outputCharset = optionalString(
    source.outputCharset,
    'TMS config "sourceCatalog.outputCharset"',
  );
  if (
    source.useProjectFileImportSettings !== undefined &&
    typeof source.useProjectFileImportSettings !== "boolean"
  ) {
    throw new TypeError(
      'TMS config "sourceCatalog.useProjectFileImportSettings" must be a boolean',
    );
  }

  if (!Array.isArray(root.targetLocales))
    throw new TypeError('TMS config "targetLocales" must be an array');
  const targetLocales = root.targetLocales.map((value, index) => {
    const label = `TMS config "targetLocales[${index}]`;
    const target = recordValue(value, `${label}"`);
    rejectUnknownKeys(target, ["phraseLocale", "repositoryLocale", "outputPath"], `${label}"`);
    return {
      phraseLocale: requiredString(target.phraseLocale, `${label}.phraseLocale"`),
      repositoryLocale: requiredString(target.repositoryLocale, `${label}.repositoryLocale"`),
      outputPath: requiredString(target.outputPath, `${label}.outputPath"`),
    };
  });

  const rawPolicy =
    optionalRecord(root.completionPolicy, 'TMS config "completionPolicy"') ?? ({} as const);
  rejectUnknownKeys(rawPolicy, ["default", "byLocale"], 'TMS config "completionPolicy"');
  const policyDefault = completionPolicy(
    rawPolicy.default ?? "per-locale",
    'TMS config "completionPolicy.default"',
  );
  let byLocale: Record<string, LocaleCompletionPolicy> | undefined;
  if (rawPolicy.byLocale !== undefined) {
    const entries = recordValue(rawPolicy.byLocale, 'TMS config "completionPolicy.byLocale"');
    byLocale = Object.fromEntries(
      Object.entries(entries).map(([locale, policy]) => [
        locale,
        completionPolicy(policy, `Completion policy for target locale "${locale}"`),
      ]),
    );
  }

  const frontendTemplate = optionalRecord(root.frontendTemplate, 'TMS config "frontendTemplate"');
  if (frontendTemplate) {
    rejectUnknownKeys(
      frontendTemplate,
      ["path", "generateSourceCatalog"],
      'TMS config "frontendTemplate"',
    );
    if (
      frontendTemplate.generateSourceCatalog !== undefined &&
      typeof frontendTemplate.generateSourceCatalog !== "boolean"
    ) {
      throw new TypeError('TMS config "frontendTemplate.generateSourceCatalog" must be a boolean');
    }
  }
  const targetOptions = optionalRecord(root.targetOptions, 'TMS config "targetOptions"');
  const targetAdapter = optionalString(root.targetAdapter, 'TMS config "targetAdapter"');
  const workflow: PhraseWorkflowConfig = {
    projectUid: requiredString(project.uid, 'TMS config "project.uid"'),
    region,
    sourceCatalog: {
      path: sourcePath,
      filename: sourceFilename,
      adapter: requiredString(source.adapter, 'TMS config "sourceCatalog.adapter"'),
      locale: requiredString(source.locale, 'TMS config "sourceCatalog.locale"'),
      ...(sourceOptions ? { options: sourceOptions } : {}),
      ...(importSettingsUid ? { importSettingsUid } : {}),
      ...(source.useProjectFileImportSettings === true
        ? { useProjectFileImportSettings: true }
        : {}),
      ...(outputCharset ? { outputCharset } : {}),
    },
    ...(targetAdapter ? { targetAdapter } : {}),
    ...(targetOptions ? { targetOptions } : {}),
    ...(frontendTemplate
      ? {
          frontendTemplate: {
            path: requiredString(frontendTemplate.path, 'TMS config "frontendTemplate.path"'),
            ...(frontendTemplate.generateSourceCatalog === true
              ? { generateSourceCatalog: true }
              : {}),
          },
        }
      : {}),
    targetLocales,
    completionPolicy: { default: policyDefault, ...(byLocale ? { byLocale } : {}) },
  };
  validatePhraseWorkflowConfig(workflow);

  const state = optionalRecord(root.state, 'TMS config "state"') ?? {};
  rejectUnknownKeys(state, ["branch", "directory"], 'TMS config "state"');
  const stateBranch =
    optionalString(state.branch, 'TMS config "state.branch"') ?? DEFAULT_STATE_BRANCH;
  const stateDirectory =
    optionalString(state.directory, 'TMS config "state.directory"') ?? DEFAULT_STATE_DIRECTORY;
  validateRepoPath(stateDirectory, 'TMS config "state.directory"');
  return { workflow, stateBranch, stateDirectory };
}

/** Parses consumer JSON after expanding any named preset and config-only conveniences. */
export function parsePhraseTmsConfig(value: unknown): PhraseTmsConfig {
  return parseResolvedPhraseTmsConfig(resolvePhraseTmsConfig(value));
}
