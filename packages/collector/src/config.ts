import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { Config, type ConfigError, Effect } from "effect";

import { CollectorPaths } from "./paths.js";
import { stablePath } from "./stable-path.js";

// An installed copy (the release tarball, Homebrew's libexec) keeps the Helper
// in helper/ next to its top node_modules; a workspace build uses SwiftPM's.
export const helperPathFor = (moduleUrl: string): string => {
  const path = fileURLToPath(moduleUrl);
  const at = path.indexOf(`${sep}node_modules${sep}`);
  return at === -1
    ? fileURLToPath(
        new URL("../../helper/.build/release/clocktrace-helper", moduleUrl),
      )
    : stablePath(join(path.slice(0, at), "helper", "clocktrace-helper"));
};

const defaultHelperPath = helperPathFor(import.meta.url);

export const helperPathConfig = Config.string("CLOCKTRACE_HELPER").pipe(
  Config.withDefault(defaultHelperPath),
);

// CLOCKTRACE_DB, or the default database under the home folder the
// paths were built from.
export const configuredDbPath: Effect.Effect<
  string,
  ConfigError.ConfigError,
  CollectorPaths
> = Effect.flatMap(CollectorPaths, (paths) =>
  Config.string("CLOCKTRACE_DB").pipe(Config.withDefault(paths.defaultDbPath)),
);
