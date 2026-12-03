#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolveConfig } from "../resolver/index.mjs";

function main([file, ...extra]) {
  const [flag, profile] = extra;
  if (
    !file ||
    file.startsWith("--") ||
    (extra.length > 0 && (extra.length !== 2 || flag !== "--profile" || !profile || profile.startsWith("--")))
  ) {
    console.error("USAGE: expected a configuration file path followed by optional --profile NAME");
    return 1;
  }
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    console.error(`CONFIG_READ: ${error.message}`);
    return 1;
  }
  try {
    console.log(JSON.stringify(resolveConfig(JSON.parse(text), profile)));
    return 0;
  } catch (error) {
    console.error(`${error.code ?? "CONFIG_INVALID"}: ${error.message}`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
