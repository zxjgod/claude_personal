// /skills — list registered skills
import chalk from "chalk";
import { listUserSkills } from "../skills.js";
import { sanitizeTerminalText } from "../tui/terminal-width.js";
import { terminalColors } from "../tui/theme.js";
import type { SlashCommand } from "./types.js";

export const skillsCommand: SlashCommand = {
  name: "skills",
  description: "List skills available for manual invocation",
  run: (): undefined => {
    const skills = listUserSkills();
    if (skills.length === 0) {
      console.log(chalk.gray("  No skills registered yet."));
      return;
    }
    console.log("");
    console.log(chalk.bold(`  Skills (${skills.length}):`));
    for (const s of skills) {
      // name/description come from SKILL.md frontmatter in the project or user
      // directory — untrusted file content on a cloned repo.
      console.log(
        `    ${terminalColors.highlight(sanitizeTerminalText(s.name).padEnd(20))} ${chalk.gray(sanitizeTerminalText(s.description))}`,
      );
    }
  },
};

export default skillsCommand;
