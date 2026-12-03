import { ConfigError, parseConfig } from "../schema/index.mjs";

export function resolveConfig(value, profile) {
  const { defaults, profiles = {} } = parseConfig(value);
  const layers = [];
  const visited = new Set();
  while (profile !== undefined) {
    if (!Object.hasOwn(profiles, profile)) {
      throw new ConfigError("PROFILE_UNKNOWN", `Unknown profile ${profile}`);
    }
    if (visited.has(profile)) {
      throw new ConfigError("PROFILE_CYCLE", `Cyclic profile chain at ${profile}`);
    }
    visited.add(profile);
    const layer = profiles[profile];
    layers.push(layer);
    profile = layer.extends;
  }
  for (const layer of layers.reverse()) {
    if (layer.mode !== undefined) defaults.mode = layer.mode;
    if (layer.paths !== undefined) defaults.paths = layer.paths;
    for (const [key, value] of Object.entries(layer.vars ?? {})) {
      if (value === null) delete defaults.vars[key];
      else defaults.vars[key] = value;
    }
  }
  return defaults;
}
