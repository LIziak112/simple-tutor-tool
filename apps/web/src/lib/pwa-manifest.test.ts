import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveThemeSpec } from "@/features/theme/theme-registry";
import { PWA_THEME_COLOR, pwaManifest } from "./pwa-manifest";

/**
 * PWA manifest 与 index.html 静态壳层契约测试（T2.12 + PR-B）：
 * - 钉死日光纸墨默认主题色 `#F2F1EE` 在 pwaManifest、LIGHT_THEME_SPEC 与 index.html 三处同源；
 * - 校验 index.html 静态引用的本地图标（含 iOS apple-touch-icon）与 pwaManifest.icons 全部真实存在、
 *   PNG IHDR 头像素尺寸精确匹配且文件体积在预算内；
 * - 校验内联 SVG favicon 使用皇家钴蓝 + 暖象牙学士帽 + 琥珀金流苏配色。
 */

const webRootDir = resolve(import.meta.dirname, "..", "..");
const publicDir = join(webRootDir, "public");
const indexHtmlPath = join(webRootDir, "index.html");
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function readPngIhdrDimensions(absFilePath: string): {
  width: number;
  height: number;
  byteLength: number;
} {
  const bytes = readFileSync(absFilePath);
  expect(bytes.length).toBeGreaterThan(24);
  expect(bytes.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
  expect(bytes.subarray(12, 16).toString("ascii")).toBe("IHDR");
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    byteLength: bytes.length,
  };
}

function extractIndexHtmlIconLinks(html: string): Array<{
  rel: string;
  href: string;
}> {
  const links: Array<{ rel: string; href: string }> = [];
  for (const tagMatch of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = tagMatch[0];
    const relMatch = /\brel=(?:"([^"]+)"|'([^']+)')/i.exec(tag);
    const hrefMatch = /\bhref=(?:"([^"]+)"|'([^']+)')/i.exec(tag);
    const rawRel = relMatch?.[1] ?? relMatch?.[2];
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2];
    if (!rawRel || !rawHref) continue;
    const rel = rawRel.trim().toLowerCase();
    if (rel === "icon" || rel === "apple-touch-icon") {
      links.push({ rel, href: rawHref.trim() });
    }
  }
  return links;
}

describe("pwaManifest 与 index.html 静态资产契约", () => {
  it("名称/展示方式/日光纸墨主题色在 manifest、theme-registry 与 index.html 三处完全一致", () => {
    const html = readFileSync(indexHtmlPath, "utf8");
    const metaThemeMatch =
      /<meta\s+name=["']theme-color["']\s+content=["']([^"']+)["']\s*\/?>/i.exec(
        html,
      );

    expect(pwaManifest.name).toBe("OwnClass");
    expect(pwaManifest.short_name).toBe("OwnClass");
    expect(pwaManifest.display).toBe("standalone");
    expect(pwaManifest.lang).toBe("zh-CN");
    expect(PWA_THEME_COLOR).toBe("#F2F1EE");
    expect(pwaManifest.theme_color).toBe("#F2F1EE");
    expect(pwaManifest.background_color).toBe("#F2F1EE");
    expect(resolveThemeSpec("light").metaThemeColor).toBe("#F2F1EE");
    expect(metaThemeMatch?.[1]).toBe(PWA_THEME_COLOR);
    expect(pwaManifest.description.length).toBeGreaterThan(0);
  });

  it("start_url/scope 为根路径（origin 相对，HTTP→HTTPS 迁移无需重构建）", () => {
    expect(pwaManifest.start_url).toBe("/");
    expect(pwaManifest.scope).toBe("/");
  });

  it("index.html 图标链接与 pwaManifest.icons 均真实存在且 PNG IHDR 像素尺寸精确匹配", () => {
    const html = readFileSync(indexHtmlPath, "utf8");
    const iconLinks = extractIndexHtmlIconLinks(html);
    expect(iconLinks.length).toBeGreaterThanOrEqual(2);

    const svgFavicon = iconLinks.find(
      (link) =>
        link.rel === "icon" && link.href.startsWith("data:image/svg+xml,"),
    );
    expect(svgFavicon).toBeDefined();
    const decodedSvg = decodeURIComponent(
      svgFavicon?.href.slice("data:image/svg+xml,".length) ?? "",
    );
    expect(decodedSvg).toContain("#294AC2");
    expect(decodedSvg).toContain("#FFFDF8");
    expect(decodedSvg).toContain("#D9E5FF");
    expect(decodedSvg).toContain("#FBBF24");
    expect(decodedSvg).not.toContain("#191918");
    expect(decodedSvg).not.toContain("#4f46e5");

    const localLinks = iconLinks.filter((link) => link.href.startsWith("/"));
    expect(localLinks).toEqual(
      expect.arrayContaining([
        { rel: "apple-touch-icon", href: "/icons/apple-touch-icon.png" },
      ]),
    );

    for (const link of localLinks) {
      const absFile = join(publicDir, link.href);
      expect(existsSync(absFile), `index.html 引用缺失静态图标 ${link.href}`).toBe(
        true,
      );
      expect(statSync(absFile).size).toBeGreaterThan(0);
      if (link.href === "/icons/apple-touch-icon.png") {
        const ihdr = readPngIhdrDimensions(absFile);
        expect(ihdr.width).toBe(180);
        expect(ihdr.height).toBe(180);
        expect(ihdr.byteLength).toBeLessThan(15_360);
      }
    }

    const purposes = pwaManifest.icons.map((icon) => icon.purpose).sort();
    expect(purposes).toEqual(["any", "any", "maskable", "maskable"]);
    for (const icon of pwaManifest.icons) {
      const file = join(publicDir, icon.src);
      expect(existsSync(file), `缺少图标文件 ${icon.src}`).toBe(true);
      const [expectedW, expectedH] = (icon.sizes ?? "")
        .split("x")
        .map((n) => Number.parseInt(n, 10));
      const ihdr = readPngIhdrDimensions(file);
      expect(ihdr.width).toBe(expectedW);
      expect(ihdr.height).toBe(expectedH);
    }
    expect(pwaManifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sizes: "192x192", purpose: "any" }),
        expect.objectContaining({ sizes: "512x512", purpose: "any" }),
        expect.objectContaining({ sizes: "192x192", purpose: "maskable" }),
        expect.objectContaining({ sizes: "512x512", purpose: "maskable" }),
      ]),
    );
  });
});
