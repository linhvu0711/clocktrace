import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The same file by a path an upgrade keeps, for a path saved outside the
// install (ADR 0017). Homebrew names each version's folder in the Cellar and
// links the current one at opt/<formula>; pnpm names each package's store
// folder after its dependencies and links it in node_modules. A path outside
// the Cellar, or one the links do not lead to, comes back as it was.
export const stablePath = (path: string): string => {
  const linked = path.replace(/\/Cellar\/([^/]+)\/[^/]+\//, "/opt/$1/");
  if (linked === path) {
    return path;
  }
  const stable = linked.replace(
    /\/node_modules\/\.pnpm\/[^/]+(?=\/node_modules\/)/,
    "",
  );
  return existsSync(stable) && realpathSync(stable) === path ? stable : path;
};

// How launchd or a Host starts one of our entry files: the running Node and
// the file, by paths that survive an upgrade.
export const nodeProgram = (
  entryUrl: URL,
): { readonly node: string; readonly entry: string } => ({
  node: stablePath(process.execPath),
  entry: stablePath(fileURLToPath(entryUrl)),
});
