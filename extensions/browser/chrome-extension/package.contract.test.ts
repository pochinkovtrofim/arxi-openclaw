import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";

const extensionDir = path.dirname(fileURLToPath(import.meta.url));

function readExtensionFile(filename: string): string {
  return fs.readFileSync(path.join(extensionDir, filename), "utf8");
}

function parseHexColor(hex: string): [number, number, number] {
  const match = /^#([0-9a-f]{6})$/iu.exec(hex.trim());
  const value = match?.[1];
  if (!value) {
    throw new Error(`Expected 6-digit hex color, received: ${hex}`);
  }
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
}

function channelLuminance(channel: number): number {
  const srgb = channel / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexColor(hex);
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("Chrome extension accessibility and package contracts", () => {
  it("links shared.css with WCAG AA primary button contrast tokens in both popup and options", () => {
    const sharedCss = readExtensionFile("shared.css");
    const popupHtml = readExtensionFile("popup.html");
    const optionsHtml = readExtensionFile("options.html");

    const primaryBg = /--primary-bg:\s*(#[0-9a-f]{6})\s*;/iu.exec(sharedCss)?.[1];
    const primaryFg = /--primary-fg:\s*(#[0-9a-f]{6})\s*;/iu.exec(sharedCss)?.[1];
    expect(primaryBg?.toLowerCase()).toBe("#c43516");
    expect(primaryFg?.toLowerCase()).toBe("#ffffff");
    expect(contrastRatio(primaryFg ?? "", primaryBg ?? "")).toBeGreaterThanOrEqual(4.5);

    expect(sharedCss).toMatch(/\.primary\s*\{[^}]*background:\s*var\(--primary-bg\)/u);
    expect(sharedCss).toMatch(/\.primary\s*\{[^}]*color:\s*var\(--primary-fg\)/u);

    const popupDoc = new JSDOM(popupHtml).window.document;
    const optionsDoc = new JSDOM(optionsHtml).window.document;

    expect(popupDoc.querySelector('link[rel="stylesheet"][href="shared.css"]')).not.toBeNull();
    expect(optionsDoc.querySelector('link[rel="stylesheet"][href="shared.css"]')).not.toBeNull();

    expect(popupDoc.getElementById("tabAction")?.classList.contains("primary")).toBe(true);
    expect(optionsDoc.getElementById("useLocal")?.classList.contains("primary")).toBe(true);
    expect(popupHtml).not.toContain("#ff5a36");
    expect(optionsHtml).not.toContain("#ff5a36");
  });

  it("provides a persistent label for #pairingString and header/main landmarks in options.html", () => {
    const optionsDoc = new JSDOM(readExtensionFile("options.html")).window.document;

    const pairingLabel = optionsDoc.querySelector('label[for="pairingString"]');
    expect(pairingLabel?.textContent?.trim()).toBe("Pairing string");
    expect(optionsDoc.getElementById("pairingString")?.tagName).toBe("TEXTAREA");

    const header = optionsDoc.querySelector("header");
    expect(header).not.toBeNull();
    expect(header?.querySelector("h1")?.textContent?.trim()).toBe("OpenClaw Browser Settings");
    expect(header?.querySelector("p.muted")).not.toBeNull();

    const main = optionsDoc.querySelector("main");
    expect(main).not.toBeNull();
    const sections = optionsDoc.querySelectorAll("section");
    expect(sections.length).toBeGreaterThan(0);
    for (const section of sections) {
      expect(main?.contains(section)).toBe(true);
    }
    const message = optionsDoc.getElementById("message");
    expect(message).not.toBeNull();
    expect(main?.contains(message)).toBe(true);
  });

  it("declares ARIA live regions on all dynamic status and error elements", () => {
    const popupHtml = readExtensionFile("popup.html");
    const popupJs = readExtensionFile("popup.js");
    const optionsHtml = readExtensionFile("options.html");

    const popupDoc = new JSDOM(popupHtml).window.document;
    const optionsDoc = new JSDOM(optionsHtml).window.document;

    const politeElements = [
      popupDoc.getElementById("status"),
      optionsDoc.getElementById("connectionStatus"),
      optionsDoc.getElementById("bootstrapStatus"),
      optionsDoc.getElementById("message"),
    ];

    for (const element of politeElements) {
      expect(element).not.toBeNull();
      expect(element?.getAttribute("role")).toBe("status");
      expect(element?.getAttribute("aria-live")).toBe("polite");
      expect(element?.getAttribute("aria-atomic")).toBe("true");
    }

    const errorElement = popupDoc.getElementById("error");
    expect(errorElement).not.toBeNull();
    expect(errorElement?.getAttribute("role")).toBe("alert");
    expect(errorElement?.getAttribute("aria-atomic")).toBe("true");
    expect(errorElement?.classList.contains("hidden")).toBe(false);
    expect(errorElement?.textContent).toBe("");
    expect(popupHtml).toMatch(/#error:empty\s*\{\s*margin:\s*0;\s*\}/u);

    expect(popupJs).toContain('errorLine.textContent = ""');
    expect(popupJs).not.toMatch(/errorLine\.classList\.(?:add|remove|toggle)\(\s*["']hidden["']/u);
  });
});
