# Validation baseline

Use this reference when creating or updating the validation config. Create new configuration under `i18n/` (`i18n/catalog-validation.json`, and `i18n/phrase-tms.json` for the Phrase track). Keep `.github/i18n/` only when the repository already has its configuration there; never keep both locations.

## Check the source input

- **Compatible catalog exists:** inspect its IDs, translator context, and placeholder and plural syntax. Use it as the source input; wire an existing generator when there is one.
- **Extractor exists but its output is not committed:** run the repository's extractor during inspection into a temporary path. If the output is compatible, plan to commit the generated source catalog and validate regeneration.
- **Neither a compatible app catalog nor a working extractor:** report app-catalog validation and Phrase as blocked, and ask for a sample export with stable IDs, context, and any placeholders or plurals. If the messages are inline only, recommend a separate extraction change that moves a small batch into the app's message API and proves the generated catalog. Onboarding reuses the app's extractor; it does not discover and migrate hardcoded strings. Continue only with independently ready inputs, such as FEO or OpenAPI.

## Choose checks for the catalog format

The config requires `version: 1` and a `checks` array. Each check has a `source` catalog and a `targets` array. Catalog entries use repository-relative `path`, `adapter`, and `locale`; adapter-specific `options` are optional.

- **FormatJS:** use `formatjs-json` for the descriptor source catalog and compiled flat message catalogs. Compare the source catalog to compiled English and any non-Phrase catalogs. If Phrase supplies targets, point `tmsConfig` at `phrase-tms.json`; do not duplicate its locale list.
- **Keyed ICU JSON:** use `icu-json` for both source and target flat `message-id: pattern` files. Do not configure JavaScript `sourceLint` for a repository with no JavaScript messages.
- **OpenAPI Problem Details:** use the source-only `openapi-problem-details` adapter on the OpenAPI 3 YAML or JSON file. It requires component schemas whose `code` has one string `const` or `enum` and an `x-i18n.message`; the schema must require a typed `params` object, and every ICU argument must be a required property of it. Local component `$ref` and `allOf` composition are supported. With no checked-in derived catalog, use `targets: []`. If a derived ICU catalog is committed, compare it as an `icu-json` target to check IDs and ICU arguments. To also require exact generated-output parity, add a `generated` entry that runs `convert`; use a repository-owned generator script if the selected CLI is available only through `I18N_PIPELINE_CLI`, so the config does not assume a global executable.

## Declare generators and directories

`generated` entries compare each checked-in file to output from a command and argument array. The command runs without a shell; include `{output}` in `args` so it writes to the validator's temporary path. With an `adapter`, also set `locale` and `role` (`source` or `target`). Without an adapter, the files are compared as plain JSON, which fits a locale-keyed runtime aggregate. `updateCommand` is only a failure hint.

Use the repository's own extract, compile, and aggregate scripts. Confirm that each honors the output argument without touching tracked files. FormatJS CLI options accept a second `--out-file`; use the package script with `-- --out-file {output}`. Do not copy generator arguments when the package script can be reused.

When a generator cannot write elsewhere, because its script hard-codes the output path, add an output option to that script (for example `--out-file <path>`) that keeps the current default, in the validation unit. When an extractor writes the source catalog to an ignored path such as `build/`, point it at a committed path, normally `locales/translation-template.json`, and update every script that reads it; name the change in the plan.

Add `catalogDirectories` for every directory holding catalogs. The default extension is `.json`. Every catalog file in those directories must be declared by `checks`, `tmsConfig`, `generated`, or FEO config. This catches undeclared locale files.

## Scope source lint

`sourceLint` is optional and is ignored by `validate-project`; `validate-ci` uses it to opt into source lint. `files` accepts repository-relative globs and defaults to `src/**/*.{js,jsx,ts,tsx}`. Scope it to files that declare messages if the default glob catches imports or unrelated inline messages. `ignores` accepts positive repository-relative glob patterns applied as ESLint global ignores; use it to keep stories, tests and `src/__mocks__/` out of source lint (negated `!` patterns are rejected — put only positive patterns in `ignores`). Set `catalog` only when a committed explicit-ID source catalog should be enforced. Omitting `catalog` keeps ICU and translatability checks while disabling the missing-ID rule. The missing-ID rule statically resolves message references through imports, `defineMessages`/`defineMessage` constants, records of message references (including runtime-indexed lookups), conditional and logical expressions over references, const aliases of lookups, and TypeScript assertion wrappers (`as const`, `satisfies`, `!`, angle-bracket assertions); anything else at a call site is reported as uninspectable.

Without a config, a declared `react-intl` or `@formatjs/*` dependency enables zero-config ICU lint over `src/**/*.{js,jsx,ts,tsx}`. It checks the four ICU error rules but does not enforce message IDs. With configured `sourceLint`, the same four ICU rules run at error severity and translatability rules run as warnings. A configured `sourceLint.catalog` also checks message IDs against that catalog.

## Run it on pull requests

The i18n-hub and standalone Phrase callers only submit and reconcile; neither checks pull requests. A repository sees validation errors on its PRs, including the locale PRs Phrase opens, only through its own caller. Add `.github/workflows/locale-validation.yml` from `assets/workflows/` next to this `references/` folder. It calls `RedHatInsights/i18n-tooling/.github/workflows/i18n-validate.yml` on changes to the validation config, the source and locale catalogs, message source files, package scripts, and generators. Set its `validation-config` to the repository's config, and make its `paths` cover the caller workflow file itself and every file the validation config reads: the config itself, each catalog and generated file, each `catalogDirectories` entry as `<dir>/**`, every `sourceLint` file, every `feo` template, and the scripts, input files, and lockfile behind each generator. Take a generator's inputs from its command: `formatjs extract ./src/*.js` reads `src/*.js`, not only the file that holds the messages. The caller is written in the baseline unit, but the config grows in later units: the Phrase unit adds the target locale directory (for example `messages/**`, where Phrase's locale PRs write), and the FEO unit adds `deploy/frontend.yaml` and `deploy/locales/**`. Each of those units updates the caller's `paths` in the same commit. Before the final report, compare the caller's `paths` with every path the final config reads.

With `validation-config`, the reusable workflow runs `validate-ci --mode error --config <path>`: source lint comes only from the config's `sourceLint`, and findings appear as pull request annotations. Set only these inputs:

- `package-manager`: the repository's installer (`npm`, `bun` or `pnpm`).
- `validation-config`: the config path.
- `node-version`: the Node release from the package-manager rule in SKILL.md, when it differs from the tooling default; write it in the quote style of the repository's formatter config.
- `catalog-only`: leave it off when the config has a `feo` entry or a generator that needs the repository's dependencies, since it skips the dependency install and with it the FEC schema check. Turn it on only for a repository with no JavaScript sources.

Leave out `catalog-adapter`, `catalog-path`, `catalog-role`, `catalog-locale`, `catalog-config` and `source-glob`: they apply only to callers without a config. This needs an i18n-tooling pin that runs `validate-ci` for configs; an older pin lints `source-glob` against `catalog-path` instead.

Every consumer caller uses top-level `permissions: {}` and grants each job only the permissions it needs.

## Choose the workflow pin

- **Hub:** read `.github/workflows/sync-consumer.yml` from the default branch of `RedHatInsights/i18n-hub`. Use the same reviewed SHA that both shared Phrase workflows use, not the head of i18n-tooling's default branch. If the hub is inaccessible or the two pins disagree, ask a hub maintainer for a verified common pin before marking the workflow ready.
- **Standalone or validation only (not hub-managed):** pin the reviewed head commit of i18n-tooling's default branch. Resolve the branch with `gh api repos/RedHatInsights/i18n-tooling --jq .default_branch` rather than assuming `main`. Use the same tooling SHA for the validation and standalone Phrase callers added or updated together.

Check the config fields and lint behavior against the chosen SHA. The reusable workflow builds the CLI from that revision, so a matching CLI version alone does not prove compatibility. For example, omit `sourceLint.ignores` if the pin does not support it; if a required feature is missing in hub mode, request a hub pin update before using it instead of advancing the consumer pin independently.

If no usable pin can be verified, keep the `<reviewed-commit-sha>` marker and list replacing it as a blocker; the caller is not ready to run. Once a real commit is pinned, delete the asset's `zizmor: ignore[unpinned-uses]` comment, which only covers the marker.

## Prove the plan and use the documented traps

Run `i18n-pipeline validate-ci --mode error` with the consumer root as the working root or with `--root <consumer-dir>`. Error mode exits 1 for error findings or tool errors and 0 for warning-only findings. `warn` mode exits 0 even when findings exist.

Temporarily introduce one failure for each configured catalog comparison, generated entry, FEO entry, and declared catalog directory. One break can fail more than one check (a plural without `other` also fails the generated catalog the extractor parses); that still proves the check, so note it rather than hunting for an isolated failure. With `tmsConfig`, also rename an argument in one message a Phrase target file shares with the source; an unknown or missing key in a Phrase target is pending, not a failure. A configuration whose only catalog is FEO (`"checks": []`) is proved through its `feo` entry: drift one English value in the template, add an undeclared locale file, and give a locale file an unknown key. Also exercise `sourceLint` when it is configured. Examples from consumer onboarding are deleting a message from a target, changing a generated aggregate, and adding an undeclared `xx.json`. For FEO, make one English or locale value drift. For source lint, remove the `other` branch of a plural in a descriptor inside a `defineMessages` call or a `formatMessage` argument; the linter does not read plain objects, so a break elsewhere passes and proves nothing. Save each original file's exact content and restore it immediately; do not leave test breaks in the working tree.

Check the consumer's normal build hooks and test imports as well as the CLI result. A prebuild that regenerates an aggregate can hide stale checked-in data, and tests may import that checked-in aggregate directly. A wildcard script runner such as `npm-run-all translations:*` picks up `translations:validate`; replace the wildcard with its current scripts as [SKILL.md](../SKILL.md#resolve-and-check-the-cli-first) describes, and do not rely on `prestart` to run before a differently named start script.
