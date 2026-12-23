import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  CatalogAdapterRegistry,
  CatalogFormatError,
  checkCatalogs,
  convertCatalog,
  decodePhraseExport,
  lintSourceCatalog,
  parsePhraseExport,
} from "../src/index.js";

describe("Catalog adapters", () => {
  it("round-trips extracted source descriptors and descriptions", async () => {
    const source = JSON.parse(
      await readFile(
        new URL("./fixtures/rbac-ui/translation-template.json", import.meta.url),
        "utf8",
      ),
    );
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("formatjs-json");

    const catalog = adapter.read(source, context);

    expect(catalog.messages.accessManagementDoc?.pattern).toBe("Understanding access management");
    expect(catalog.messages.accessOrigin?.description).toEqual({
      text: "Label for the source of access",
      context: "Settings page",
    });
    expect(adapter.write(catalog, context)).toEqual(source);
  });

  it("preserves additional FormatJS descriptor metadata", () => {
    const source = {
      greeting: {
        defaultMessage: "Hello {name}",
        description: "Welcome",
        customMetadata: { owner: "identity", priority: 2 },
      },
    };
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("formatjs-json");

    const catalog = adapter.read(source, context);

    expect(catalog.messages.greeting?.metadata).toEqual({
      customMetadata: { owner: "identity", priority: 2 },
    });
    expect(adapter.write(catalog, context)).toEqual(source);
  });

  it("round-trips compiled target messages as a flat ID-to-string map", async () => {
    const target = JSON.parse(
      await readFile(new URL("./fixtures/rbac-ui/translations.json", import.meta.url), "utf8"),
    );
    const context = { locale: "es", role: "target" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("formatjs-json");

    const catalog = adapter.read(target, context);

    expect(catalog.messages.accessManagementDoc?.pattern).toBe("Comprender la gestión de acceso");
    expect(adapter.write(catalog, context)).toEqual(target);
  });

  it("flattens Phrase-exported FormatJS descriptors into target strings", () => {
    const phraseTarget = {
      greeting: {
        defaultMessage: "Bonjour {name}",
        description: "Greeting",
      },
      accessOrigin: {
        defaultMessage: "Origine d’accès",
        description: { context: "Settings page", text: "Label for the source" },
      },
    };
    const context = { locale: "fr", role: "target" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("formatjs-json");

    const catalog = adapter.read(phraseTarget, context);

    expect(catalog.messages.greeting?.pattern).toBe("Bonjour {name}");
    expect(catalog.messages.accessOrigin?.pattern).toBe("Origine d’accès");
    expect(adapter.write(catalog, context)).toEqual({
      greeting: "Bonjour {name}",
      accessOrigin: "Origine d’accès",
    });
  });

  it("round-trips keyed ICU JSON and preserves plural patterns", async () => {
    const source = JSON.parse(
      await readFile(new URL("./fixtures/insights-rbac/i18n-en.json", import.meta.url), "utf8"),
    );
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("icu-json");

    const catalog = adapter.read(source, context);

    expect(catalog.messages["insights-rbac.role.count"]?.pattern).toBe(
      "{count, plural, one {# role} other {# roles}}",
    );
    expect(adapter.write(catalog, context)).toEqual(source);
  });

  it("converts FormatJS descriptors to keyed ICU JSON through the public adapter seam", () => {
    const source = {
      greeting: { defaultMessage: "Hello {name}", description: "Welcome" },
    };
    const registry = new CatalogAdapterRegistry();
    const context = { locale: "en", role: "source" as const, options: {} };

    const converted = convertCatalog(
      source,
      registry.get("formatjs-json"),
      registry.get("icu-json"),
      context,
      context,
    );

    expect(converted).toEqual({ greeting: "Hello {name}" });
  });

  it("rejects empty message IDs", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const registry = new CatalogAdapterRegistry();

    expect(() =>
      registry.get("formatjs-json").read({ "": { defaultMessage: "Hello" } }, context),
    ).toThrowError(CatalogFormatError);
    expect(() => registry.get("icu-json").read({ "": "Hello" }, context)).toThrowError(
      CatalogFormatError,
    );
  });

  it("validates ICU syntax in FormatJS default messages", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("formatjs-json");

    expect(() =>
      adapter.read({ greeting: { defaultMessage: "Hello {name" } }, context),
    ).toThrowError(CatalogFormatError);
  });

  it("rejects malformed ICU patterns and identifies the catalog message", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("icu-json");
    const read = () => adapter.read({ greeting: "Hello {name" }, context);

    expect(read).toThrowError(CatalogFormatError);
    expect(read).toThrowError(/icu-json message "greeting" has invalid ICU syntax/);
  });

  it("round-trips Java .properties with UTF-8 accents and named placeholders", () => {
    const source = [
      "# Managed file",
      "integrationDisabledTitle=Intégration désactivée",
      "integrationDisabledHttp4xx=L'intégration {integrationLink} a répondu {statusCode}.",
      "",
      "integrationsButtonLabel=Integrations",
    ].join("\n");
    const context = { locale: "fr", role: "target" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("java-properties");

    const document = adapter.parseDocument!(source, context);
    const catalog = adapter.read(document, context);

    expect(catalog.messages.integrationDisabledTitle?.pattern).toBe("Intégration désactivée");
    expect(catalog.messages.integrationDisabledHttp4xx?.pattern).toBe(
      "L'intégration {integrationLink} a répondu {statusCode}.",
    );

    const serialized = adapter.serializeDocument!(adapter.write(catalog, context), context);
    expect(adapter.parseDocument!(serialized, context)).toEqual(document);
    expect(serialized).toContain("integrationDisabledTitle=Intégration désactivée");
  });

  it("declares ISO-8859-1 as the .properties Phrase export charset", () => {
    const registry = new CatalogAdapterRegistry();

    expect(registry.get("qute-properties").phraseExportCharset).toBe("iso-8859-1");
    expect(registry.get("java-properties").phraseExportCharset).toBe("iso-8859-1");
  });

  it("decodes a Phrase ISO-8859-1 .properties export, not lenient UTF-8", () => {
    const adapter = new CatalogAdapterRegistry().get("qute-properties");
    // Phrase exports Java .properties as ISO-8859-1: é is a lone 0xE9 byte, invalid UTF-8.
    const text = "integrationDisabledTitle=Intégration désactivée";
    const latin1 = new Uint8Array(Buffer.from(text, "latin1"));

    const decoded = decodePhraseExport(latin1, adapter);

    expect(decoded).toBe(text);
    expect(decoded).not.toContain("�");
  });

  it("decodes ISO-8859-1 bytes that are also valid UTF-8 with the explicit charset", () => {
    // Regression for the unsound "strict UTF-8, else Latin-1" heuristic: ISO-8859-1
    // "É" (0xC9) followed by a no-break space (0xA0) is the valid UTF-8 sequence for U+0260
    // "ɠ", so a strict-UTF-8 decode accepts it silently and the Latin-1 fallback never runs.
    const adapter = new CatalogAdapterRegistry().get("qute-properties");
    const latin1 = new Uint8Array(Buffer.from("status=ACTIVÉ !", "latin1"));

    const decoded = decodePhraseExport(latin1, adapter);

    expect(decoded).toBe("status=ACTIVÉ !");
    expect(decoded).not.toContain("ɠ");
  });

  it("decodes ISO-8859-1 control bytes as Latin-1, not Windows-1252", () => {
    // `TextDecoder("iso-8859-1")` is really Windows-1252, which maps 0x85 to "…" (U+2026).
    // True ISO-8859-1 maps 0x85 to U+0085, so decode .properties bytes via Node's "latin1".
    const adapter = new CatalogAdapterRegistry().get("qute-properties");
    const bytes = new Uint8Array([0x6b, 0x3d, 0x85]); // "k=" + byte 0x85

    const decoded = decodePhraseExport(bytes, adapter);

    expect(decoded).toBe("k=\u0085");
    expect(decoded).not.toContain("…");
  });

  it("honors a configured outputCharset override for a UTF-8 Phrase export", () => {
    const adapter = new CatalogAdapterRegistry().get("qute-properties");
    // A consumer whose Phrase import setting is configured UTF-8: é is the 2-byte C3 A9.
    const utf8 = new Uint8Array(Buffer.from("integrationDisabledTitle=Intégration", "utf8"));

    // Without the override the .properties default (ISO-8859-1) would mojibake it...
    expect(decodePhraseExport(utf8, adapter)).toContain("Ã©");
    // ...and the explicit outputCharset decodes it correctly.
    expect(decodePhraseExport(utf8, adapter, "utf-8")).toBe("integrationDisabledTitle=Intégration");
  });

  it("rejects an unsupported outputCharset", () => {
    const adapter = new CatalogAdapterRegistry().get("qute-properties");

    expect(() => decodePhraseExport(new Uint8Array([0x61]), adapter, "no-such-charset")).toThrow(
      CatalogFormatError,
    );
  });

  it("parses a Phrase ISO-8859-1 export end to end through parsePhraseExport", () => {
    const adapter = new CatalogAdapterRegistry().get("qute-properties");
    const context = { locale: "fr", role: "target" as const, options: {} };
    const latin1 = new Uint8Array(
      Buffer.from(
        [
          "integrationDisabledTitle=Intégration désactivée",
          "integrationDisabledLatestError=La dernière erreur était : {errorDetails}.",
        ].join("\n"),
        "latin1",
      ),
    );

    const catalog = adapter.read(parsePhraseExport(latin1, adapter, context), context);

    expect(catalog.messages.integrationDisabledTitle?.pattern).toBe("Intégration désactivée");
    expect(catalog.messages.integrationDisabledLatestError?.pattern).toBe(
      "La dernière erreur était : {errorDetails}.",
    );
  });

  it("decodes a Phrase export as UTF-8 for adapters without an explicit charset", () => {
    const adapter = new CatalogAdapterRegistry().get("icu-json");
    const bytes = new Uint8Array(Buffer.from('{"greeting":"Café"}', "utf8"));

    expect(adapter.phraseExportCharset).toBeUndefined();
    expect(decodePhraseExport(bytes, adapter)).toBe('{"greeting":"Café"}');
  });

  it("parses comments, colon separators, continuation lines, and escapes", () => {
    const source = [
      "! comment",
      "# another comment",
      "greeting : Hello {name}",
      "multiLine=first \\",
      "second",
      "withEquals=a\\=b",
    ].join("\n");
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("java-properties");

    const document = adapter.parseDocument!(source, context) as Record<string, string>;

    expect(document.greeting).toBe("Hello {name}");
    expect(document.multiLine).toBe("first second");
    expect(document.withEquals).toBe("a=b");
  });

  it("validates Java .properties as ICU/MessageFormat by default", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("java-properties");

    // A plain Java bundle (no syntax option) is validated and linted as MessageFormat/ICU.
    expect(
      adapter.read(
        { count: "{count, plural, one {# item} other {# items}}" },
        { ...context, locale: "en" },
      ).syntax,
    ).toBe("icu");

    const read = () => adapter.read({ greeting: "Hello {name" }, context);
    expect(read).toThrowError(CatalogFormatError);
    expect(read).toThrowError(/java-properties message "greeting" has invalid ICU syntax/);
  });

  it("validates Qute brace syntax, not ICU, for the qute-properties adapter", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("qute-properties");
    const read = () => adapter.read({ greeting: "Hello {name" }, context);

    expect(read).toThrowError(CatalogFormatError);
    expect(read).toThrowError(/qute-properties message "greeting" has an unclosed "\{"/);
  });

  it("stamps the Qute syntax on the catalog it reads", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("qute-properties");

    expect(adapter.read({ greeting: "Hello {name}" }, context).syntax).toBe("qute");
  });

  it("accepts an apostrophe directly before a placeholder (Qute, not ICU)", () => {
    const registry = new CatalogAdapterRegistry();
    const source = registry
      .get("qute-properties")
      .read(
        { integrationDisabled: "Integration {integrationLink} was disabled." },
        { locale: "en", role: "source", options: {} },
      );
    // ICU would read the apostrophe as a quote and drop {integrationLink}, falsely reporting
    // the placeholder as missing from the translation.
    const target = registry
      .get("qute-properties")
      .read(
        { integrationDisabled: "L'{integrationLink} a été désactivée." },
        { locale: "fr", role: "target", options: {} },
      );

    expect(checkCatalogs(source, target).argumentMismatches).toEqual([]);
  });

  it("treats ICU-only argument syntax as a different Qute placeholder", () => {
    const registry = new CatalogAdapterRegistry();
    const source = registry
      .get("qute-properties")
      .read(
        { attempts: "Failed after {errorsCount} attempts." },
        { locale: "en", role: "source", options: {} },
      );
    // `{errorsCount, number}` is valid ICU (same argument name) but is not Qute syntax, so it
    // must surface as a placeholder mismatch rather than silently passing parity.
    const target = registry
      .get("qute-properties")
      .read(
        { attempts: "Échec après {errorsCount, number} tentatives." },
        { locale: "fr", role: "target", options: {} },
      );

    const { argumentMismatches } = checkCatalogs(source, target);
    expect(argumentMismatches).toHaveLength(1);
    expect(argumentMismatches[0]).toMatchObject({
      id: "attempts",
      source: ["errorsCount"],
      target: ["errorsCount, number"],
    });
  });

  it("compares repeated Qute placeholders by presence, not multiplicity", () => {
    const registry = new CatalogAdapterRegistry();
    const source = registry
      .get("qute-properties")
      .read({ greeting: "{user}, welcome {user}" }, { locale: "en", role: "source", options: {} });
    // The translation uses {user} once; it still has the same *set* of placeholders, so parity
    // must pass — matching the ICU path, which collects argument names into a Set.
    const target = registry
      .get("qute-properties")
      .read({ greeting: "Bienvenue {user}" }, { locale: "fr", role: "target", options: {} });

    expect(checkCatalogs(source, target).argumentMismatches).toEqual([]);
  });

  it("round-trips a Qute-only section through qute-properties without ICU validation", () => {
    // {#if}/{/if} is valid Qute but invalid ICU. Converting through the qute-properties adapter on
    // both sides validates it as Qute on read and write, so it round-trips instead of being
    // rejected as malformed ICU. (targetAdapter inheritance itself is covered in phrase-config.)
    const converted = convertCatalog(
      { greeting: "{#if enabled}Bonjour{/if}" },
      new CatalogAdapterRegistry().get("qute-properties"),
      new CatalogAdapterRegistry().get("qute-properties"),
      { locale: "en", role: "source", options: {} },
      { locale: "fr", role: "target", options: {} },
    );
    expect(converted).toEqual({ greeting: "{#if enabled}Bonjour{/if}" });
  });

  it("skips ICU source lint rules for Qute catalogs", () => {
    const catalog = new CatalogAdapterRegistry()
      .get("qute-properties")
      .read(
        { attempts: "Failed after {errorsCount} attempts." },
        { locale: "en", role: "source", options: {} },
      );
    // ICU lint would recommend `{errorsCount, number}` for the count argument, which Qute
    // cannot render; the Qute catalog must produce no ICU findings.
    expect(lintSourceCatalog(catalog)).toEqual([]);
  });

  it("rejects malformed \\u escapes instead of silently corrupting them", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("java-properties");

    expect(() => adapter.parseDocument!("greeting=value\\u12X4", context)).toThrowError(
      /malformed \\u escape/,
    );
    expect(() => adapter.parseDocument!("greeting=\\uZZZZ", context)).toThrowError(
      CatalogFormatError,
    );
  });

  it("rejects the ambiguous Qute brace escape in Java .properties", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("java-properties");

    expect(() => adapter.parseDocument!("greeting=literal \\{name\\}", context)).toThrowError(
      /brace escape/,
    );
  });

  it("rejects an empty key instead of dropping the entry", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("java-properties");

    expect(() => adapter.parseDocument!("=value", context)).toThrowError(/empty key/);
  });

  it("refuses to serialize a value ending in a backslash", () => {
    const context = { locale: "en", role: "target" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("java-properties");

    expect(() => adapter.serializeDocument!({ path: "C:\\temp\\" }, context)).toThrowError(
      /ending in a backslash/,
    );
  });

  it("escapes control characters in keys so entries are not split on reload", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("java-properties");

    const serialized = adapter.serializeDocument!({ "a\nb": "Hello" }, context);
    expect(adapter.parseDocument!(serialized, context)).toEqual({ "a\nb": "Hello" });
  });

  it("rejects empty message IDs in Java .properties catalogs", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("java-properties");

    expect(() => adapter.read({ "": "Hello" }, context)).toThrowError(CatalogFormatError);
  });

  it("converts Java .properties to keyed ICU JSON through the adapter seam", () => {
    const registry = new CatalogAdapterRegistry();
    const context = { locale: "en", role: "source" as const, options: {} };

    const converted = convertCatalog(
      { greeting: "Hello {name}" },
      registry.get("java-properties"),
      registry.get("icu-json"),
      context,
      context,
    );

    expect(converted).toEqual({ greeting: "Hello {name}" });
  });

  it("extracts Problem Details codes and ICU messages from OpenAPI YAML", async () => {
    const source = await readFile(
      new URL("./fixtures/openapi-i18n/problem-details.yaml", import.meta.url),
      "utf8",
    );
    const context = { locale: "en", role: "source" as const, options: {} };
    const registry = new CatalogAdapterRegistry();
    const adapter = registry.get("openapi-problem-details");
    const document = adapter.parseDocument!(source, context);

    const catalog = adapter.read(document, context);
    const converted = convertCatalog(document, adapter, registry.get("icu-json"), context, context);

    expect(catalog.messages["insights-rbac.role.not-found"]?.pattern).toBe(
      "Role {roleName} was not found.",
    );
    expect(converted).toEqual({ "insights-rbac.role.not-found": "Role {roleName} was not found." });
  });

  it("parses JSON OpenAPI documents", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
    const document = {
      openapi: "3.1.0",
      components: {
        schemas: {
          RoleNotFound: {
            type: "object",
            required: ["code", "params"],
            properties: {
              code: {
                type: "string",
                const: "insights-rbac.role.not-found",
                "x-i18n": { message: "Role {roleName} was not found." },
              },
              params: {
                type: "object",
                required: ["roleName"],
                properties: { roleName: { type: "string" } },
              },
            },
          },
        },
      },
    };

    expect(adapter.parseDocument!(JSON.stringify(document), context)).toEqual(document);
    expect(adapter.read(document, context).messages["insights-rbac.role.not-found"]?.pattern).toBe(
      "Role {roleName} was not found.",
    );
  });

  it.each(["__proto__", "constructor"])(
    "rejects references to inherited component schema key %s",
    (name) => {
      const context = { locale: "en", role: "source" as const, options: {} };
      const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
      const document = {
        openapi: "3.1.0",
        components: {
          schemas: {
            Problem: {
              $ref: `#/components/schemas/${name}`,
              required: ["code", "params"],
              properties: {
                code: {
                  const: "insights-rbac.role.not-found",
                  "x-i18n": { message: "Role not found." },
                },
                params: { type: "object" },
              },
            },
          },
        },
      };
      const read = () => adapter.read(document, context);

      expect(read).toThrowError(CatalogFormatError);
      expect(read).toThrowError(`OpenAPI component schema "${name}" was not found`);
    },
  );

  it("keeps required params from both allOf members", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
    const document = {
      openapi: "3.1.0",
      components: {
        schemas: {
          BaseParams: {
            type: "object",
            required: ["roleName"],
            properties: { roleName: { type: "string" } },
          },
          BaseProblem: {
            type: "object",
            required: ["params"],
            properties: { params: { $ref: "#/components/schemas/BaseParams" } },
          },
          RoleNotFoundProblem: {
            allOf: [
              { $ref: "#/components/schemas/BaseProblem" },
              {
                type: "object",
                required: ["code", "params"],
                properties: {
                  code: {
                    const: "insights-rbac.role.not-found",
                    "x-i18n": { message: "Role {roleName} not found ({requestId})." },
                  },
                  params: {
                    type: "object",
                    required: ["requestId"],
                    properties: { requestId: { type: "string" } },
                  },
                },
              },
            ],
          },
        },
      },
    };

    expect(adapter.read(document, context).messages["insights-rbac.role.not-found"]?.pattern).toBe(
      "Role {roleName} not found ({requestId}).",
    );
  });

  it.each(["literal first", "annotation first"])(
    "extracts a code literal and x-i18n annotation split across allOf members (%s)",
    (order) => {
      const context = { locale: "en", role: "source" as const, options: {} };
      const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
      const literal = {
        type: "object",
        required: ["code", "params"],
        properties: {
          code: { type: "string", const: "insights-rbac.role.not-found" },
          params: { type: "object" },
        },
      };
      const annotation = {
        properties: { code: { "x-i18n": { message: "Role not found." } } },
      };
      const document = {
        openapi: "3.1.0",
        components: {
          schemas: {
            RoleNotFoundProblem: {
              allOf: order === "literal first" ? [literal, annotation] : [annotation, literal],
            },
          },
        },
      };

      expect(
        adapter.read(document, context).messages["insights-rbac.role.not-found"]?.pattern,
      ).toBe("Role not found.");
    },
  );

  it("does not treat a component $ref alias as a second message definition", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
    const document = {
      openapi: "3.1.0",
      components: {
        schemas: {
          RoleNotFoundAlias: { $ref: "#/components/schemas/RoleNotFoundProblem" },
          RoleNotFoundProblem: {
            type: "object",
            required: ["code", "params"],
            properties: {
              code: {
                const: "insights-rbac.role.not-found",
                "x-i18n": { message: "Role not found." },
              },
              params: { type: "object" },
            },
          },
        },
      },
    };

    expect(Object.keys(adapter.read(document, context).messages)).toEqual([
      "insights-rbac.role.not-found",
    ]);
  });

  it("resolves a localized code property through a component $ref", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
    const document = {
      openapi: "3.1.0",
      components: {
        schemas: {
          LocalizedCode: {
            type: "string",
            const: "insights-rbac.role.not-found",
            "x-i18n": { message: "Role not found." },
          },
          RoleNotFoundProblem: {
            type: "object",
            required: ["code", "params"],
            properties: {
              code: { $ref: "#/components/schemas/LocalizedCode" },
              params: { type: "object" },
            },
          },
        },
      },
    };

    expect(adapter.read(document, context).messages["insights-rbac.role.not-found"]?.pattern).toBe(
      "Role not found.",
    );
  });

  it("does not treat a pure allOf $ref alias as a second message definition", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
    const document = {
      openapi: "3.1.0",
      components: {
        schemas: {
          RoleNotFoundProblem: {
            type: "object",
            required: ["code", "params"],
            properties: {
              code: {
                const: "insights-rbac.role.not-found",
                "x-i18n": { message: "Role not found." },
              },
              params: { type: "object" },
            },
          },
          RoleNotFoundAlias: {
            description: "Alias for API consumers",
            allOf: [{ $ref: "#/components/schemas/RoleNotFoundProblem" }],
          },
          NestedAlias: { allOf: [{ $ref: "#/components/schemas/RoleNotFoundAlias" }] },
        },
      },
    };

    expect(Object.keys(adapter.read(document, context).messages)).toEqual([
      "insights-rbac.role.not-found",
    ]);
  });

  it("rejects OpenAPI message codes that are not literals", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
    const document = {
      openapi: "3.0.3",
      components: {
        schemas: {
          InvalidCodeProblem: {
            type: "object",
            required: ["code", "params"],
            properties: {
              code: {
                type: "string",
                enum: ["insights-rbac.error.first", "insights-rbac.error.second"],
                "x-i18n": { message: "A request failed." },
              },
              params: { type: "object" },
            },
          },
        },
      },
    };

    expect(() => adapter.read(document, context)).toThrowError(
      /code must be a string const or a single-value enum/,
    );
  });

  it("rejects malformed ICU messages in OpenAPI extensions", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
    const document = {
      openapi: "3.0.3",
      components: {
        schemas: {
          InvalidMessageProblem: {
            type: "object",
            required: ["code", "params"],
            properties: {
              code: {
                type: "string",
                enum: ["insights-rbac.role.not-found"],
                "x-i18n": { message: "Role {roleName" },
              },
              params: {
                type: "object",
                required: ["roleName"],
                properties: { roleName: { type: "string" } },
              },
            },
          },
        },
      },
    };

    expect(() => adapter.read(document, context)).toThrowError(/invalid ICU syntax/);
  });

  it("rejects OpenAPI messages with arguments missing from the params schema", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
    const document = {
      openapi: "3.0.3",
      components: {
        schemas: {
          InvalidProblem: {
            type: "object",
            required: ["code", "params"],
            properties: {
              code: {
                type: "string",
                enum: ["insights-rbac.role.not-found"],
                "x-i18n": { message: "Role {roleName} was not found." },
              },
              params: { type: "object", properties: { role: { type: "string" } } },
            },
          },
        },
      },
    };

    expect(() => adapter.read(document, context)).toThrowError(CatalogFormatError);
    expect(() => adapter.read(document, context)).toThrowError(/missing from params: roleName/);
  });

  it("rejects ICU arguments that are optional in the params schema", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
    const document = {
      openapi: "3.0.3",
      components: {
        schemas: {
          OptionalParamProblem: {
            type: "object",
            required: ["code", "params"],
            properties: {
              code: {
                type: "string",
                enum: ["insights-rbac.role.not-found"],
                "x-i18n": { message: "Role {roleName} was not found." },
              },
              params: { type: "object", properties: { roleName: { type: "string" } } },
            },
          },
        },
      },
    };

    expect(() => adapter.read(document, context)).toThrowError(/not required in params: roleName/);
  });

  it("ignores unrelated schemas with unsupported external references", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
    const document = {
      openapi: "3.0.3",
      components: {
        schemas: {
          ExternalSchema: { allOf: [{ $ref: "https://example.test/schemas/External" }] },
          RoleNotFoundProblem: {
            type: "object",
            required: ["code", "params"],
            properties: {
              code: {
                type: "string",
                enum: ["insights-rbac.role.not-found"],
                "x-i18n": { message: "Role not found." },
              },
              params: { type: "object" },
            },
          },
        },
      },
    };

    expect(adapter.read(document, context).messages["insights-rbac.role.not-found"]?.pattern).toBe(
      "Role not found.",
    );
  });

  it("rejects target-role use of the source-only OpenAPI adapter", () => {
    const context = { locale: "fr", role: "target" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
    const document = {
      openapi: "3.0.3",
      components: { schemas: {} },
    };

    expect(() => adapter.read(document, context)).toThrowError(/source-only adapter/);
  });

  it("rejects duplicate OpenAPI message codes", () => {
    const context = { locale: "en", role: "source" as const, options: {} };
    const adapter = new CatalogAdapterRegistry().get("openapi-problem-details");
    const localizedSchema = {
      type: "object",
      required: ["code", "params"],
      properties: {
        code: {
          type: "string",
          enum: ["insights-rbac.role.not-found"],
          "x-i18n": { message: "Role not found." },
        },
        params: { type: "object", properties: {} },
      },
    };
    const document = {
      openapi: "3.0.3",
      components: { schemas: { FirstProblem: localizedSchema, SecondProblem: localizedSchema } },
    };

    expect(() => adapter.read(document, context)).toThrowError(
      /duplicate.*insights-rbac.role.not-found/i,
    );
  });
});
