import path from "node:path";
import { fileURLToPath } from "node:url";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { describe, it } from "vitest";
import rule from "../src/rules/no-missing-default-catalog-entry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const catalog = path.join(here, "fixtures/en.json");

const valid = [
  {
    code: "formatMessage({ id: 'example.title' });",
    options: [{ catalog }],
  },
  {
    code: "formatMessage({ 'id': 'example.title' });",
    options: [{ catalog }],
  },
  {
    code: "intl['formatMessage']({ id: 'example.title' });",
    options: [{ catalog }],
  },
  {
    code: "other({ id: 'example.missing' });",
    options: [{ catalog }],
  },
  {
    code: "intl.getMessage({ id: 'example.missing' });",
    options: [{ catalog }],
  },
  {
    code: "defineMessages({ count: { id: 'example.count', defaultMessage: 'x' } });",
    options: [{ catalog }],
  },
  {
    code: "defineMessages({ page: { header: { id: 'example.title' } } });",
    options: [{ catalog }],
  },
  {
    code: "const messages = defineMessages({ title: { id: 'example.title' } }); intl.formatMessage(messages.title);",
    options: [{ catalog }],
  },
  {
    code: "const messages = defineMessages({ title: { id: 'example.title' } }); <FormattedMessage {...messages.title} />;",
    options: [{ catalog }],
  },
  {
    code: 'import { messages } from "./messages"; intl.formatMessage(messages.title);',
    options: [{ catalog }],
  },
  {
    code: 'import { messages } from "@/i18n/messages"; intl.formatMessage(messages.title);',
    options: [{ catalog }],
  },
  {
    code: 'import { messages } from "#messages"; intl.formatMessage(messages.title);',
    options: [{ catalog }],
  },
  {
    code: 'import { messages } from "my-app/messages"; intl.formatMessage(messages.title);',
    options: [{ catalog }],
  },
  {
    code: "const unused = 1;",
    options: [{ catalog: path.join(here, "fixtures/missing.json") }],
  },
  {
    code: "intl.formatMessage({ id: `example.title` });",
    options: [{ catalog }],
  },
  {
    code: '<FormattedMessage id="example.title" />;',
    options: [{ catalog }],
  },
  {
    code: '<Intl.FormattedMessage id="example.title" />;',
    options: [{ catalog }],
  },
  {
    code: "const messages = defineMessages({ a: { id: 'example.title' }, b: { id: 'example.count' } }); intl.formatMessage(flag ? messages.a : messages.b);",
    options: [{ catalog }],
  },
  {
    code: "const messages = defineMessages({ a: { id: 'example.title' }, b: { id: 'example.count' } }); <FormattedMessage {...(flag ? messages.a : messages.b)} />;",
    options: [{ catalog }],
  },
  {
    code: "const messages = defineMessages({ a: { id: 'example.title' }, b: { id: 'example.count' } }); intl.formatMessage(flag ? (other ? messages.a : messages.b) : messages.a);",
    options: [{ catalog }],
  },
  {
    code: "import { messages } from './messages'; intl.formatMessage(flag ? messages.a : messages.b);",
    options: [{ catalog }],
  },
  {
    code: "const messages = defineMessages({ title: { id: 'example.title' } }); const HELPERS = { error: messages.title, warn: messages.title }; intl.formatMessage(HELPERS['error']);",
    options: [{ catalog }],
  },
  {
    code: "const messages = defineMessages({ title: { id: 'example.title' }, count: { id: 'example.count' } }); const HELPERS = { error: messages.title, warn: messages.count }; intl.formatMessage(HELPERS[getResult()]);",
    options: [{ catalog }],
  },
  {
    code: "const messages = defineMessages({ title: { id: 'example.title' } }); const HELPERS = { error: messages.title }; intl.formatMessage(HELPERS.error);",
    options: [{ catalog }],
  },
  {
    code: "const titleMessages = { title: { id: 'example.title', defaultMessage: 'Name' } } as const; intl.formatMessage(titleMessages.title);",
    options: [{ catalog }],
  },
  {
    code: "const messages = { title: { id: 'example.title' } as const }; intl.formatMessage(messages.title);",
    options: [{ catalog }],
  },
  {
    code: "const messages = { title: ((<object>{ id: 'example.title' }) satisfies object)! }; intl.formatMessage(messages.title);",
    filename: "messages.ts",
    options: [{ catalog }],
  },
  {
    code: "const title = { id: 'example.title' }; const HELPERS = { error: title! }; intl.formatMessage(HELPERS[key]);",
    options: [{ catalog }],
  },
  {
    code: "const LABELS = { a: { id: 'example.title' }, b: { id: 'example.count' } } satisfies Record<string, object>; intl.formatMessage(flag ? LABELS.a : LABELS.b);",
    options: [{ catalog }],
  },
  {
    code: "const messages = defineMessages({ title: { id: 'example.title' } }); const LABELS = { a: messages.title, b: messages.title }; const label = flag ? LABELS[getStatus()] : messages.title; intl.formatMessage(label);",
    options: [{ catalog }],
  },
  {
    code: "const messages = defineMessages({ title: { id: 'example.title' } }); const message = { 'export-custom': messages.title, tags: messages.title }[stage]; intl.formatMessage(message);",
    options: [{ catalog }],
  },
  {
    code: "const messages = defineMessages({ title: { id: 'example.title' } }); const displayNames = { high: messages.title }; const label = displayNames[severity] ?? messages.title; intl.formatMessage(label);",
    options: [{ catalog }],
  },
  {
    code: "const messages = defineMessages({ title: { id: 'example.title' }, count: { id: 'example.count' } }); const message = { custom: messages.title, tags: messages.count }[stage]; intl.formatMessage(message);",
    options: [{ catalog }],
  },
];

const invalid = [
  {
    code: "const titleMessages = { title: { id: 'example.missing', defaultMessage: 'Name' } } as const; intl.formatMessage(titleMessages.title);",
    options: [{ catalog }],
    errors: [{ messageId: "missingEntry" }],
  },
  {
    code: "const messages = defineMessages({ title: { id: 'example.title' } }); const message = { custom: getDescriptor(), tags: messages.title }[stage]; intl.formatMessage(message);",
    options: [{ catalog }],
    errors: [{ messageId: "missingId" }],
  },
  {
    code: "const messages = defineMessages({ a: { id: 'example.title' }, b: { id: 'example.missing' } }); intl.formatMessage(flag ? messages.a : messages.b);",
    options: [{ catalog }],
    errors: [{ messageId: "missingEntry" }],
  },
  {
    code: "const messages = defineMessages({ a: { id: 'example.title' }, b: { id: 'example.count' } }); intl.formatMessage(flag ? messages.a : getDescriptor());",
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "const messages = defineMessages({ title: { id: 'example.missing' } }); const HELPERS = { error: messages.title }; intl.formatMessage(HELPERS[getResult()]);",
    options: [{ catalog }],
    errors: [{ messageId: "missingEntry" }],
  },
  {
    code: "const missing = { id: 'example.missing' }; const HELPERS = { error: missing }; intl.formatMessage(HELPERS[key]);",
    options: [{ catalog }],
    errors: [{ messageId: "missingEntry" }],
  },
  {
    code: "function render(descriptor) { const HELPERS = { error: descriptor }; intl.formatMessage(HELPERS[key]); }",
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "const HELPERS = { error: getDescriptor() }; intl.formatMessage(HELPERS[getResult()]);",
    options: [{ catalog }],
    errors: [{ messageId: "missingId" }],
  },
  {
    code: "formatMessage({ id: 'example.missing' });",
    options: [{ catalog }],
    errors: [{ messageId: "missingEntry" }],
  },
  {
    code: "defineMessages({ page: { header: { id: 'example.missing' } } });",
    options: [{ catalog }],
    errors: [{ messageId: "missingEntry" }],
  },
  {
    code: "const messages = defineMessages({ title: { id: 'example.missing' } }); intl.formatMessage(messages.title);",
    options: [{ catalog }],
    errors: [{ messageId: "missingEntry" }],
  },
  {
    code: "formatMessage({ defaultMessage: 'New message' });",
    options: [{ catalog }],
    errors: [{ messageId: "missingId" }],
  },
  {
    code: "formatMessage({ ['id']: 'example.title' });",
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "formatMessage({ id: 'example.title', ...metadata });",
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "formatMessage({ id: 'example.title', id: 'example.title' });",
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "formatMessage({ id: 'example.title', ['id']: 'example.missing' });",
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "formatMessage(getMessageDescriptor());",
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "formatMessage(messageDescriptor);",
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "const messages = { title: { id: 'example.missing' } }; intl.formatMessage(messages.title);",
    options: [{ catalog }],
    errors: [{ messageId: "missingEntry" }],
  },
  {
    code: "const messages = { title: { id: 'example.missing' } as const }; intl.formatMessage(messages.title);",
    options: [{ catalog }],
    errors: [{ messageId: "missingEntry" }],
  },
  {
    code: "const message = defineMessage({ id: 'example.missing' }); intl.formatMessage(message);",
    options: [{ catalog }],
    errors: [{ messageId: "missingEntry" }],
  },
  {
    code: "formatMessage(messages[messageId]);",
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "defineMessages({ count: { defaultMessage: 'New message' } });",
    options: [{ catalog }],
    errors: [{ messageId: "missingId" }],
  },
  {
    code: "defineMessages(descriptors);",
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "defineMessages({ ...descriptors });",
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "defineMessages({ count: getDescriptor() });",
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "formatMessage(...descriptors);",
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "formatMessage({ id: messageId });",
    options: [{ catalog }],
    errors: [{ messageId: "dynamicId" }],
  },
  {
    code: "formatMessage({ id: `example.${suffix}` });",
    options: [{ catalog }],
    errors: [{ messageId: "dynamicId" }],
  },
  {
    code: '<FormattedMessage id="example.missing" />;',
    options: [{ catalog }],
    errors: [{ messageId: "missingEntry" }],
  },
  {
    code: '<FormattedMessage defaultMessage="New message" />;',
    options: [{ catalog }],
    errors: [{ messageId: "missingId" }],
  },
  {
    code: "<FormattedMessage id={messageId} />;",
    options: [{ catalog }],
    errors: [{ messageId: "dynamicId" }],
  },
  {
    code: "<FormattedMessage {...props} />;",
    options: [{ catalog }],
    errors: [{ messageId: "missingId" }],
  },
  {
    code: '<FormattedMessage id="example.title" {...props} />;',
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: '<FormattedMessage id="example.title" id="example.title" />;',
    options: [{ catalog }],
    errors: [{ messageId: "uninspectableDescriptor" }],
  },
  {
    code: "formatMessage({ id: 'example.title' });",
    options: [{ catalog: path.join(here, "fixtures/missing.json") }],
    errors: [{ messageId: "missingCatalog" }],
  },
  {
    code: "formatMessage({ id: 'example.title' });",
    options: [{ catalog: path.join(here, "fixtures/invalid.txt") }],
    errors: [{ messageId: "missingCatalog" }],
  },
  {
    code: "formatMessage({ id: 'example.title' });",
    options: [{ catalog: path.join(here, "fixtures/not-an-object.txt") }],
    errors: [{ messageId: "missingCatalog" }],
  },
];

describe("no-missing-default-catalog-entry", () => {
  it("checks supported FormatJS call forms", () => {
    const tester = new RuleTester({
      languageOptions: {
        parser: tseslint.parser,
        ecmaVersion: 2022,
        sourceType: "module",
        parserOptions: { ecmaFeatures: { jsx: true } },
      },
    });
    tester.run("no-missing-default-catalog-entry", rule, { valid, invalid });
  });
});
