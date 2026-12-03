export class ConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
  }
}

function requireShape(value, fields, label) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !fields.includes(key))
  ) {
    throw new ConfigError("CONFIG_INVALID", `Invalid ${label}`);
  }
}

function requireSettings(value) {
  requireShape(value, ["mode", "paths", "vars"], "defaults");
  const { mode, paths, vars } = value;
  if (mode !== "safe" && mode !== "fast") {
    throw new ConfigError("CONFIG_INVALID", "Invalid mode");
  }
  if (!Array.isArray(paths) || paths.some((entry) => typeof entry !== "string" || !entry)) {
    throw new ConfigError("CONFIG_INVALID", "Invalid paths");
  }
  if (
    !vars ||
    typeof vars !== "object" ||
    Array.isArray(vars) ||
    Object.entries(vars).some(([key, entry]) => !/^[A-Z][A-Z0-9_]*$/.test(key) || typeof entry !== "string")
  ) {
    throw new ConfigError("CONFIG_INVALID", "Invalid vars");
  }
  return { mode, paths: [...paths], vars: { ...vars } };
}

export function parseConfig(value) {
  requireShape(value, ["version", "defaults"], "configuration");
  if (value.version !== 1) throw new ConfigError("CONFIG_INVALID", "Expected version 1");
  return { version: 1, defaults: requireSettings(value.defaults) };
}
