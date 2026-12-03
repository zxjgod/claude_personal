import { parseConfig } from "../schema/index.mjs";

export function resolveConfig(value) {
  return parseConfig(value).defaults;
}
