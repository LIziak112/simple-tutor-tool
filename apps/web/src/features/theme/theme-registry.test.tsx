import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@/test/render-with-portal";
import { ThemeProvider, useTheme } from "./ThemeProvider";
import {
  applyThemeToDocument,
  resolveThemeSpec,
  THEME_STORAGE_KEY,
} from "./theme-registry";

function ThemeProbe() {
  const { themeId, theme, setTheme } = useTheme();
  return (
    <div>
      <span data-testid="theme-id">{themeId}</span>
      <span data-testid="paper-surface">{theme.paperSurface}</span>
      <button type="button" onClick={() => setTheme("paper")}>
        切暖纸
      </button>
      <button type="button" onClick={() => setTheme("dark")}>
        切深夜
      </button>
    </div>
  );
}

describe("ThemeProvider & theme-registry", () => {
  it("resolves unknown theme IDs safely to light and decouples dark paperSurface", () => {
    expect(resolveThemeSpec("unknown").id).toBe("light");
    const darkSpec = applyThemeToDocument("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(darkSpec.paperSurface).toBe("#F1EFE9");
  });

  it("switches between light, paper, and dark and persists to localStorage", () => {
    applyThemeToDocument("light");
    render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "切暖纸" }));
    expect(screen.getByTestId("theme-id")).toHaveTextContent("paper");
    expect(document.documentElement.dataset.theme).toBe("paper");
    expect(document.documentElement).not.toHaveClass("dark");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("paper");

    fireEvent.click(screen.getByRole("button", { name: "切深夜" }));
    expect(screen.getByTestId("theme-id")).toHaveTextContent("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(screen.getByTestId("paper-surface")).toHaveTextContent("#F1EFE9");
    applyThemeToDocument("light");
  });
});
