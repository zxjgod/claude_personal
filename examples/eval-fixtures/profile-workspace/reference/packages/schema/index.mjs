const profileName = /^[a-z][a-z0-9-]*$/;
const varName = /^[A-Z][A-Z0-9_]*$/;
const settingsFields = ["mode", "paths", "vars"];

export class ConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
  }
}

function requireRecord(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError("CONFIG_INVALID", `Invalid ${label}`);
  }
}

function requireShape(value, fields, label) {
  requireRecord(value, label);
  if (Object.keys(value).some((key) => !fields.includes(key))) {
    throw new ConfigError("CONFIG_INVALID", `Unknown field in ${label}`);
  }
}

function parseSettings(value, profile) {
  requireShape(value, profile ? [...settingsFields, "extends"] : settingsFields, "settings");
  const settings = {};
  if (!profile || Object.hasOwn(value, "mode")) {
    if (value.mode !== "safe" && value.mode !== "fast") {
      throw new ConfigError("CONFIG_INVALID", "Invalid mode");
    }
    settings.mode = value.mode;
  }
  if (!profile || Object.hasOwn(value, "paths")) {
    if (!Array.isArray(value.paths) || value.paths.some((entry) => typeof entry !== "string" || !entry)) {
      throw new ConfigError("CONFIG_INVALID", "Invalid paths");
    }
    settings.paths = [...value.paths];
  }
  if (!profile || Object.hasOwn(value, "vars")) {
    requireRecord(value.vars, "vars");
    for (const [key, entry] of Object.entries(value.vars)) {
      if (!varName.test(key) || (typeof entry !== "string" && !(profile && entry === null))) {
        throw new ConfigError("CONFIG_INVALID", `Invalid variable ${key}`);
      }
    }
    settings.vars = { ...value.vars };
  }
  if (Object.hasOwn(value, "extends")) {
    if (typeof value.extends !== "string" || !profileName.test(value.extends)) {
      throw new ConfigError("CONFIG_INVALID", "Invalid parent profile name");
    }
    settings.extends = value.extends;
  }
  return settings;
}

export function parseConfig(value) {
  requireShape(value, ["version", "defaults", "profiles"], "configuration");
  if (value.version !== 1) throw new ConfigError("CONFIG_INVALID", "Expected version 1");
  const config = { version: 1, defaults: parseSettings(value.defaults, false) };
  if (Object.hasOwn(value, "profiles")) {
    requireRecord(value.profiles, "profiles");
    config.profiles = Object.fromEntries(
      Object.entries(value.profiles).map(([name, profile]) => {
        if (!profileName.test(name)) throw new ConfigError("CONFIG_INVALID", `Invalid profile ${name}`);
        return [name, parseSettings(profile, true)];
      }),
    );
  }
  return config;
}
