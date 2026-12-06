import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("content security policy", () => {
  it("allows Binance live klines in both index.html and vite dev/preview headers", () => {
    const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    const viteConfig = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");
    for (const source of [indexHtml, viteConfig]) {
      expect(source).toContain("connect-src");
      expect(source).toContain("https://data-api.binance.vision");
    }
  });
});
