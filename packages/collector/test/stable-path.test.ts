import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { stablePath } from "../src/stable-path.js";

const storeEntry =
  "node_modules/.pnpm/@clocktrace+collector@file+packages+collector_abc/node_modules/@clocktrace/collector/dist/main.js";
const linkedEntry = "node_modules/@clocktrace/collector/dist/main.js";
const helper = "helper/clocktrace-helper";
const bin = "bin/clocktrace.js";

describe("stablePath", () => {
  let prefix: string;

  beforeEach(() => {
    prefix = realpathSync(mkdtempSync(join(tmpdir(), "clocktrace-prefix-")));
  });

  afterEach(() => {
    rmSync(prefix, { recursive: true, force: true });
  });

  // The files of an installed copy, with pnpm's link to the store folder.
  const installCopy = (root: string) => {
    for (const file of [storeEntry, helper, bin]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "");
    }
    mkdirSync(join(root, "node_modules/@clocktrace"));
    symlinkSync(
      "../.pnpm/@clocktrace+collector@file+packages+collector_abc/node_modules/@clocktrace/collector",
      join(root, "node_modules/@clocktrace/collector"),
    );
  };

  // Clocktrace 0.1.3 in the Cellar, and an opt link to `current`.
  const homebrew = (current: string) => {
    const keg = join(prefix, "Cellar/clocktrace/0.1.3/libexec");
    installCopy(keg);
    installCopy(join(prefix, "Cellar/clocktrace/0.1.4/libexec"));
    mkdirSync(join(prefix, "opt"));
    symlinkSync(
      `../Cellar/clocktrace/${current}`,
      join(prefix, "opt/clocktrace"),
    );
    return keg;
  };

  it.each([
    { file: storeEntry, saved: linkedEntry },
    { file: helper, saved: helper },
    { file: bin, saved: bin },
  ])(
    "a path in Homebrew's Cellar goes through the links: $saved",
    ({ file, saved }) => {
      // Given: 0.1.3 is the current version
      const keg = homebrew("0.1.3");
      // When
      const path = stablePath(join(keg, file));
      // Then
      expect(path).toBe(join(prefix, "opt/clocktrace/libexec", saved));
    },
  );

  it("a path outside Homebrew stays as it is", () => {
    // Given: an installed copy in a folder with no Cellar
    installCopy(prefix);
    // When
    const path = stablePath(join(prefix, storeEntry));
    // Then
    expect(path).toBe(join(prefix, storeEntry));
  });

  it("a keg the opt link does not name keeps its own path", () => {
    // Given: 0.1.3 runs, and the opt link names 0.1.4
    const keg = homebrew("0.1.4");
    // When
    const path = stablePath(join(keg, bin));
    // Then
    expect(path).toBe(join(keg, bin));
  });
});
