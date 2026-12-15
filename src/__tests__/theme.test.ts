// ============================================================
// Tests: live theme switching (applyTheme mutates the palette in place)
// ============================================================

import chalk from "chalk";
import { afterEach, describe, expect, it } from "vitest";
import { applyTheme, currentTheme, palette, terminalColors } from "../tui/theme.js";

afterEach(() => {
  applyTheme("dark"); // never leak a theme into other test files
});

describe("applyTheme", () => {
  it("dark is the default theme", () => {
    expect(currentTheme()).toBe("dark");
    expect(palette.commandSelected).toBe("#b1b9f9");
  });

  it("uses the light palette for highlights, warnings, and permission modes", () => {
    applyTheme("light");
    expect(currentTheme()).toBe("light");
    expect(palette.commandSelected).toBe("#4b50a8");
    expect(palette.promptAccent).toBe("#4b50a8");
    expect(palette.success).toBe("#2c7a39"); // official light rgb(44,122,57)
    expect(palette.error).toBe("#ab2b3f");
    expect(palette.warning).toBe("#824569");
    expect(palette.permission).toBe(palette.promptAccent);
    expect(palette.modeColors.plan).toBe("#5b5189");
    expect(palette.modeColors.acceptEdits).toBe("#785086");
  });

  it("switching back to dark restores the dark values", () => {
    const darkSuccess = palette.success;
    applyTheme("light");
    applyTheme("dark");
    expect(currentTheme()).toBe("dark");
    expect(palette.success).toBe(darkSuccess);
    expect(palette.commandSelected).toBe("#b1b9f9");
    expect(palette.promptAccent).toBe("#b1b9f9");
    expect(palette.warning).toBe("#d5a0bc");
    expect(palette.modeColors.plan).toBe("#aaa1d6");
  });

  it("unknown names fall back to dark", () => {
    expect(applyTheme("solarized")).toBe("dark");
    expect(currentTheme()).toBe("dark");
  });

  it("palette identity is stable across switches (live mutation, not swap)", () => {
    const before = palette;
    applyTheme("light");
    expect(palette).toBe(before); // same object — render-time readers see new values
  });

  it("formats CLI text with the live palette and uses magenta on 16-color terminals", () => {
    const previousLevel = chalk.level;
    try {
      chalk.level = 3;
      for (const theme of ["dark", "light"]) {
        applyTheme(theme);
        expect(terminalColors.highlight("info")).toBe(chalk.hex(palette.promptAccent)("info"));
        expect(terminalColors.warning("risk")).toBe(chalk.hex(palette.warning)("risk"));
      }
      chalk.level = 1;
      expect(terminalColors.highlight("info")).toBe(chalk.magentaBright("info"));
      expect(terminalColors.warning("risk")).toBe(chalk.magenta("risk"));
    } finally {
      chalk.level = previousLevel;
    }
  });
});
