import { describe, expect, it, vi } from "vitest";
import { registerTranslations, setLocale, t } from "../src/plugins/i18n";

describe("i18n", () => {
  it("should return translation for current locale", () => {
    registerTranslations("en", { greeting: "Hello" });
    registerTranslations("es", { greeting: "Hola" });

    setLocale("en");
    expect(t("greeting")).toBe("Hello");

    setLocale("es");
    expect(t("greeting")).toBe("Hola");
  });

  it("should support parameter replacement", () => {
    registerTranslations("en", { welcome: "Welcome, {name}!" });

    setLocale("en");
    expect(t("welcome", { name: "Fran" })).toBe("Welcome, Fran!");
  });

  it("{{name}} is the literal text {name}, with and without params", () => {
    setLocale("en");
    registerTranslations("en", { help: "Fill the {{placeholders}} of {name}: { } {{ }}" });
    expect(t("help", { name: "A" })).toBe("Fill the {placeholders} of A: { } {{ }}");
    expect(t("help")).toBe("Fill the {placeholders} of {name}: { } {{ }}");
    // Never read as a param, even when one has that name, and a value is never re-read.
    expect(t("help", { name: "{{x}}", placeholders: "no" })).toContain("Fill the {placeholders} of {{x}}");
  });

  it("warns once, in development, about a param that was not passed", () => {
    setLocale("en");
    registerTranslations("en", { order: "{count} of {total}" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(t("order", { count: 1 })).toBe("1 of ");
    expect(t("order", { count: 2 })).toBe("2 of ");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("references {total}");
    // Passed but empty, or no params at all (the text is left as written): nothing to say.
    t("order", { count: 1, total: undefined as never });
    expect(t("order")).toBe("{count} of {total}");
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("should fallback to key if translation is missing", () => {
    setLocale("en");
    expect(t("not.found")).toBe("not.found");
  });

  it("should return updated value after locale switch", () => {
    registerTranslations("fr", { yes: "Oui" });
    registerTranslations("en", { yes: "Yes" });

    setLocale("fr");
    expect(t("yes")).toBe("Oui");

    setLocale("en");
    expect(t("yes")).toBe("Yes");
  });
});
