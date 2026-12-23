# Architecture

`hcc-i18n` is the architecture and workflow initiative; this repository is its reusable implementation layer. It is named `i18n-tooling` because it may serve more than one frontend product: HCC is the first consumer, and the tooling should not make every future consumer pretend to be HCC.

## Design rules

- ICU MessageFormat is normative for every catalog adapter. Built-in adapters parse patterns with FormatJS's `@formatjs/icu-messageformat-parser`.
- Initial built-ins target FormatJS descriptor/compiled JSON, and keyed ICU JSON for service errors.
- Catalog-format adapters stay separate from TMS-provider adapters.
- Teams add formats through installed Node packages with stable adapter IDs. A custom adapter may own text parsing/serialization and receives adapter-specific JSON options; GitHub `uses` references are never dynamic.
- Canonical locale catalogs are repository-owned. The TMS is a translation workspace, never a runtime dependency.
- Provider-specific Phrase, APC and webhook behavior belongs behind a future TMS-provider interface.
- English `detail` is the fallback for backend errors; the English source catalog is the fallback for UI messages.
- i18next, Lingui and Django PO conversion are future adapters.

## Terminology

- **Message ID** — stable identifier application code uses for the same translatable message across locales.
- **Locale catalog** — repository-owned set of messages for one locale, keyed by message ID. Its file format is adapter-defined; it is not an ICU resource bundle.
- **Source catalog** — canonical catalog of English source messages; also the fallback for missing or unavailable translations.
- **Target catalog** — locale catalog holding translations of the source messages.
- **ICU MessageFormat pattern** — syntax for message arguments, number/date formatting and plural/select logic. It describes how a message is formatted, not how locale data is stored.
- **ICU resource bundle** — ICU's native locale data container and lookup/fallback model; distinct from our locale catalogs.
- **ICU message catalog** — ICU's separate POSIX-style `ucat` API. Do not use this label for our locale catalogs.
- **TMS (translation management system)** — workspace for translation work; not a runtime dependency or source of truth.
- **Submission reservation** — per repository, base ref and source catalog path, the state record naming the latest Phrase batch. Newer source is submitted only after that batch's final-step Phrase jobs are `COMPLETED`.

## Repository seams

Consumer repositories learn a small interface:

1. Run the reusable validation workflow.
2. Select a catalog-format adapter and provide catalog configuration.
3. Optionally use the Phrase TMS CLI/workflows for source handoff and target reconciliation.

Framework integration, catalog serialization, and TMS-provider behavior are separate concerns. Framework-owned extraction/compilation commands remain in the consumer repository; catalog adapters normalize repository artifacts; TMS-provider adapters own provider-specific APIs and job behavior.

## Catalog adapters

`@redhat-cloud-services/i18n-pipeline` exposes a `CatalogAdapter` interface over a small normalized model:

```ts
interface CatalogAdapter {
  readonly id: string;
  readonly phraseExportCharset?: string;
  parseDocument?(content: string, context: AdapterContext): unknown;
  serializeDocument?(document: unknown, context: AdapterContext): string;
  read(document: unknown, context: AdapterContext): Catalog;
  write(catalog: Catalog, context: AdapterContext): unknown;
}

interface AdapterContext {
  locale: string;
  role: "source" | "target";
  options: Readonly<Record<string, unknown>>;
}
```

The normalized `Catalog` keeps message IDs, ICU patterns, descriptions, and format-specific metadata. Adapters own repository serialization. Optional `parseDocument`/`serializeDocument` codecs handle non-JSON text files; adapters without codecs use JSON defaults. An optional `phraseExportCharset` declares the charset Phrase serializes that format in when exporting a target file (a `TextDecoder` label, default UTF-8); a per-config `sourceCatalog.outputCharset` overrides it to honor a non-default Phrase import setting. Only the Phrase download path uses it, and repository catalogs are always read and written as UTF-8. Adapters do not own framework extraction or TMS credentials.

Built-in adapter IDs:

- **`formatjs-json`** reads FormatJS extracted source descriptors (`id -> {defaultMessage, description}`) and flat compiled target messages (`id -> string`). Phrase target exports may also use descriptor objects; the target reader extracts only `defaultMessage` and the writer emits flat `id -> string` output. This matches `rbac-ui`'s `translation-template.json` and `translations.json` artifacts.
- **`icu-json`** reads/writes flat `message code -> ICU pattern` JSON for service-owned errors. Problem Details carry the same `code`, raw typed `params`, and English `detail` fallback.
- **`java-properties`** / **`qute-properties`** read/write UTF-8 Java `.properties` message bundles, keeping accented characters literal (no `\uXXXX`). They declare `phraseExportCharset: "iso-8859-1"`, the charset Phrase serializes Java `.properties` in by default, so the download is decoded explicitly rather than guessed from UTF-8 validity — a lone-accent ISO-8859-1 export (e.g. `É` + no-break space, bytes `C9 A0`) can itself be valid UTF-8, so a strict-UTF-8 attempt would silently decode it wrong. A consumer whose Phrase import setting exports a different charset sets `sourceCatalog.outputCharset` (e.g. `"utf-8"`) to override it. The serialized output written back to the repository stays UTF-8, so the round-trip ends UTF-8. The codec rejects input Quarkus' reader cannot round-trip (malformed `\uXXXX`, the ambiguous `\{`/`\}` brace escape, values/keys that collide with continuation handling). The two share one implementation and differ only in message dialect, which is fixed by the adapter id: `java-properties` validates and lints as Java MessageFormat/ICU (exactly like `icu-json`); `qute-properties` validates Qute brace syntax, compares Qute placeholders for parity, and skips ICU/CLDR lint, since Qute is not ICU. Use `qute-properties` for Quarkus Qute message bundles and `java-properties` for standard Java bundles. Binding the dialect to the adapter id (rather than a per-side option) means the source and target cannot be validated under different dialects: a consumer selects the dialect once on `sourceCatalog.adapter` and omits `targetAdapter`, which the target inherits.
- **`openapi-problem-details`** reads OpenAPI 3 JSON/YAML component schemas. It extracts code/ICU-message pairs from `x-i18n.message` on a literal `code` property and verifies each ICU argument is a required property of the typed `params` object. Use it as a source adapter and convert to `icu-json`.

The JSON adapters validate ICU syntax using FormatJS's official `@formatjs/icu-messageformat-parser`; the OpenAPI adapter validates extracted patterns and parameter names. Consumers still run their native compiler/extractor: catalog validation does not replace framework compilation or source-code checks.

### Extending catalog formats

Install a Node package that default-exports a `CatalogAdapter`, then map the stable adapter ID in the consumer's `package.json`:

```json
{
  "dependencies": {
    "@acme/i18n-adapter-yaml": "^1.0.0"
  },
  "i18nTooling": {
    "catalogAdapters": {
      "acme-yaml": "@acme/i18n-adapter-yaml"
    }
  }
}
```

The package is loaded at runtime by the Node CLI. Its exported `id` must match the configured ID. Adapter-specific options come from an optional JSON config file and are passed as `context.options`. Optional `parseDocument(content, context)` and `serializeDocument(document, context)` methods let adapters read and write formats such as YAML or PO; without them, the CLI uses JSON. A consumer `package.json` is optional when using only built-in adapters; custom adapter registration requires it. The reusable workflow selects only an adapter ID and config path; it does not dynamically choose GitHub `uses` references or package names.

Django gettext is enabled in `insights-rbac`, but there are no current PO catalogs. The service can keep legacy gettext unchanged and validate its contract-generated keyed ICU JSON through the catalog-only reusable workflow. i18next, Lingui, and PO adapters remain future plugins.

## Runtime and framework tooling

The shared adapter package is compiled TypeScript targeting Node.js 22.18+. Node is the runtime and npm manages repository dependencies; consumers can use npm, Bun, or pnpm. The package uses Node's ESM module loading for installed adapter packages. Framework extraction and compilation remain native to each consumer—for example, FormatJS CLI in a React app.

## TMS workflow

The initial round trip uses direct Phrase TMS API calls; consumer repositories invoke a provider-discriminated `i18n-pipeline tms` command and do not implement Phrase request logic:

```text
consumer framework/extractor
        │
        ▼
PhraseClient
  ├── Platform auth (service-account client credentials or API-token exchange)
  ├── source-job upload + async import tracking
  ├── final-step status reads
  └── target export + download
        │
        ▼
PhraseWorkflow
  ├── exact source digest + durable batch state
  ├── duplicate/ambiguous submission protection
  ├── stale-source detection
  ├── normalized catalog validation
  └── locale-specific PR handoff
        │
        ▼
GitHubPhraseRepository
  ├── CAS-updated records on a dedicated state branch
  └── deterministic translation branches + locale PRs
```

`PhraseWorkflow` is the initial provider implementation, not a claim that Phrase APIs are provider-neutral. Future TMS providers can implement the same orchestration boundary without changing catalog adapters or consumer workflow inputs. Phrase Connectors/APC and webhooks remain deferred. A webhook is only a wake-up signal; reconciliation re-queries Phrase and treats `COMPLETED` on the final workflow level as success.

Submission is serialized per repository, base ref and source catalog path by a submission reservation: a compare-and-swap state record written after the new batch record and before any Phrase job is created. Normally, new identities wait for every locale's final Phrase job to be `COMPLETED`, independent of locale PR approval or merge. Source changes coalesce on the base branch, not in a commit queue. Status lookup failures and uncertain creation outcomes never release the reservation; a batch that failed before creating any job does not hold it. Partial cancellation and other final-job failures still require explicit `--retry-failed` recovery, but submit waits while any final-step job is in progress.

Submit and reconcile share the retirement rule: every configured locale must have one final-step job in `CANCELLED`, and no locale record may be `pr-created`. They use live statuses when available. Reconcile can use stored status for an already-failed locale it does not refresh, but neither path treats an unreadable live status as cancellation. Submit releases a stored `cancelled` or eligible live blocker without changing the old record. Reconcile persists `cancelled` for an `importing` or `ready` batch and reports it without a failure alert. If unchanged source still points to a `ready` record, submit reuses it until reconcile retires it; the following sync creates the next attempt.

The state record is keyed by repository, base ref, exact source bytes, and the Phrase-facing settings; the source commit is recorded but not keyed, so submit normally reuses unchanged source. A `cancelled` batch is never reused for delivery. A `ready` batch remains active while a locale PR is open: reconciliation re-exports that locale from its final Phrase job and updates the same branch when the files change. For FEO, refresh applies the new locale to YAML at the tooling-owned PR branch head. New branches use an immutable base with the submitted source (the submitted commit if current English differs), so base advancement alone does not discard completed work. A batch becomes `completed` after all locales are final and every locale PR is merged or closed; `completed`, `failed`, `superseded`, and `cancelled` batches are not actively reconciled. A closed PR is checked for reopening while its batch remains active. Once a reconcile observes all PRs merged or closed, later reopening does not resume that completed batch. Legacy completed records with an unfinalized open PR are reopened by reconciliation. Each batch is reconciled in isolation. The exact job-create request is never replayed after an ambiguous outcome. After Phrase returns created job parts, submit saves every workflow level, all job UIDs, the async request ID, and `importing` phase before pinned verification. A fresh pinned lookup retries only 404, for at most five attempts over about 60 seconds; if jobs are still missing, the batch remains importing. A stored-job 404 is retryable while the batch is younger than 15 minutes, in any phase; older pinned 404s remain pin mismatches. Empty `creating` and `unknown` records are repaired from the loaded config's project and source filename, querying workflow levels until no new job UIDs appear and deduplicating repeated UIDs (when Phrase omits `workflowStep.workflowLevel`, the lowest queried level is kept). Candidates are chained into creation-time clusters when consecutive timestamps are within five seconds; each effective level must contain exactly one job for every pending Phrase locale and no extras. One complete cluster binds all parts and resumes import polling without an async request ID. Reconcile recovery queries only records whose stored project and source filename match the loaded config; ordinary reconciliation still processes other records in the shared state directory. With zero unclaimed candidate jobs, the batch stays retrying until it is 15 minutes old, then reconcile fails it and submit creates the next attempt. The batch is voided only when Phrase has no candidate jobs. Candidates that are partial, have extra locales, disagree between workflow levels, contain duplicate locales within a cluster, or yield more than one matching cluster fail closed without changing state; the error lists each candidate's UID, locale, and creation time and tells the operator to move unrelated jobs to the Phrase recycle bin. Reconciliation verifies the source at its pinned commit, selects a matching immutable PR base, validates every downloaded target against the pinned source, and opens one PR per locale with a concise findings status line in its description, even when catalog validation fails. A 🌐 Translation check comment contains the structured error and warning tables; changed findings, batch, or final job add a new report, and comment failures remain retryable. Invalid catalogs are retained for review without updating generated FEO YAML. Later corrections update the same PR and its report; jobs remain `COMPLETED`. PRs follow the [findings-driven readiness policy](phrase-operations.md#locale-pull-requests). Reconciliation downloads afresh after an interrupted export rather than reusing a possibly consumed one-time request ID.

Locale branch refresh eligibility is anchored to the latest recorded tooling ancestor. A later branch head, such as a merge from the base branch, remains eligible for re-export only when every managed output has the same Git tree entry mode and object SHA as at that ancestor. A mismatch blocks refresh without falling back to older exports, preserving reviewer reverts and file-type changes. A managed path absent at both revisions is unchanged and may be created; absence at only one revision still blocks refresh. Updates are parented on the actual branch head and use non-force ref writes, preserving unrelated commits and rejecting concurrent branch movement. Reviewer edits to managed catalogs or generated files still block re-export, including generated YAML omitted from an invalid export's write-set. Refreshing above unowned commits permanently marks the PR to stay open during supersession, using the existing reviewer-commit flag: a new tooling-owned head does not grant permission to discard earlier reviewer work. When a retry batch takes over an existing PR from its parent batch, it retains the reviewer-commit flag if either batch has it, even when the tooling SHA is unchanged. PRs flagged for reviewer commits still receive the replacement notice; failed comment delivery is attempted again on later reconciliation runs, but these PRs are never automatically closed.

The first creation of each locale PR best-effort assigns the GitHub users who changed its source input since the previous matching batch, using the hub's fallback assignees when none can be assigned; state retries transient failures without repeating completed assignments.

When a newer source batch opens a locale PR, reconciliation closes matching locale PRs from earlier batches (still `ready`, or `superseded`) unless their heads contain reviewer commits, or the replacement lacks one of their translations; those PRs stay open with a notice. A translation counts as lacking when its English is unchanged between the two batches, it differs from the English, it has no validation error, and the replacement's catalog has a different value. Such a PR is checked again on every reconcile and closes, with a second notice, once the replacement carries the same translations. The replacement's catalog is read at its head while it is open and at its merge commit once merged, so reviewer changes to it count; a replacement closed without merging carries nothing, and the older PR stays open. Each run inspects at most five superseded PRs per locale, least recently inspected first, so PRs that stay open cannot keep older ones from being checked.

In `tms reconcile`, neither translation-validation findings nor batch retirement fail the command. GitHub Actions emits warning annotations for invalid translations alongside the PR's 🌐 Translation check comment and one informational notice per retired batch. `failed` and `retrying` results still exit 1.

The reusable submit and reconcile workflows use protected environment secrets for Phrase credentials (a user's Platform API token, preferably a dedicated technical user's; Phrase Service Accounts cannot create jobs, so submit cannot use them) and either the run-scoped `GITHUB_TOKEN` for the calling repository or an optional GitHub App token scoped to the target repository for GitHub operations. Consumer-owned callers use their own App; hub callers use the hub App installed on each target consumer. They do not auto-merge or add consumer-specific schedules/configuration. In `GITHUB_TOKEN` mode, GitHub may hold `pull_request` checks from a bot-created PR for maintainer approval; generated PRs must not be assumed to have immediately running checks.

An unmapped workflow-call secret name arrives empty, so every caller must map each name it uses, even when its value is in the protected environment passed as `environment`. The called job's environment secret takes precedence over the mapped caller value. For example:

```yaml
secrets:
  PHRASE_PLATFORM_API_TOKEN: ${{ secrets.PHRASE_PLATFORM_API_TOKEN }}
```

Map any selected service-account or `APP_*` names the same way. Never use `secrets: inherit`.

## Reusable workflow

The GitHub workflow reads the tooling `.nvmrc` by default, retains `node-version` as a consumer override, and uses npm for the tooling workspace while supporting npm (default), Bun, or pnpm for consumer dependency installation. With `validation-config`, it invokes `i18n-pipeline validate-project` directly; a JSON plan declares catalog paths, adapters, locale contexts, and generated-file sync commands. Each generator runs with an argument array (no shell) and writes to a temporary output path for comparison. Otherwise, the workflow runs `validation-command` through the selected consumer package manager. Non-JavaScript consumers set `catalog-only: true` to skip consumer dependency installation and FormatJS source lint while retaining the shared catalog checks. Simple commands can continue using adapter ID, path, role, locale, and optional JSON config through `I18N_CATALOG_*` environment variables.

Workflow inputs are not interpolated into shell code, and a format adapter ID never selects a dynamic GitHub `uses` reference. Custom adapter packages must be installed and pinned by the consumer environment. `tms submit` and `tms reconcile` run with Phrase and GitHub write credentials, so they [load only built-in adapters](../packages/i18n-pipeline/README.md#custom-adapters).

## Deliberate non-goals

- No runtime TMS lookup.
- No translation service in the browser.
- No mandatory shared message catalog for ordinary application UI.
- No PO/POT format as the canonical repository artifact.
- No direct coupling between frontend applications and Phrase API details.
