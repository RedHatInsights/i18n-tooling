import { spawn } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { executeValidateCi } from "../src/validate-ci.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const resultNames = [
  "I18N_STATUS",
  "I18N_ERRORS",
  "I18N_WARNINGS",
  "I18N_PENDING",
  "I18N_MODE",
  "I18N_CONFIG",
  "I18N_TOOL_VERSION",
];
const icuRules = new Set([
  "formatjs/no-invalid-icu",
  "formatjs/enforce-plural-rules",
  "formatjs/no-missing-icu-plural-one-placeholders",
  "formatjs/no-offset",
]);

let temporaryDirectories: string[] = [];
let generatorPids: number[] = [];

interface RunResult {
  exitCode: number;
  stdout: string[];
  stderr: string[];
  resultsDir: string;
  root: string;
}

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "i18n-validate-ci-"));
  temporaryDirectories.push(root);
  return root;
}

async function writeProjectFile(root: string, path: string, contents: string): Promise<void> {
  const absolutePath = join(root, path);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, contents, "utf8");
}

async function writeConfig(
  root: string,
  config: Record<string, unknown>,
  path = ".github/i18n/catalog-validation.json",
): Promise<void> {
  await writeProjectFile(root, path, `${JSON.stringify(config, null, 2)}\n`);
}

function baseConfig(sourceLint?: Record<string, unknown>): Record<string, unknown> {
  return {
    version: 1,
    checks: [
      {
        source: { path: "locales/en.json", adapter: "formatjs-json", locale: "en" },
        targets: [{ path: "locales/fr.json", adapter: "icu-json", locale: "fr" }],
      },
    ],
    generated: [],
    ...(sourceLint === undefined ? {} : { sourceLint }),
  };
}

async function createPassProject(
  root: string,
  sourceLint?: Record<string, unknown>,
): Promise<void> {
  await writeProjectFile(
    root,
    "package.json",
    JSON.stringify({ name: "consumer", version: "1.0.0" }),
  );
  await writeProjectFile(
    root,
    "locales/en.json",
    JSON.stringify({ greeting: { defaultMessage: "Hello {name}." } }),
  );
  await writeProjectFile(root, "locales/fr.json", JSON.stringify({ greeting: "Bonjour {name}." }));
  await writeConfig(root, baseConfig(sourceLint));
}

async function runValidateCi(
  root: string,
  args: string[] = [],
  env: NodeJS.ProcessEnv = {},
  resultsDirOverride?: string,
): Promise<RunResult> {
  const resultsDir =
    resultsDirOverride ?? join(root, `results-${temporaryDirectories.length}-${Math.random()}`);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runCli(
    ["validate-ci", "--root", root, "--results-dir", resultsDir, ...args],
    {
      cwd: packageRoot,
      env,
      stdout: (message) => stdout.push(message),
      stderr: (message) => stderr.push(message),
    },
  );
  return { exitCode, stdout, stderr, resultsDir, root };
}

async function readResults(directory: string): Promise<Record<string, string>> {
  const entries = await Promise.all(
    resultNames.map(async (name) => [name, await readFile(join(directory, name), "utf8")] as const),
  );
  return Object.fromEntries(entries);
}

async function expectResults(
  result: RunResult,
  expected: {
    status: string;
    errors: number;
    warnings: number;
    pending?: number;
    mode?: string;
    config: string;
  },
): Promise<void> {
  expect((await readdir(result.resultsDir)).sort()).toEqual([...resultNames].sort());
  expect(await readResults(result.resultsDir)).toEqual({
    I18N_STATUS: expected.status,
    I18N_ERRORS: String(expected.errors),
    I18N_WARNINGS: String(expected.warnings),
    I18N_PENDING: String(expected.pending ?? 0),
    I18N_MODE: expected.mode ?? "warn",
    I18N_CONFIG: expected.config,
    I18N_TOOL_VERSION: "0.1.0",
  });
}

async function processIsRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForProcessesToExit(pids: number[]): Promise<void> {
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const remaining = await Promise.all(pids.map(processIsRunning));
    if (remaining.every((running) => !running)) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  const remaining = await Promise.all(pids.map(processIsRunning));
  expect(remaining).toEqual(pids.map(() => false));
}

afterEach(async () => {
  for (const pid of generatorPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The command under test already cleaned up this process.
    }
  }
  for (const directory of temporaryDirectories) {
    await chmod(directory, 0o700).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories = [];
  generatorPids = [];
});

describe("i18n-pipeline validate-ci", () => {
  it("passes a source change whose Phrase targets still hold the retired messages", async () => {
    // Shape of a source PR that merges fragments into one rich-text message before delivery.
    const root = await createRoot();
    await writeProjectFile(
      root,
      "phrase-tms.json",
      JSON.stringify({
        preset: "hcc-ui",
        locales: ["fr", "ja"],
        sourceCatalog: { path: "locales/en.json", filename: "sample.ui.en.json" },
        targetOutputPath: "locales/{locale}.json",
      }),
    );
    await writeProjectFile(
      root,
      "locales/en.json",
      JSON.stringify({
        greeting: { defaultMessage: "Hello {name}." },
        contactSupport: { defaultMessage: "Contact <SupportLink>support</SupportLink>." },
      }),
    );
    for (const [locale, greeting] of [
      ["fr", "Bonjour {name}."],
      ["ja", "こんにちは {name}。"],
    ] as const) {
      await writeProjectFile(
        root,
        `locales/${locale}.json`,
        JSON.stringify({ greeting, contact: "Contact", supportLink: "support" }),
      );
    }
    await writeConfig(root, {
      version: 1,
      tmsConfig: "phrase-tms.json",
      checks: [],
      catalogDirectories: [{ path: "locales" }],
    });

    const passed = await runValidateCi(root, ["--mode", "error"]);

    expect(passed.stderr).toEqual([]);
    expect(passed.exitCode).toBe(0);
    expect(passed.stdout.filter((line) => line.startsWith("pending: "))).toEqual(
      ["fr", "ja"].map(
        (locale) =>
          `pending: TMS target "locales/${locale}.json" is behind its source until the next ` +
          "delivery; untranslated: contactSupport; retired: contact, supportLink.",
      ),
    );
    await expectResults(passed, {
      status: "pass",
      errors: 0,
      warnings: 0,
      pending: 2,
      mode: "error",
      config: "config",
    });

    // Changing the arguments of a message Phrase already translated still fails.
    await writeProjectFile(
      root,
      "locales/en.json",
      JSON.stringify({
        greeting: { defaultMessage: "Hello {user}." },
        contactSupport: { defaultMessage: "Contact <SupportLink>support</SupportLink>." },
      }),
    );

    const failed = await runValidateCi(root, ["--mode", "error"]);

    expect(failed.exitCode).toBe(1);
    expect(failed.stderr.join("\n")).toContain(
      'locales/en.json -> locales/fr.json: argument mismatch for "greeting"',
    );
    expect(failed.stderr.join("\n")).toContain("give the changed message a new ID");
  });
  it("passes the FEO consumer example in error mode without consumer dependencies", async () => {
    const root = resolve(packageRoot, "../..", "examples/feo-consumer");
    const resultsDir = await mkdtemp(join(tmpdir(), "i18n-validate-ci-feo-results-"));
    temporaryDirectories.push(resultsDir);

    const result = await runValidateCi(root, ["--mode", "error"], {}, resultsDir);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toEqual([]);
    // The example is localized, but without its dependencies FEC support cannot be checked.
    expect(result.stdout).toEqual([
      'FEC schema support for spec.locales in "deploy/frontend.yaml" was not checked: ' +
        "@redhat-cloud-services/frontend-components-config-utilities is not installed; install " +
        "the repository's dependencies from its lockfile (for npm, `npm ci`) to check it.",
      "validate-ci mode=error status=findings errors=0 warnings=1 pending=0 config=config",
    ]);
    expect(await stat(join(root, "node_modules")).catch(() => undefined)).toBeUndefined();
    await expectResults(result, {
      status: "findings",
      errors: 0,
      warnings: 1,
      mode: "error",
      config: "config",
    });
  });

  it("passes listed FEO locales that have not been delivered in error mode", async () => {
    const root = await createRoot();
    await writeProjectFile(
      root,
      "package.json",
      JSON.stringify({ name: "feo-undelivered", version: "1.0.0" }),
    );
    await writeProjectFile(
      root,
      "deploy/frontend.yaml",
      `apiVersion: template.openshift.io/v1
kind: Template
metadata:
  name: undelivered-fixture
objects:
  - apiVersion: v1
    kind: Frontend
    metadata:
      name: console
    spec:
      module:
        defaultDocumentTitle: Console
`,
    );
    await mkdir(join(root, "deploy/locales"), { recursive: true });
    const extractErrors: string[] = [];
    const extractExitCode = await runCli(
      [
        "feo",
        "extract",
        "--template",
        "deploy/frontend.yaml",
        "--output",
        "deploy/locales/translation-template.json",
      ],
      {
        cwd: root,
        env: {},
        stdout: () => undefined,
        stderr: (message) => extractErrors.push(message),
      },
    );
    expect(extractExitCode).toBe(0);
    expect(extractErrors).toEqual([]);
    await writeConfig(root, {
      version: 1,
      checks: [],
      feo: [
        {
          template: "deploy/frontend.yaml",
          source: "deploy/locales/translation-template.json",
          locales: {
            "zh-CN": "deploy/locales/zh-CN.json",
            fr: "deploy/locales/fr.json",
            ja: "deploy/locales/ja.json",
            de: "deploy/locales/de.json",
          },
        },
      ],
    });

    const result = await runValidateCi(root, ["--mode", "error"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toEqual([]);
    // Undelivered locales are expected before delivery: counted as pending, not as findings.
    expect(
      result.stdout.filter(
        (line) => line.startsWith("pending: ") && line.includes("is not delivered yet"),
      ),
    ).toHaveLength(4);
    expect(result.stdout.at(-1)).toBe(
      "validate-ci mode=error status=pass errors=0 warnings=0 pending=4 config=config",
    );
    await expectResults(result, {
      status: "pass",
      errors: 0,
      warnings: 0,
      pending: 4,
      mode: "error",
      config: "config",
    });
  });

  it.each(["warn", "error"] as const)(
    "reports invalid FEO YAML as a finding in %s mode",
    async (mode) => {
      const root = await createRoot();
      await writeProjectFile(root, "package.json", JSON.stringify({ name: "feo-invalid" }));
      await writeProjectFile(root, "deploy/frontend.yaml", "kind: [\n");
      await writeConfig(root, {
        version: 1,
        checks: [],
        feo: [
          {
            template: "deploy/frontend.yaml",
            source: "deploy/locales/translation-template.json",
            locales: {},
          },
        ],
      });

      const result = await runValidateCi(root, ["--mode", mode]);

      expect(result.exitCode).toBe(mode === "warn" ? 0 : 1);
      expect(result.stderr).toHaveLength(1);
      expect(result.stderr[0]).toContain("Invalid Frontend template");
      expect(result.stdout.at(-1)).toContain("status=findings");
      await expectResults(result, {
        status: "findings",
        errors: 1,
        warnings: 0,
        mode,
        config: "config",
      });
    },
  );

  it("passes a configured consumer and prefers i18n/ over the GitHub config path", async () => {
    const root = await createRoot();
    await createPassProject(root);
    await writeProjectFile(root, ".github/i18n/catalog-validation.json", "not json");
    await writeConfig(
      root,
      baseConfig({ files: ["client/**/*.js"] }),
      "i18n/catalog-validation.json",
    );

    const result = await runValidateCi(root);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toEqual([]);
    expect(result.stdout).toEqual([
      "validate-ci mode=warn status=pass errors=0 warnings=0 pending=0 config=config",
    ]);
    await expectResults(result, { status: "pass", errors: 0, warnings: 0, config: "config" });
  });

  it("warns about missing descriptions and conflicting duplicate IDs in configured lint", async () => {
    const root = await createRoot();
    await createPassProject(root, { files: ["src/**/*.{js,jsx,ts,tsx}"] });
    await writeProjectFile(
      root,
      "src/Messages.js",
      [
        "defineMessages({",
        '  noContext: { id: "no.context", defaultMessage: "Save changes." },',
        '  first: { id: "dup", defaultMessage: "Recommended content.", description: "Card title" },',
        '  second: { id: "dup", defaultMessage: "Recommended content.", description: "Panel title" },',
        "});",
        "",
      ].join("\n"),
    );

    const result = await runValidateCi(root, ["--mode", "error"]);
    const output = [...result.stdout, ...result.stderr].join("\n");

    expect(result.exitCode).toBe(0);
    expect(output).toMatch(/src\/Messages\.js:2:\d+ warning formatjs\/enforce-description /);
    expect(output).toMatch(
      /src\/Messages\.js:4:\d+ warning i18n\/no-duplicate-message-id Message id "dup" is also declared on line 3/,
    );
    await expectResults(result, {
      status: "findings",
      errors: 0,
      warnings: 2,
      mode: "error",
      config: "config",
    });
  });

  it("checks source message IDs against sourceLint.catalog", async () => {
    const root = await createRoot();
    await createPassProject(root, {
      files: ["src/**/*.{js,jsx,ts,tsx}"],
      catalog: "locales/en.json",
    });
    await writeProjectFile(
      root,
      "src/App.tsx",
      'formatMessage({ id: "missing", defaultMessage: "A readable sentence.", description: "Test message" });\n',
    );

    const result = await runValidateCi(root, ["--mode", "error"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toMatch(
      /^src\/App\.tsx:1:\d+ error i18n\/no-missing-default-catalog-entry Message ID "missing" is missing from the default catalog\./,
    );
    await expectResults(result, {
      status: "findings",
      errors: 1,
      warnings: 0,
      mode: "error",
      config: "config",
    });
  });

  it("excludes sourceLint.ignores patterns from source lint", async () => {
    const root = await createRoot();
    await createPassProject(root, {
      files: ["src/**/*.{js,jsx,ts,tsx}"],
      ignores: ["src/**/*.test.*", "src/__mocks__/**"],
      catalog: "locales/en.json",
    });
    await writeProjectFile(
      root,
      "src/App.test.ts",
      'formatMessage({ id: "missing", defaultMessage: "A readable sentence.", description: "Test message" });\n',
    );
    await writeProjectFile(
      root,
      "src/__mocks__/react-intl.js",
      'formatMessage({ id: "mock-missing", defaultMessage: "Another readable sentence.", description: "Mock message" });\n',
    );
    await writeProjectFile(
      root,
      "src/App.tsx",
      'formatMessage({ id: "control-missing", defaultMessage: "A production message.", description: "Control message" });\n',
    );

    const result = await runValidateCi(root, ["--mode", "error"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toEqual([
      expect.stringMatching(
        /^src\/App\.tsx:1:\d+ error i18n\/no-missing-default-catalog-entry Message ID "control-missing" is missing from the default catalog\./,
      ),
    ]);
    await expectResults(result, {
      status: "findings",
      errors: 1,
      warnings: 0,
      mode: "error",
      config: "config",
    });
  });

  it("resolves ternary message references through sourceLint.catalog", async () => {
    const root = await createRoot();
    await createPassProject(root, {
      files: ["src/**/*.{js,jsx,ts,tsx}"],
      catalog: "locales/en.json",
    });
    await writeProjectFile(
      root,
      "src/App.tsx",
      [
        "const messages = {",
        "  a: { id: 'greeting', defaultMessage: 'Hello {name}.', description: 'Test message' },",
        "};",
        "const flag = true;",
        "formatMessage(flag ? messages.a : messages.a);",
        "",
      ].join("\n"),
    );

    const result = await runValidateCi(root, ["--mode", "error"]);

    await expectResults(result, {
      status: "pass",
      errors: 0,
      warnings: 0,
      mode: "error",
      config: "config",
    });
  });

  it("reports one error for an unparsable configured ICU message", async () => {
    const root = await createRoot();
    await createPassProject(root, { files: ["src/**/*.js"] });
    await writeProjectFile(
      root,
      "src/messages.js",
      'formatMessage({ id: "bad", defaultMessage: "{count, plural, one {item}}", description: "Test message" });\n',
    );

    const result = await runValidateCi(root, ["--mode", "error"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toContain(
      "error formatjs/no-invalid-icu Failed to parse message string MISSING_OTHER_CLAUSE",
    );
    expect(result.stdout.filter((line) => line.includes(" warning "))).toEqual([]);
    await expectResults(result, {
      status: "findings",
      errors: 1,
      warnings: 0,
      mode: "error",
      config: "config",
    });
  });

  it.each(["warn", "error"] as const)(
    "keeps warning-only source findings non-failing in %s mode",
    async (mode) => {
      const root = await createRoot();
      await createPassProject(root, { files: ["src/**/*.js"] });
      await writeProjectFile(
        root,
        "src/messages.js",
        'formatMessage({ id: "items", defaultMessage: "{count, plural, one {one item} other {{count} items}}" });\n',
      );

      const result = await runValidateCi(root, ["--mode", mode]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout.some((line) => line.includes("formatjs/prefer-pound-in-plural"))).toBe(
        true,
      );
      expect(result.stderr).toEqual([]);
      const actual = await readResults(result.resultsDir);
      expect(actual.I18N_STATUS).toBe("findings");
      expect(actual.I18N_ERRORS).toBe("0");
      expect(Number(actual.I18N_WARNINGS)).toBeGreaterThan(0);
      expect(actual.I18N_MODE).toBe(mode);
      expect(actual.I18N_CONFIG).toBe("config");
      expect(actual.I18N_TOOL_VERSION).toBe("0.1.0");
    },
  );

  it("combines catalog mismatch and generated catalog drift as project errors", async () => {
    const root = await createRoot();
    await createPassProject(root);
    await writeProjectFile(root, "locales/fr.json", JSON.stringify({ other: "Other" }));
    await writeProjectFile(
      root,
      "generate.mjs",
      'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], JSON.stringify({ value: "fresh" }));\n',
    );
    await writeProjectFile(root, "locales/generated.json", JSON.stringify({ value: "checked-in" }));
    await writeConfig(root, {
      ...baseConfig(),
      generated: [
        {
          path: "locales/generated.json",
          command: process.execPath,
          args: ["generate.mjs", "{output}"],
          updateCommand: "npm run catalogs:generate",
        },
      ],
    });

    const result = await runValidateCi(root, ["--mode", "error"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain("missing from target: greeting");
    expect(result.stderr.join("\n")).toContain(
      'Generated catalog "locales/generated.json" is out of date',
    );
    await expectResults(result, {
      status: "findings",
      errors: 3,
      warnings: 0,
      mode: "error",
      config: "config",
    });
  });

  it.each(
    (["configured", "zero-config", "catalog-only", "descriptors-only"] as const).flatMap((kind) =>
      (["error", "warn", "fixed"] as const).map((scenario) => ({ kind, scenario })),
    ),
  )(
    "checks fragment composition on activated paths ($kind, $scenario)",
    async ({ kind, scenario }) => {
      const root = await createRoot();
      if (kind === "zero-config") {
        await writeProjectFile(
          root,
          "package.json",
          JSON.stringify({ dependencies: { "react-intl": "^7.0.0" } }),
        );
      } else {
        await createPassProject(
          root,
          kind === "configured"
            ? { files: ["src/**/*.tsx"] }
            : kind === "descriptors-only"
              ? { files: ["src/messages.ts"] }
              : undefined,
        );
      }
      await writeProjectFile(
        root,
        "src/messages.ts",
        `export default { request: { id: 'request', defaultMessage: 'Try again. Contact', description: 'Request guidance' } };`,
      );
      await writeProjectFile(
        root,
        "src/View.tsx",
        `import messages from './messages'; export const View = () => <p>{intl.formatMessage(messages.request)} <a>support.</a></p>;`,
      );
      if (scenario === "fixed") {
        await writeProjectFile(
          root,
          "src/View.tsx",
          `export const View = () => <p>{intl.formatMessage({ id: 'request', description: 'Request guidance', defaultMessage: 'Try again. Contact <SupportLink>support</SupportLink>.', }, { SupportLink: chunks => <a>{chunks}</a> })}</p>;`,
        );
      }
      // One CLI invocation per case: do not put error, warn and fixed runs under one 5s budget.
      const result = await runValidateCi(root, ["--mode", scenario === "warn" ? "warn" : "error"]);
      if (kind === "catalog-only" || kind === "descriptors-only" || scenario === "fixed") {
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toEqual([]);
      } else {
        expect(result.exitCode).toBe(scenario === "error" ? 1 : 0);
        expect(result.stderr).toHaveLength(1);
        expect(result.stderr[0]).toMatch(
          /^src\/View.tsx:1:\d+ error i18n\/no-fragment-composition /u,
        );
        expect(result.stderr[0]).toContain("rich-text tags");
        expect((await readResults(result.resultsDir)).I18N_ERRORS).toBe("1");
      }
    },
  );

  it("keeps zero-config ICU diagnostics independent of consumer config and inline disables", async () => {
    const root = await createRoot();
    await writeProjectFile(
      root,
      "package.json",
      JSON.stringify({ devDependencies: { "@formatjs/cli": "^6.0.0" } }),
    );
    await writeProjectFile(
      root,
      "eslint.config.js",
      'export default [{ rules: { "formatjs/no-invalid-icu": "off" } }];\n',
    );
    await writeProjectFile(
      root,
      "src/messages.ts",
      [
        "// eslint-disable-next-line formatjs/no-invalid-icu",
        'formatMessage({ id: "missing-other", defaultMessage: "{count, plural, one {one item}}" });',
        'formatMessage({ id: "one-number", defaultMessage: "{count, plural, one {1 item} other {# items}}" });',
        'formatMessage({ id: "offset", defaultMessage: "{count, plural, offset:1 one {one} other {# items}}" });',
        'formatMessage({ id: "translatability-only", defaultMessage: "Click <b>here</b>." });',
        "",
      ].join("\n"),
    );

    const result = await runValidateCi(root);

    expect(result.exitCode).toBe(0);
    const ruleIds = new Set(
      result.stderr
        .map((line) => line.match(/ error (\S+) /)?.[1])
        .filter((ruleId): ruleId is string => ruleId !== undefined),
    );
    expect([...ruleIds].every((ruleId) => icuRules.has(ruleId))).toBe(true);
    expect(ruleIds).toEqual(
      new Set([
        "formatjs/no-invalid-icu",
        "formatjs/no-missing-icu-plural-one-placeholders",
        "formatjs/no-offset",
      ]),
    );
    const parseFailures = result.stderr.filter((line) =>
      line.includes("Failed to parse message string"),
    );
    expect(parseFailures).toHaveLength(1);
    expect(parseFailures[0]).toContain("error formatjs/no-invalid-icu");
    expect(
      result.stderr.some(
        (line) => line.startsWith("src/messages.ts:2:") && line.includes("formatjs/no-invalid-icu"),
      ),
    ).toBe(true);
    expect(result.stdout.at(-1)).toContain("status=findings");
    expect(await stat(join(root, "node_modules")).catch(() => undefined)).toBeUndefined();
    await expectResults(result, {
      status: "findings",
      errors: result.stderr.length,
      warnings: 0,
      config: "zero-config",
    });
  });

  it("ignores .eslintignore without suppressing other Node warnings", async () => {
    const root = await createRoot();
    await writeProjectFile(
      root,
      "package.json",
      JSON.stringify({ devDependencies: { "react-intl": "^6.0.0" } }),
    );
    await writeProjectFile(root, ".eslintignore", "src/ignored.js\n");
    await writeProjectFile(
      root,
      "src/ignored.js",
      'formatMessage({ id: "bad", defaultMessage: "{count, plural, one {item}}", description: "Test message" });\n',
    );
    const warningPath = join(root, "warning.cjs");
    await writeProjectFile(
      root,
      "warning.cjs",
      'process.emitWarning("keep this warning", { type: "ConsumerWarning" });\n',
    );

    const result = await runValidateCi(root, ["--mode", "error"], {
      NODE_OPTIONS: `--require ${JSON.stringify(warningPath)}`,
    });

    const stderr = result.stderr.join("\n");
    expect(result.exitCode).toBe(1);
    expect(stderr).not.toContain("ESLintIgnoreWarning");
    expect(stderr).toContain("ConsumerWarning: keep this warning");
    expect(result.stderr.filter((line) => line.includes(" error "))).toHaveLength(1);
    expect(result.stderr.some((line) => /^src\/ignored\.js:1:\d+ error /.test(line))).toBe(true);
    expect(result.stderr.some((line) => line.includes("formatjs/no-invalid-icu"))).toBe(true);
    await expectResults(result, {
      status: "findings",
      errors: 1,
      warnings: 0,
      mode: "error",
      config: "zero-config",
    });
  });

  it("reports a consumer without config or FormatJS dependencies as not configured", async () => {
    const root = await createRoot();
    await writeProjectFile(
      root,
      "package.json",
      JSON.stringify({ dependencies: { react: "^19" } }),
    );
    await writeProjectFile(
      root,
      "src/messages.js",
      'formatMessage({ defaultMessage: "Hello {name" });\n',
    );

    const result = await runValidateCi(root);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toEqual([
      "No i18n validation configured. validate-ci mode=warn status=not-configured errors=0 warnings=0 pending=0 config=none",
    ]);
    expect(result.stderr).toEqual([]);
    await expectResults(result, {
      status: "not-configured",
      errors: 0,
      warnings: 0,
      config: "none",
    });
  });

  it("defaults the consumer root to the current directory", async () => {
    const root = await createRoot();
    await writeProjectFile(root, "package.json", JSON.stringify({ name: "consumer" }));
    const resultsDir = join(root, "relative-results");
    const stdout: string[] = [];
    const stderr: string[] = [];

    const exitCode = await runCli(["validate-ci", "--results-dir", "relative-results"], {
      cwd: root,
      env: {},
      stdout: (message) => stdout.push(message),
      stderr: (message) => stderr.push(message),
    });

    expect(exitCode).toBe(0);
    expect(stdout[0]).toContain("status=not-configured");
    expect(stderr).toEqual([]);
    expect(await readResults(resultsDir)).toEqual({
      I18N_STATUS: "not-configured",
      I18N_ERRORS: "0",
      I18N_WARNINGS: "0",
      I18N_MODE: "warn",
      I18N_CONFIG: "none",
      I18N_PENDING: "0",
      I18N_TOOL_VERSION: "0.1.0",
    });
  });

  it("replaces a result symlink without writing through it", async () => {
    const root = await createRoot();
    await writeProjectFile(root, "package.json", JSON.stringify({ name: "consumer" }));
    const resultsDir = join(root, "results-symlink");
    const outsidePath = join(root, "outside-status");
    const statusPath = join(resultsDir, "I18N_STATUS");
    await mkdir(resultsDir);
    await writeFile(outsidePath, "leave this file alone", "utf8");
    await symlink(outsidePath, statusPath);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runCli(["validate-ci", "--root", root, "--results-dir", resultsDir], {
      cwd: packageRoot,
      env: {},
      stdout: (message) => stdout.push(message),
      stderr: (message) => stderr.push(message),
    });
    const result: RunResult = { exitCode, stdout, stderr, resultsDir, root };

    expect(exitCode).toBe(0);
    expect(await readFile(outsidePath, "utf8")).toBe("leave this file alone");
    const status = await lstat(statusPath);
    expect(status.isFile()).toBe(true);
    expect(status.isSymbolicLink()).toBe(false);
    await expectResults(result, {
      status: "not-configured",
      errors: 0,
      warnings: 0,
      config: "none",
    });
  });

  it("uses a --config path relative to the root instead of discovery", async () => {
    const root = await createRoot();
    await createPassProject(root);
    // A broken discovered config proves the explicit one is used instead.
    await writeProjectFile(root, "i18n/catalog-validation.json", "{");
    await writeConfig(root, baseConfig(), "config/i18n-validation.json");

    const result = await runValidateCi(root, [
      "--mode",
      "error",
      "--config",
      "config/i18n-validation.json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toEqual([]);
    await expectResults(result, {
      status: "pass",
      errors: 0,
      warnings: 0,
      mode: "error",
      config: "config",
    });
  });

  it("reports a missing --config as a tool error", async () => {
    const root = await createRoot();
    await createPassProject(root);

    const result = await runValidateCi(root, ["--mode", "error", "--config", "missing.json"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain(
      'Catalog validation config "missing.json" does not exist',
    );
    await expectResults(result, {
      status: "tool-error",
      errors: 0,
      warnings: 0,
      mode: "error",
      config: "none",
    });
  });

  it("prints findings as GitHub annotations under GitHub Actions", async () => {
    const root = await createRoot();
    await createPassProject(root, { files: ["src/**/*.js"] });
    await writeProjectFile(
      root,
      "src/messages.js",
      [
        'formatMessage({ id: "bad", defaultMessage: "{count, plural, one {item}}", description: "d" });',
        'formatMessage({ id: "no.context", defaultMessage: "Save changes." });',
        "",
      ].join("\n"),
    );

    const result = await runValidateCi(root, ["--mode", "error"], { GITHUB_ACTIONS: "true" });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toMatch(
      /^::error file=src\/messages\.js,line=1,col=\d+,title=formatjs\/no-invalid-icu::Failed to parse message string/m,
    );
    expect(result.stdout.join("\n")).toMatch(
      /^::warning file=src\/messages\.js,line=2,col=\d+,title=formatjs\/enforce-description::/m,
    );
    expect(result.stdout.at(-1)).toMatch(/^validate-ci mode=error status=findings /);
  });

  it("runs project validation only when configured without sourceLint", async () => {
    const root = await createRoot();
    await createPassProject(root);
    await writeProjectFile(
      root,
      "src/messages.js",
      'formatMessage({ defaultMessage: "Hello {name" });\n',
    );

    const result = await runValidateCi(root);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toEqual([]);
    await expectResults(result, { status: "pass", errors: 0, warnings: 0, config: "config" });
  });

  it("loads a custom catalog adapter declared by the consumer", async () => {
    const root = await createRoot();
    await writeProjectFile(
      root,
      "package.json",
      JSON.stringify({
        i18nTooling: { catalogAdapters: { "consumer-json": "./adapter.mjs" } },
      }),
    );
    await writeProjectFile(
      root,
      "adapter.mjs",
      `export default {
        id: "consumer-json",
        read(document, context) {
          const messages = Object.fromEntries(Object.entries(document).map(([id, pattern]) => [
            id,
            { pattern, metadata: {} }
          ]));
          return { locale: context.locale, messages };
        },
        write(catalog) {
          return Object.fromEntries(Object.entries(catalog.messages).map(([id, message]) => [
            id,
            message.pattern
          ]));
        }
      };`,
    );
    await writeProjectFile(root, "locales/en.json", JSON.stringify({ greeting: "Hello {name}" }));
    await writeProjectFile(root, "locales/fr.json", JSON.stringify({ greeting: "Hello {name}" }));
    await writeConfig(root, {
      version: 1,
      checks: [
        {
          source: { path: "locales/en.json", adapter: "consumer-json", locale: "en" },
          targets: [{ path: "locales/fr.json", adapter: "consumer-json", locale: "fr" }],
        },
      ],
      generated: [],
    });

    const result = await runValidateCi(root);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toEqual([]);
    await expectResults(result, { status: "pass", errors: 0, warnings: 0, config: "config" });
  });

  it.each(["main", "dual", "import-only"])(
    "resolves a %s adapter package from a consumer in another directory tree",
    async (exportsKind) => {
      const root = await createRoot();
      expect(root.startsWith(packageRoot)).toBe(false);
      await writeProjectFile(
        root,
        "package.json",
        JSON.stringify({
          dependencies: { "consumer-json-adapter": "1.0.0" },
          i18nTooling: { catalogAdapters: { "consumer-json": "consumer-json-adapter" } },
        }),
      );
      await writeProjectFile(
        root,
        "node_modules/consumer-json-adapter/package.json",
        JSON.stringify({
          name: "consumer-json-adapter",
          version: "1.0.0",
          type: "module",
          ...(exportsKind === "main"
            ? { main: "./index.mjs" }
            : {
                exports: {
                  import: "./index.mjs",
                  ...(exportsKind === "dual" ? { require: "./index.cjs" } : {}),
                },
              }),
        }),
      );
      await writeProjectFile(
        root,
        "node_modules/consumer-json-adapter/index.cjs",
        'exports.default = { id: "consumer-json", read() {}, write() {} };',
      );
      await writeProjectFile(
        root,
        "node_modules/consumer-json-adapter/index.mjs",
        `export default {
        id: "consumer-json",
        read(document, context) {
          const messages = Object.fromEntries(Object.entries(document).map(([id, pattern]) => [
            id,
            { pattern, metadata: {} }
          ]));
          return { locale: context.locale, messages };
        },
        write(catalog) {
          return Object.fromEntries(Object.entries(catalog.messages).map(([id, message]) => [
            id,
            message.pattern
          ]));
        }
      };`,
      );
      await writeProjectFile(root, "locales/en.json", JSON.stringify({ greeting: "Hello {name}" }));
      await writeProjectFile(root, "locales/fr.json", JSON.stringify({ greeting: "Hello {name}" }));
      await writeConfig(root, {
        version: 1,
        checks: [
          {
            source: { path: "locales/en.json", adapter: "consumer-json", locale: "en" },
            targets: [{ path: "locales/fr.json", adapter: "consumer-json", locale: "fr" }],
          },
        ],
        generated: [],
      });

      const result = await runValidateCi(root);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toEqual([]);
      await expectResults(result, { status: "pass", errors: 0, warnings: 0, config: "config" });
    },
  );

  it("reports an unparsable source file as one warning", async () => {
    const root = await createRoot();
    await createPassProject(root, { files: ["src/**/*.ts"] });
    await writeProjectFile(root, "src/broken.ts", "const message: = ;\n");

    const result = await runValidateCi(root, ["--mode", "error"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toEqual([]);
    expect(result.stdout.filter((line) => line.includes("warning parse-error"))).toHaveLength(1);
    await expectResults(result, {
      status: "findings",
      errors: 0,
      warnings: 1,
      mode: "error",
      config: "config",
    });
  });

  it.each(["warn", "error"] as const)(
    "terminates a hanging generator and its child process at the deadline in %s mode",
    async (mode) => {
      const root = await createRoot();
      const resultsDir = join(root, "results-deadline");
      const pidsPath = join(root, "generator-pids.json");
      const fallbackPath = join(root, "fallback-status.txt");
      const generator = [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        "fs.writeFileSync(process.env.PIDS_PATH, JSON.stringify([process.pid, child.pid]));",
        'const names = ["I18N_STATUS", "I18N_ERRORS", "I18N_WARNINGS", "I18N_PENDING", "I18N_MODE", "I18N_CONFIG", "I18N_TOOL_VERSION"];',
        'const fallback = Object.fromEntries(names.map((name) => [name, fs.readFileSync(process.env.RESULTS_DIR + "/" + name, "utf8")]));',
        "fs.writeFileSync(process.env.FALLBACK_PATH, JSON.stringify(fallback));",
        "setInterval(() => {}, 1000);",
      ].join("\n");
      await writeProjectFile(root, "package.json", JSON.stringify({ name: "generator-consumer" }));
      await writeProjectFile(
        root,
        "locales/en.json",
        JSON.stringify({ greeting: { defaultMessage: "Hello" } }),
      );
      await writeProjectFile(root, "locales/fr.json", JSON.stringify({ greeting: "Hello" }));
      await writeConfig(root, {
        version: 1,
        checks: [],
        generated: [
          {
            path: "locales/generated.json",
            command: process.execPath,
            args: ["-e", generator, "{output}"],
          },
        ],
      });

      const stdout: string[] = [];
      const stderr: string[] = [];
      const exitCode = await runCli(
        [
          "validate-ci",
          "--root",
          root,
          "--results-dir",
          resultsDir,
          "--mode",
          mode,
          "--timeout-seconds",
          "2",
        ],
        {
          cwd: packageRoot,
          env: {
            PIDS_PATH: pidsPath,
            FALLBACK_PATH: fallbackPath,
            RESULTS_DIR: resultsDir,
          },
          stdout: (message) => stdout.push(message),
          stderr: (message) => stderr.push(message),
        },
      );

      const [generatorPid, childPid] = JSON.parse(await readFile(pidsPath, "utf8")) as number[];
      generatorPids.push(generatorPid!, childPid!);
      await waitForProcessesToExit([generatorPid!, childPid!]);
      expect(JSON.parse(await readFile(fallbackPath, "utf8"))).toEqual({
        I18N_STATUS: "tool-error",
        I18N_ERRORS: "0",
        I18N_WARNINGS: "0",
        I18N_MODE: mode,
        I18N_CONFIG: "none",
        I18N_PENDING: "0",
        I18N_TOOL_VERSION: "0.1.0",
      });
      expect(exitCode).toBe(mode === "warn" ? 0 : 1);
      expect(stderr.some((line) => line.includes("deadline exceeded after 2 seconds"))).toBe(true);
      expect(stdout.at(-1)).toContain(
        "status=tool-error errors=0 warnings=0 pending=0 config=config",
      );
      const entries = await readResults(resultsDir);
      expect(entries).toEqual({
        I18N_STATUS: "tool-error",
        I18N_ERRORS: "0",
        I18N_WARNINGS: "0",
        I18N_MODE: mode,
        I18N_CONFIG: "config",
        I18N_PENDING: "0",
        I18N_TOOL_VERSION: "0.1.0",
      });
    },
  );

  it.each(["warn", "error"] as const)(
    "exits at the deadline when a detached descendant inherits worker pipes in %s mode",
    async (mode) => {
      const root = await createRoot();
      const resultsDir = join(root, "results-detached");
      const pidsPath = join(root, "detached-pids.json");
      const generator = [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "inherit" });',
        `fs.writeFileSync(${JSON.stringify(pidsPath)}, JSON.stringify([process.pid, child.pid]));`,
        "child.unref();",
        "setInterval(() => {}, 1000);",
      ].join("\n");
      await writeProjectFile(root, "package.json", JSON.stringify({ name: "detached-consumer" }));
      await writeConfig(root, {
        version: 1,
        checks: [],
        generated: [
          {
            path: "locales/generated.json",
            command: process.execPath,
            args: ["-e", generator, "{output}"],
          },
        ],
      });

      const child = spawn(
        process.execPath,
        [
          join(packageRoot, "dist/cli.js"),
          "validate-ci",
          "--root",
          root,
          "--results-dir",
          resultsDir,
          "--mode",
          mode,
          "--timeout-seconds",
          "2",
        ],
        { detached: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stdout.resume();
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      let forcedTermination = false;
      const timer = setTimeout(() => {
        forcedTermination = true;
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      }, 6000);
      try {
        const exitCode = await new Promise<number | null>((resolvePromise, rejectPromise) => {
          child.once("close", resolvePromise);
          child.once("error", rejectPromise);
        });
        expect(forcedTermination).toBe(false);
        expect(exitCode).toBe(mode === "warn" ? 0 : 1);
        expect(stderr).toContain("deadline exceeded after 2 seconds");
        expect(await readResults(resultsDir)).toMatchObject({
          I18N_STATUS: "tool-error",
          I18N_MODE: mode,
          I18N_CONFIG: "config",
        });
      } finally {
        clearTimeout(timer);
        const pids = JSON.parse(await readFile(pidsPath, "utf8")) as number[];
        generatorPids.push(...pids);
      }
    },
    10000,
  );

  it.each(["warn", "error"] as const)(
    "turns a crashed validation worker into a tool error and cleans up its process group in %s mode",
    async (mode) => {
      const root = await createRoot();
      const pidsPath = join(root, "crash-pids.json");
      const generator = [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        "fs.writeFileSync(process.env.PIDS_PATH, JSON.stringify([process.pid, child.pid]));",
        'process.kill(process.ppid, "SIGKILL");',
        "setInterval(() => {}, 1000);",
      ].join("\n");
      await writeProjectFile(root, "package.json", JSON.stringify({ name: "crash-consumer" }));
      await writeConfig(root, {
        version: 1,
        checks: [],
        generated: [
          {
            path: "locales/generated.json",
            command: process.execPath,
            args: ["-e", generator, "{output}"],
          },
        ],
      });

      const result = await runValidateCi(root, ["--mode", mode], { PIDS_PATH: pidsPath });

      const [generatorPid, childPid] = JSON.parse(await readFile(pidsPath, "utf8")) as number[];
      generatorPids.push(generatorPid!, childPid!);
      await waitForProcessesToExit([generatorPid!, childPid!]);
      expect(result.exitCode).toBe(mode === "warn" ? 0 : 1);
      expect(
        result.stderr.some((line) => line.includes("Validation work exited with signal SIGKILL")),
      ).toBe(true);
      expect(result.stdout.at(-1)).toContain(
        "status=tool-error errors=0 warnings=0 pending=0 config=config",
      );
      await expectResults(result, {
        status: "tool-error",
        errors: 0,
        warnings: 0,
        mode,
        config: "config",
      });
    },
  );

  it("returns usage status 2 for a missing or invalid mode", async () => {
    const root = await createRoot();
    const invalid = await runValidateCi(root, ["--mode", "skip"]);
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stderr[0]).toContain('--mode must be "warn" or "error"');
    expect(await stat(invalid.resultsDir).catch(() => undefined)).toBeUndefined();

    const missing = await runValidateCi(root, ["--mode"]);
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr[0]).toContain('Option "--mode" requires a value');
    expect(await stat(missing.resultsDir).catch(() => undefined)).toBeUndefined();
  });

  it.each([
    {
      name: "translations removed from a delivered target",
      base: { zulu: "Fin.", greeting: "Bonjour {name}.", retired: "Ancien.", alpha: "Début." },
      target: { greeting: "Bonjour {name}." },
      removed: "alpha, zulu",
      untranslated: "added",
    },
    {
      name: "a deleted target",
      base: { greeting: "Bonjour {name}.", retired: "Ancien." },
      removed: "greeting",
    },
    {
      name: "a target replaced by a placeholder",
      base: { greeting: "Bonjour {name}.", retired: "Ancien." },
      target: {},
      removed: "greeting",
    },
    {
      name: "a new source ID and a retired ID removed from both catalogs",
      base: { greeting: "Bonjour {name}.", retired: "Ancien." },
      target: { greeting: "Bonjour {name}." },
      untranslated: "added, alpha, zulu",
    },
    {
      name: "a locale with no base target",
      target: { greeting: "Bonjour {name}." },
      untranslated: "added, alpha, zulu",
    },
    {
      name: "an undelivered target with an empty base",
      base: {},
      pending: 'TMS target "locales/fr.json" is not delivered yet; skipping.',
    },
    {
      name: "an empty placeholder with only retired IDs at base",
      base: { retired: "Ancien." },
      target: {},
      pending:
        'TMS target "locales/fr.json" is an empty placeholder; counted as pending until translations are delivered.',
    },
  ])("checks base catalogs for $name", async ({ base, target, removed, untranslated, pending }) => {
    const root = await createRoot();
    const baseRoot = await createRoot();
    await writeConfig(root, { version: 1, tmsConfig: "phrase-tms.json", checks: [] });
    await writeConfig(
      root,
      {
        preset: "hcc-ui",
        locales: ["fr"],
        sourceCatalog: { path: "locales/en.json", filename: "sample.ui.en.json" },
        targetOutputPath: "locales/{locale}.json",
      },
      "phrase-tms.json",
    );
    await writeProjectFile(
      root,
      "locales/en.json",
      JSON.stringify({
        greeting: { defaultMessage: "Hello {name}." },
        zulu: { defaultMessage: "End." },
        added: { defaultMessage: "New." },
        alpha: { defaultMessage: "Start." },
      }),
    );
    if (base !== undefined)
      await writeProjectFile(baseRoot, "locales/fr.json", JSON.stringify(base));
    if (target !== undefined)
      await writeProjectFile(root, "locales/fr.json", JSON.stringify(target));

    const result = await runValidateCi(root, [
      "--mode",
      "error",
      "--base-root",
      relative(packageRoot, baseRoot),
    ]);

    expect(result.exitCode).toBe(removed ? 1 : 0);
    expect(result.stderr).toEqual(
      removed
        ? [
            `Catalog check locales/en.json -> locales/fr.json: delivered translation removed while its source remains: ${removed}`,
          ]
        : [],
    );
    const note = untranslated
      ? `TMS target "locales/fr.json" is behind its source until the next delivery; untranslated: ${untranslated}.`
      : pending;
    expect(result.stdout.filter((line) => line.startsWith("pending: "))).toEqual(
      note ? [`pending: ${note}`] : [],
    );
  });

  it("reports a malformed base TMS target but does not read it for an explicit target", async () => {
    const root = await createRoot();
    const baseRoot = await createRoot();
    await createPassProject(root);
    await writeProjectFile(baseRoot, "locales/fr.json", "{");
    const args = ["--mode", "error", "--base-root", baseRoot];

    const explicit = await runValidateCi(root, args);
    expect(explicit.exitCode).toBe(0);
    expect(explicit.stderr).toEqual([]);

    await writeConfig(root, { version: 1, tmsConfig: "phrase-tms.json", checks: [] });
    await writeConfig(
      root,
      {
        preset: "hcc-ui",
        locales: ["fr"],
        sourceCatalog: { path: "locales/en.json", filename: "sample.ui.en.json" },
        targetOutputPath: "locales/{locale}.json",
      },
      "phrase-tms.json",
    );
    const delivered = await runValidateCi(root, args);
    expect(delivered.exitCode).toBe(1);
    expect(delivered.stderr).toHaveLength(1);
    expect(delivered.stderr[0]).toContain(
      `Base target catalog "${join(baseRoot, "locales/fr.json")}" is not valid JSON`,
    );
  });

  it("requires --base-root to point to an existing directory", async () => {
    const root = await createRoot();
    await createPassProject(root);

    for (const path of [join(root, "missing"), join(root, "package.json")]) {
      const result = await runValidateCi(root, ["--mode", "error", "--base-root", path]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr[0]).toContain(`--base-root "${path}" must be an existing directory`);
      await expectResults(result, {
        status: "tool-error",
        errors: 0,
        warnings: 0,
        mode: "error",
        config: "none",
      });
    }
  });

  it("works with HOME unset, nonexistent, or read-only", { timeout: 20_000 }, async () => {
    const root = await createRoot();
    await createPassProject(root, { files: ["src/**/*.js"] });
    await writeProjectFile(
      root,
      "src/messages.js",
      'formatMessage({ id: "bad", defaultMessage: "{count, plural, one {item}}", description: "Test message" });\n',
    );
    const readOnlyHome = join(root, "read-only-home");
    await mkdir(readOnlyHome);
    await chmod(readOnlyHome, 0o500);

    for (const env of [{}, { HOME: join(root, "missing-home") }, { HOME: readOnlyHome }]) {
      const result = await runValidateCi(root, ["--mode", "error"], env);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toHaveLength(1);
      expect(result.stderr[0]).toContain("formatjs/no-invalid-icu");
      await expectResults(result, {
        status: "findings",
        errors: 1,
        warnings: 0,
        mode: "error",
        config: "config",
      });
    }
  });

  it("reports invalid consumer package metadata and bad non-mode arguments as tool errors", async () => {
    const invalidPackage = await createRoot();
    await writeProjectFile(invalidPackage, "package.json", "[]\n");
    const invalid = await runValidateCi(invalidPackage, ["--mode", "error"]);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr[0]).toContain("Consumer package.json must contain a JSON object");
    await expectResults(invalid, {
      status: "tool-error",
      errors: 0,
      warnings: 0,
      mode: "error",
      config: "none",
    });

    const badArgument = await runValidateCi(await createRoot(), ["--mode", "warn", "--rot", "/x"]);
    expect(badArgument.exitCode).toBe(2);
    expect(badArgument.stderr[0]).toContain("Unknown option '--rot'");
    await expectResults(badArgument, {
      status: "tool-error",
      errors: 0,
      warnings: 0,
      config: "none",
    });

    const badTimeout = await runValidateCi(await createRoot(), [
      "--mode",
      "warn",
      "--timeout-seconds",
      "0",
    ]);
    expect(badTimeout.exitCode).toBe(2);
    expect(badTimeout.stderr[0]).toContain("--timeout-seconds must be a positive integer");
    await expectResults(badTimeout, {
      status: "tool-error",
      errors: 0,
      warnings: 0,
      config: "none",
    });

    const emptyResults = await createRoot();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const emptyResultsExitCode = await runCli(
      ["validate-ci", "--root", emptyResults, "--mode", "warn", "--results-dir", ""],
      {
        cwd: packageRoot,
        env: {},
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
      },
    );
    expect(emptyResultsExitCode).toBe(2);
    expect(stderr[0]).toContain("--results-dir must not be empty");
    expect(stdout[0]).toContain("status=tool-error errors=0 warnings=0 pending=0 config=none");
  });

  it.each(["warn", "error"] as const)(
    "reports an unwritable results directory in %s mode",
    async (mode) => {
      const root = await createRoot();
      await createPassProject(root);
      const resultsFile = join(root, "results-file");
      await writeFile(resultsFile, "not a directory");
      const stdout: string[] = [];
      const stderr: string[] = [];

      const exitCode = await runCli(
        ["validate-ci", "--root", root, "--mode", mode, "--results-dir", resultsFile],
        {
          cwd: packageRoot,
          env: {},
          stdout: (message) => stdout.push(message),
          stderr: (message) => stderr.push(message),
        },
      );

      expect(exitCode).toBe(mode === "warn" ? 0 : 1);
      expect(stderr[0]).toContain("EEXIST");
      expect(stdout[0]).toContain("status=tool-error errors=0 warnings=0 pending=0 config=none");
    },
  );

  it("loads the CLI-owned lint stack for a consumer in another tree without node_modules", async () => {
    const root = await createRoot();
    await writeProjectFile(
      root,
      "package.json",
      JSON.stringify({ peerDependencies: { "react-intl": "^6.0.0" } }),
    );
    await writeProjectFile(
      root,
      "src/valid.ts",
      'formatMessage({ id: "ok", defaultMessage: "Ready." });\n',
    );

    const result = await runValidateCi(root);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toEqual([]);
    await expectResults(result, { status: "pass", errors: 0, warnings: 0, config: "zero-config" });
    await expect(stat(join(root, "node_modules"))).rejects.toThrow();
  });

  it("returns the discovery result directly for configured, zero-config, and empty globs", async () => {
    const configuredRoot = await createRoot();
    await createPassProject(configuredRoot, { files: [] });
    expect(await executeValidateCi(configuredRoot)).toEqual({
      status: "pass",
      config: "config",
      errors: [],
      warnings: [],
    });

    const formatJsRoot = await createRoot();
    await writeProjectFile(
      formatJsRoot,
      "package.json",
      JSON.stringify({ dependencies: { "@formatjs/icu-messageformat-parser": "3.5.20" } }),
    );
    expect(await executeValidateCi(formatJsRoot)).toEqual({
      status: "pass",
      config: "zero-config",
      errors: [],
      warnings: [],
    });

    const invalidRoot = await createRoot();
    await writeProjectFile(invalidRoot, ".github/i18n/catalog-validation.json", "invalid");
    expect(await executeValidateCi(invalidRoot)).toMatchObject({
      status: "tool-error",
      config: "config",
      errors: [],
      warnings: [],
    });
  });
});
