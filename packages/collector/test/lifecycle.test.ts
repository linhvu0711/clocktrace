import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { NodeFileSystem } from "@effect/platform-node";
import {
  ConfigProvider,
  Effect,
  Exit,
  Layer,
  Option,
  Ref,
  Schedule,
  Schema,
} from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { App, AppError, type AppInstall, lsregisterPath } from "../src/app.js";
import {
  fakeLaunchd,
  Launchd,
  LaunchdError,
  type LaunchdState,
} from "../src/launchd.js";
import {
  CollectorNotLoadedError,
  type InstallProgress,
  Lifecycle,
  type Restored,
} from "../src/lifecycle.js";
import { CollectorPaths, collectorPaths } from "../src/paths.js";
import {
  type CollectorPlist,
  CollectorSettingsFromJson,
  collectorPlist,
  type InstalledPlist,
  installedPlist,
} from "../src/plist.js";
import { fakeExecutor } from "./mock-executor.js";

// The previous agent's plist, in every case that has one.
const samplePlist: CollectorPlist = {
  app: "/Users/me/Applications/Clocktrace.app/Contents/MacOS/Clocktrace",
  node: "/usr/local/bin/node",
  entry: "/repo/main.js",
  databasePath: "/old/clocktrace.db",
  helperPath: "/old-helper",
  logPath: "/Users/me/Library/Logs/clocktrace/collector.log",
};

const fresh: LaunchdState = {
  installed: false,
  running: false,
  plist: null,
  installs: 0,
};

const withAgent: LaunchdState = {
  installed: true,
  running: true,
  plist: installedPlist(samplePlist),
  installs: 1,
};

const settings = { databasePath: "/data/clocktrace.db", helperPath: "/stub" };

// Counts installs, commits, and rollbacks, like the real App on disk.
const fakeApp = (
  installs: Ref.Ref<number>,
  committed: Ref.Ref<number>,
  rolledBack: Ref.Ref<number>,
) =>
  Layer.succeed(
    App,
    new App({
      isInstalled: () => Effect.map(Ref.get(installs), (n) => n > 0),
      install: () =>
        Ref.getAndUpdate(installs, (n) => n + 1).pipe(
          Effect.map((n): AppInstall => (n > 0 ? "replaced" : "fresh")),
        ),
      commit: () => Ref.update(committed, (n) => n + 1),
      rollback: () => Ref.update(rolledBack, (n) => n + 1),
      remove: () => Ref.set(installs, 0).pipe(Effect.as("removed" as const)),
    }),
  );

// The first install fails at bootstrap; later ones (the restore) pass.
const failFirstInstall = (state: Ref.Ref<LaunchdState>) =>
  Layer.effect(
    Launchd,
    Effect.gen(function* () {
      const base = yield* Launchd;
      const calls = yield* Ref.make(0);
      return new Launchd({
        ...base,
        install: (plist) =>
          Ref.getAndUpdate(calls, (n) => n + 1).pipe(
            Effect.flatMap((n) =>
              n === 0
                ? Effect.fail(
                    new LaunchdError({
                      step: "launchctl bootstrap",
                      detail: "exit 1",
                    }),
                  )
                : base.install(plist),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(fakeLaunchd(state)));

// The bootstrap never reaches running and the unload fails, so a restore
// stops at its first step.
const unloadFails = (state: Ref.Ref<LaunchdState>) =>
  Layer.effect(
    Launchd,
    Effect.map(
      Launchd,
      (base) =>
        new Launchd({
          ...base,
          uninstall: () =>
            Effect.fail(
              new LaunchdError({
                step: "launchctl bootout",
                detail: "exit 1",
              }),
            ),
        }),
    ),
  ).pipe(Layer.provide(fakeLaunchd(state, { bootstrapStuck: true })));

// The installed plist cannot be read.
const readError = new LaunchdError({
  step: "read /Users/me/Library/LaunchAgents/com.clocktrace.collector.plist",
  detail: "EACCES: permission denied",
});

const readPlistFails = (state: Ref.Ref<LaunchdState>) =>
  Layer.effect(
    Launchd,
    Effect.map(
      Launchd,
      (base) =>
        new Launchd({
          ...base,
          readPlist: () => Effect.fail(readError),
        }),
    ),
  ).pipe(Layer.provide(fakeLaunchd(state)));

// The old job cannot be booted out; it keeps running as it was.
const bootoutError = new LaunchdError({
  step: "launchctl bootout",
  detail: "exit 5",
  log: "/Users/me/Library/Logs/clocktrace/collector.log",
});

const bootoutFails = (state: Ref.Ref<LaunchdState>) =>
  Layer.effect(
    Launchd,
    Effect.map(
      Launchd,
      (base) =>
        new Launchd({
          ...base,
          bootout: () => Effect.fail(bootoutError),
        }),
    ),
  ).pipe(Layer.provide(fakeLaunchd(state)));

// The old job's bootout is stopped (Ctrl-C).
const bootoutStops = (state: Ref.Ref<LaunchdState>) =>
  Layer.effect(
    Launchd,
    Effect.map(
      Launchd,
      (base) =>
        new Launchd({
          ...base,
          bootout: () => Effect.interrupt,
        }),
    ),
  ).pipe(Layer.provide(fakeLaunchd(state)));

const run = <A, E>(
  initial: LaunchdState,
  use: (
    lifecycle: Lifecycle,
    progress: InstallProgress<never>,
  ) => Effect.Effect<A, E>,
  opts: {
    readonly launchd?: Parameters<typeof fakeLaunchd>[1];
    readonly launchdLayer?: (
      state: Ref.Ref<LaunchdState>,
    ) => Layer.Layer<Launchd>;
    readonly app?: Layer.Layer<App>;
  } = {},
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const state = yield* Ref.make(initial);
      const installs = yield* Ref.make(0);
      const commits = yield* Ref.make(0);
      const rollbacks = yield* Ref.make(0);
      const steps = yield* Ref.make<ReadonlyArray<string>>([]);
      const restored = yield* Ref.make<Restored | null>(null);
      const progress: InstallProgress<never> = {
        done: (step) => Ref.update(steps, (s) => [...s, step]),
        starting: (wait) =>
          Ref.update(steps, (s) => [...s, "starting"]).pipe(
            Effect.andThen(wait),
          ),
        stopping: (undo) =>
          Ref.update(steps, (s) => [...s, "stopping"]).pipe(
            Effect.andThen(undo),
            Effect.flatMap((r) => Ref.set(restored, r)),
          ),
      };
      const layer = Lifecycle.Default(Schedule.recurs(3)).pipe(
        Layer.provide(
          Layer.mergeAll(
            (opts.launchdLayer ?? ((s) => fakeLaunchd(s, opts.launchd)))(state),
            opts.app ?? fakeApp(installs, commits, rollbacks),
            CollectorPaths.Default("/Users/me"),
          ),
        ),
      );
      const exit = yield* Effect.exit(
        Effect.flatMap(Lifecycle, (l) => use(l, progress)).pipe(
          Effect.provide(layer),
        ),
      );
      return {
        exit,
        steps: yield* Ref.get(steps),
        state: yield* Ref.get(state),
        appInstalls: yield* Ref.get(installs),
        appCommits: yield* Ref.get(commits),
        appRollbacks: yield* Ref.get(rollbacks),
        restored: yield* Ref.get(restored),
      };
    }),
  );

const install = (l: Lifecycle, p: InstallProgress<never>) =>
  l.install(settings, p);

describe("Lifecycle.install", () => {
  // A Homebrew prefix whose opt link names the only Node keg.
  const homebrewNode = (prefix: string) => {
    const keg = join(prefix, "Cellar", "node", "26.15.0", "bin");
    mkdirSync(keg, { recursive: true });
    writeFileSync(join(keg, "node"), "");
    mkdirSync(join(prefix, "opt"));
    symlinkSync("../Cellar/node/26.15.0", join(prefix, "opt", "node"));
    return {
      running: join(keg, "node"),
      saved: join(prefix, "opt", "node", "bin", "node"),
    };
  };

  it.each([
    {
      from: "a Node outside Homebrew",
      nodeIn: () => ({
        running: "/usr/local/bin/node",
        saved: "/usr/local/bin/node",
      }),
    },
    { from: "Homebrew's Node", nodeIn: homebrewNode },
  ])(
    "install on a fresh Mac loads the Collector, run by $from",
    async ({ nodeIn }) => {
      // Given: no agent, no App
      const prefix = realpathSync(mkdtempSync(join(tmpdir(), "clocktrace-")));
      const node = nodeIn(prefix);
      const execPath = process.execPath;
      process.execPath = node.running;
      // When
      const { exit, steps, state, appCommits } = await run(
        fresh,
        install,
      ).finally(() => {
        process.execPath = execPath;
        rmSync(prefix, { recursive: true, force: true });
      });
      // Then
      expect(exit).toEqual(Exit.succeed("loaded"));
      expect(steps).toEqual(["app", "agent", "starting"]);
      expect(state).toEqual({
        installed: true,
        running: true,
        installs: 1,
        plist: installedPlist({
          app: "/Users/me/Applications/Clocktrace.app/Contents/MacOS/Clocktrace",
          node: node.saved,
          entry: fileURLToPath(new URL("../src/main.js", import.meta.url)),
          databasePath: "/data/clocktrace.db",
          helperPath: "/stub",
          logPath: "/Users/me/Library/Logs/clocktrace/collector.log",
        }),
      });
      expect(appCommits).toBe(1);
    },
  );

  it("install again rewrites the agent and loads it", async () => {
    // Given: a running agent from an earlier install
    const { exit, state, appCommits } = await run(
      {
        installed: true,
        running: true,
        plist: installedPlist(samplePlist),
        installs: 1,
      },
      install,
    );
    // Then
    expect(exit).toEqual(Exit.succeed("loaded"));
    expect(state.installs).toBe(2);
    expect(appCommits).toBe(1);
  });

  it("install over a stopped agent loads it again", async () => {
    // Given: the plist present, the Collector not loaded
    const { exit, state } = await run(
      {
        installed: true,
        running: false,
        plist: installedPlist(samplePlist),
        installs: 1,
      },
      install,
    );
    // Then
    expect(exit).toEqual(Exit.succeed("loaded"));
    expect(state.running).toBe(true);
    expect(state.installs).toBe(2);
  });

  it("a slow start still loads", async () => {
    // Given: the Collector reaches running only after two stopped samples
    const { exit } = await run(fresh, install, {
      launchd: { stalledSamples: 2 },
    });
    // Then: the bounded wait outlasts them
    expect(exit).toEqual(Exit.succeed("loaded"));
  });

  it("a failed App install stops before the agent", async () => {
    // Given: the App install fails at codesign
    const appFails = Layer.succeed(
      App,
      new App({
        isInstalled: () => Effect.succeed(false),
        install: () =>
          Effect.fail(new AppError({ step: "codesign", detail: "exit 1" })),
        commit: () => Effect.void,
        rollback: () => Effect.void,
        remove: () => Effect.succeed("absent" as const),
      }),
    );
    // When
    const { exit, steps, state } = await run(fresh, install, {
      app: appFails,
    });
    // Then
    expect(exit).toEqual(
      Exit.fail(new AppError({ step: "codesign", detail: "exit 1" })),
    );
    expect(steps).toEqual([]);
    expect(state.installs).toBe(0);
  });

  it("a stop before the App swap undoes nothing", async () => {
    // Given: a running agent; the App install is stopped (Ctrl-C)
    const appStops = Layer.succeed(
      App,
      new App({
        isInstalled: () => Effect.succeed(true),
        install: () => Effect.interrupt,
        commit: () => Effect.void,
        rollback: () => Effect.void,
        remove: () => Effect.succeed("absent" as const),
      }),
    );
    // When
    const { exit, steps, state, restored } = await run(withAgent, install, {
      app: appStops,
    });
    // Then: nothing to undo, so no stopping step
    expect(Exit.isInterrupted(exit)).toBe(true);
    expect(steps).toEqual([]);
    expect(restored).toBeNull();
    expect(state).toEqual(withAgent);
  });
});

describe("Lifecycle.install restores", () => {
  it("a failed bootstrap puts the old App and plist back", async () => {
    // Given: a running agent; the new agent's bootstrap fails
    // When
    const { exit, steps, state, appRollbacks, appCommits } = await run(
      withAgent,
      install,
      { launchdLayer: failFirstInstall },
    );
    // Then
    expect(exit).toEqual(
      Exit.fail(
        new CollectorNotLoadedError({
          cause: new LaunchdError({
            step: "launchctl bootstrap",
            detail: "exit 1",
          }),
          appRestored: true,
          agentRestored: true,
        }),
      ),
    );
    expect(steps).toEqual(["app"]);
    expect(state.plist).toEqual(installedPlist(samplePlist));
    expect(state.installed).toBe(true);
    expect(appRollbacks).toBe(1);
    expect(appCommits).toBe(0);
  });

  it("a failed fresh install leaves no plist", async () => {
    // Given: no agent; the bootstrap fails
    // When
    const { exit, state } = await run(fresh, install, {
      launchd: { failBootstrap: true },
    });
    // Then
    expect(exit).toEqual(
      Exit.fail(
        new CollectorNotLoadedError({
          cause: new LaunchdError({
            step: "launchctl bootstrap",
            detail: "exit 1",
          }),
          appRestored: true,
          agentRestored: true,
        }),
      ),
    );
    expect(state.plist).toBe(null);
    expect(state.installs).toBe(0);
  });

  it("a stuck bootstrap over an old agent puts it back", async () => {
    // Given: a running agent; the new one loads but never runs
    // When
    const { exit, steps, state, appRollbacks, appCommits } = await run(
      withAgent,
      install,
      { launchd: { bootstrapStuck: true } },
    );
    // Then
    expect(exit).toEqual(
      Exit.fail(
        new CollectorNotLoadedError({
          cause: new LaunchdError({
            step: "launchctl bootstrap",
            detail: "collector did not start",
            log: "/Users/me/Library/Logs/clocktrace/collector.log",
          }),
          appRestored: true,
          agentRestored: true,
        }),
      ),
    );
    expect(steps).toEqual(["app", "agent", "starting"]);
    expect(state.plist).toEqual(installedPlist(samplePlist));
    expect(state.installed).toBe(true);
    expect(state.installs).toBe(3);
    expect(appRollbacks).toBe(1);
    expect(appCommits).toBe(0);
  });

  it("a fresh stuck bootstrap removes the plist", async () => {
    // Given: no agent; the new one loads but never runs
    // When
    const { exit, state } = await run(fresh, install, {
      launchd: { bootstrapStuck: true },
    });
    // Then
    expect(Exit.isFailure(exit)).toBe(true);
    expect(state.plist).toBe(null);
    expect(state.installed).toBe(false);
  });

  it("an App that cannot be put back is named in the failure", async () => {
    // Given: a stuck bootstrap over an agent, and an App rollback that fails
    const rollbackFails = Layer.succeed(
      App,
      new App({
        isInstalled: () => Effect.succeed(true),
        install: () => Effect.succeed("replaced" as const),
        commit: () => Effect.void,
        rollback: () =>
          Effect.fail(new AppError({ step: "rename", detail: "busy" })),
        remove: () => Effect.succeed("removed" as const),
      }),
    );
    // When
    const { exit } = await run(withAgent, install, {
      launchd: { bootstrapStuck: true },
      app: rollbackFails,
    });
    // Then
    expect(exit).toEqual(
      Exit.fail(
        new CollectorNotLoadedError({
          cause: new LaunchdError({
            step: "launchctl bootstrap",
            detail: "collector did not start",
            log: "/Users/me/Library/Logs/clocktrace/collector.log",
          }),
          appRestored: false,
          agentRestored: true,
        }),
      ),
    );
  });
  it("a failed bootstrap puts a plist from before the spawn verb back as it was", async () => {
    // Given: a running agent whose plist has the old layout, which install
    // never writes; the new agent's bootstrap fails
    const legacy: InstalledPlist = {
      text: "<plist><!-- node main.js, no spawn verb --></plist>",
      settings: {
        databasePath: "/Volumes/Work/clocktrace.db",
        helperPath: "/old-helper",
      },
    };
    // When
    const { state } = await run(
      { installed: true, running: true, plist: legacy, installs: 1 },
      install,
      { launchdLayer: failFirstInstall },
    );
    // Then: the old plist is back, text and all
    expect(state.plist).toEqual(legacy);
    expect(state.installed).toBe(true);
  });

  it("an old plist that cannot be put back is named in the failure", async () => {
    // Given: a running agent, and every bootstrap fails, the restore's too
    // When
    const { exit, state, appRollbacks } = await run(withAgent, install, {
      launchd: { failBootstrap: true },
    });
    // Then: the App came back, the old agent did not
    expect(exit).toEqual(
      Exit.fail(
        new CollectorNotLoadedError({
          cause: new LaunchdError({
            step: "launchctl bootstrap",
            detail: "exit 1",
          }),
          appRestored: true,
          agentRestored: false,
        }),
      ),
    );
    expect(appRollbacks).toBe(1);
    expect(state.plist).toBe(null);
  });

  it("an unload that fails leaves the App not put back", async () => {
    // Given: a stuck bootstrap over an agent, and an unload that fails, so
    // the restore stops before the App rollback
    // When
    const { exit, appRollbacks } = await run(withAgent, install, {
      launchdLayer: unloadFails,
    });
    // Then: the failure says the App did not come back
    expect(exit).toEqual(
      Exit.fail(
        new CollectorNotLoadedError({
          cause: new LaunchdError({
            step: "launchctl bootstrap",
            detail: "collector did not start",
            log: "/Users/me/Library/Logs/clocktrace/collector.log",
          }),
          appRestored: false,
          agentRestored: false,
        }),
      ),
    );
    expect(appRollbacks).toBe(0);
  });

  it("a fresh install whose cleanup fails has no old agent to put back", async () => {
    // Given: no agent before, a stuck bootstrap, and an unload that fails
    // When
    const { exit } = await run(fresh, install, { launchdLayer: unloadFails });
    // Then: only the App counts as not put back
    expect(exit).toEqual(
      Exit.fail(
        new CollectorNotLoadedError({
          cause: new LaunchdError({
            step: "launchctl bootstrap",
            detail: "collector did not start",
            log: "/Users/me/Library/Logs/clocktrace/collector.log",
          }),
          appRestored: false,
          agentRestored: true,
        }),
      ),
    );
  });
});

// Stops (Ctrl-C) during the wait for Loaded.
const stopWhileStarting = (l: Lifecycle, p: InstallProgress<never>) =>
  l.install(settings, { ...p, starting: () => Effect.interrupt });

describe("Lifecycle.install stopped", () => {
  it("a stop while waiting for Loaded puts the old App and plist back", async () => {
    // Given: a running agent; the wait for Loaded is stopped
    // When
    const { exit, steps, state, restored, appRollbacks, appCommits } =
      await run(withAgent, stopWhileStarting);
    // Then: the undo ran inside stopping and put both back
    expect(Exit.isInterrupted(exit)).toBe(true);
    expect(steps).toEqual(["app", "agent", "stopping"]);
    expect(restored).toEqual({ appRestored: true, agentRestored: true });
    expect(appRollbacks).toBe(1);
    expect(appCommits).toBe(0);
    expect(state.plist).toEqual(installedPlist(samplePlist));
    expect(state.installed).toBe(true);
    expect(state.running).toBe(true);
  });

  it("a stop during the bootout puts the old App and plist back", async () => {
    // Given: a running agent whose bootout is stopped
    // When
    const { exit, steps, state, restored, appRollbacks, appCommits } =
      await run(withAgent, install, { launchdLayer: bootoutStops });
    // Then
    expect(Exit.isInterrupted(exit)).toBe(true);
    expect(steps).toEqual(["app", "stopping"]);
    expect(restored).toEqual({ appRestored: true, agentRestored: true });
    expect(appRollbacks).toBe(1);
    expect(appCommits).toBe(0);
    expect(state.plist).toEqual(installedPlist(samplePlist));
    expect(state.running).toBe(true);
  });

  it("a stop during a fresh install removes the new plist", async () => {
    // Given: no agent before; the wait for Loaded is stopped
    // When
    const { exit, steps, state, restored, appRollbacks } = await run(
      fresh,
      stopWhileStarting,
    );
    // Then
    expect(Exit.isInterrupted(exit)).toBe(true);
    expect(steps).toEqual(["app", "agent", "stopping"]);
    expect(restored).toEqual({ appRestored: true, agentRestored: true });
    expect(appRollbacks).toBe(1);
    expect(state.plist).toBeNull();
    expect(state.installed).toBe(false);
  });

  it("a stop whose unload fails reports nothing put back", async () => {
    // Given: a running agent, and an unload that fails, so the undo stops
    // before the App rollback
    // When
    const { exit, restored, appRollbacks } = await run(
      withAgent,
      stopWhileStarting,
      { launchdLayer: unloadFails },
    );
    // Then
    expect(Exit.isInterrupted(exit)).toBe(true);
    expect(restored).toEqual({ appRestored: false, agentRestored: false });
    expect(appRollbacks).toBe(0);
  });
});

describe("Lifecycle settings", () => {
  const withPlistDb: LaunchdState = {
    installed: true,
    running: true,
    plist: installedPlist({
      ...samplePlist,
      databasePath: "/plist/clocktrace.db",
    }),
    installs: 1,
  };

  const databasePath =
    (env: ReadonlyArray<[string, string]>) => (l: Lifecycle) =>
      l
        .databasePath()
        .pipe(Effect.withConfigProvider(ConfigProvider.fromMap(new Map(env))));

  it("the settings read back after an install", async () => {
    // Given: an install with the database and Helper below
    // When
    const { exit } = await run(fresh, (l, p) =>
      l.install(settings, p).pipe(Effect.andThen(l.settings())),
    );
    // Then
    expect(exit).toEqual(
      Exit.succeed({
        databasePath: "/data/clocktrace.db",
        helperPath: "/stub",
      }),
    );
  });

  it("no plist has no settings", async () => {
    // Given: no agent
    // When
    const { exit } = await run(fresh, (l) => l.settings());
    // Then
    expect(exit).toEqual(Exit.succeed(null));
  });

  it("CLOCKTRACE_DB wins over the plist", async () => {
    // Given: the plist names one database and the env another
    // When
    const { exit } = await run(
      withPlistDb,
      databasePath([["CLOCKTRACE_DB", "/env/clocktrace.db"]]),
    );
    // Then
    expect(exit).toEqual(Exit.succeed("/env/clocktrace.db"));
  });

  it("the plist's database comes next", async () => {
    // Given: the plist names a database; no env
    // When
    const { exit } = await run(withPlistDb, databasePath([]));
    // Then
    expect(exit).toEqual(Exit.succeed("/plist/clocktrace.db"));
  });

  it("the default database comes last", async () => {
    // Given: no plist, no env
    // When
    const { exit } = await run(fresh, databasePath([]));
    // Then
    expect(exit).toEqual(
      Exit.succeed(
        "/Users/me/Library/Application Support/clocktrace/clocktrace.db",
      ),
    );
  });
});

const input = {
  app: "/Users/me/Applications/Clocktrace.app/Contents/MacOS/Clocktrace",
  node: "/usr/local/bin/node",
  entry: "/repo/packages/collector/dist/main.js",
  databasePath:
    "/Users/me/Library/Application Support/clocktrace/clocktrace.db",
  helperPath: "/repo/packages/helper/.build/release/clocktrace-helper",
  logPath: "/Users/me/Library/Logs/clocktrace/collector.log",
};

describe("the Collector plist", () => {
  it("runs the Collector through the app's spawn verb with RunAtLoad and KeepAlive", () => {
    // Given: input
    // When
    const plist = collectorPlist(input);
    // Then
    expect(plist).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.clocktrace.collector</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/me/Applications/Clocktrace.app/Contents/MacOS/Clocktrace</string>
    <string>spawn</string>
    <string>/usr/local/bin/node</string>
    <string>/repo/packages/collector/dist/main.js</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CLOCKTRACE_DB</key>
    <string>/Users/me/Library/Application Support/clocktrace/clocktrace.db</string>
    <key>CLOCKTRACE_HELPER</key>
    <string>/repo/packages/helper/.build/release/clocktrace-helper</string>
  </dict>
  <key>StandardOutPath</key>
  <string>/Users/me/Library/Logs/clocktrace/collector.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/me/Library/Logs/clocktrace/collector.log</string>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`);
  });

  it("a value with & is escaped", () => {
    // Given: the same input with an & in the entry path
    // When
    const plist = collectorPlist({ ...input, entry: "/Users/a&b/main.js" });
    // Then
    expect(plist).toContain("<string>/Users/a&amp;b/main.js</string>");
    expect(plist).not.toContain("a&b/");
  });

  it("no CLI word is in the plist", () => {
    // Given: the first test's input
    // When
    const has = /clocktrace (run|setup|start|stop|status|permissions|mcp)/.test(
      collectorPlist(input),
    );
    // Then
    expect(has).toBe(false);
  });

  // What `plutil -convert json` printed on a Mac for a plist collectorPlist
  // wrote, slashes escaped as plutil escapes them.
  const plutilJson = String.raw`{"Label":"com.clocktrace.collector","ProgramArguments":["\/Users\/me\/Applications\/Clocktrace.app\/Contents\/MacOS\/Clocktrace","spawn","\/usr\/local\/bin\/node","\/repo\/packages\/collector\/dist\/main.js"],"RunAtLoad":true,"KeepAlive":true,"EnvironmentVariables":{"CLOCKTRACE_DB":"\/Users\/me\/Work & <Play>\/clocktrace.db","CLOCKTRACE_HELPER":"\/repo\/packages\/helper\/.build\/release\/clocktrace-helper"},"StandardOutPath":"\/Users\/me\/Library\/Logs\/clocktrace\/collector.log","StandardErrorPath":"\/Users\/me\/Library\/Logs\/clocktrace\/collector.log","ProcessType":"Background"}`;

  it("the settings read back from plutil's JSON", () => {
    // Given: plutil's JSON for a plist with a database path holding & and <
    const text = plutilJson;
    // When
    const settings = Schema.decodeUnknownSync(CollectorSettingsFromJson)(text);
    // Then
    expect(settings).toEqual({
      databasePath: "/Users/me/Work & <Play>/clocktrace.db",
      helperPath: "/repo/packages/helper/.build/release/clocktrace-helper",
    });
  });

  it("a plist from before the spawn verb still gives its settings", () => {
    // Given: the layout before the App owned the grants (ADR 0007), where
    // launchd ran node on the entry directly
    const text = plutilJson.replace(
      String.raw`"\/Users\/me\/Applications\/Clocktrace.app\/Contents\/MacOS\/Clocktrace","spawn",`,
      "",
    );
    // When
    const settings = Schema.decodeUnknownOption(CollectorSettingsFromJson)(
      text,
    );
    // Then
    expect(text).not.toContain("spawn");
    expect(settings).toEqual(
      Option.some({
        databasePath: "/Users/me/Work & <Play>/clocktrace.db",
        helperPath: "/repo/packages/helper/.build/release/clocktrace-helper",
      }),
    );
  });

  it("a plist without our keys has no settings", () => {
    // Given: a plist some other tool wrote
    const text = String.raw`{"Label":"com.example.other","ProgramArguments":["\/usr\/bin\/true"]}`;
    // When
    const settings = Schema.decodeUnknownOption(CollectorSettingsFromJson)(
      text,
    );
    // Then
    expect(settings).toEqual(Option.none());
  });
});

// The real App on a temp home, so a case can check what is left on disk.
// codesign and lsregister answer 0; any other command exits 1.
const diskApp = (home: string) => {
  const appPath = collectorPaths(home).appPath;
  return Layer.unwrapEffect(
    Effect.map(
      fakeExecutor({
        [`codesign -dv ${appPath}.new/Contents/MacOS/Clocktrace`]: { code: 0 },
        [`codesign --force --sign - ${appPath}.new`]: { code: 0 },
        [`${lsregisterPath} -f ${appPath}`]: { code: 0 },
        [`${lsregisterPath} -u ${appPath}`]: { code: 0 },
      }),
      ({ layer }) =>
        App.DefaultWithoutDependencies.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeFileSystem.layer,
              CollectorPaths.Default(home),
              layer,
            ),
          ),
        ),
    ),
  );
};

describe("Lifecycle.install on disk", () => {
  let home: string;
  let buildDir: string;
  let helperPath: string;
  let appPath: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "clocktrace-home-"));
    buildDir = mkdtempSync(join(tmpdir(), "clocktrace-build-"));
    helperPath = join(buildDir, "clocktrace-helper");
    writeFileSync(helperPath, "helper-bytes");
    appPath = collectorPaths(home).appPath;
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(buildDir, { recursive: true, force: true });
  });

  const installHere = (l: Lifecycle, p: InstallProgress<never>) =>
    l.install({ ...settings, helperPath }, p);

  const writeOldApp = () => {
    mkdirSync(join(appPath, "Contents", "MacOS"), { recursive: true });
    writeFileSync(
      join(appPath, "Contents", "MacOS", "Clocktrace"),
      "old-bytes",
    );
  };

  const liveApp = () =>
    readFileSync(join(appPath, "Contents", "MacOS", "Clocktrace"), "utf8");

  it("a failed first setup leaves no App on disk", async () => {
    // Given: no agent and no App; the bootstrap fails
    // When
    const { exit, state } = await run(fresh, installHere, {
      launchd: { failBootstrap: true },
      app: diskApp(home),
    });
    // Then: the App, its siblings, and the plist are all gone
    expect(exit).toEqual(
      Exit.fail(
        new CollectorNotLoadedError({
          cause: new LaunchdError({
            step: "launchctl bootstrap",
            detail: "exit 1",
          }),
          appRestored: true,
          agentRestored: true,
        }),
      ),
    );
    expect(existsSync(appPath)).toBe(false);
    expect(existsSync(`${appPath}.old`)).toBe(false);
    expect(existsSync(`${appPath}.new`)).toBe(false);
    expect(state.plist).toBe(null);
    expect(state.installed).toBe(false);
  });

  it("a failed re-run puts the old App back on disk", async () => {
    // Given: an old App and a running agent; the new agent's bootstrap fails
    writeOldApp();
    // When
    const { exit, state } = await run(withAgent, installHere, {
      launchdLayer: failFirstInstall,
      app: diskApp(home),
    });
    // Then: the old App and the old plist are back
    expect(exit).toEqual(
      Exit.fail(
        new CollectorNotLoadedError({
          cause: new LaunchdError({
            step: "launchctl bootstrap",
            detail: "exit 1",
          }),
          appRestored: true,
          agentRestored: true,
        }),
      ),
    );
    expect(liveApp()).toBe("old-bytes");
    expect(existsSync(`${appPath}.old`)).toBe(false);
    expect(state.plist).toEqual(installedPlist(samplePlist));
  });

  it("a stop while waiting for Loaded puts the old App back on disk", async () => {
    // Given: an old App and a running agent; the wait for Loaded is stopped
    writeOldApp();
    // When
    const { exit, state } = await run(
      withAgent,
      (l, p) => installHere(l, { ...p, starting: () => Effect.interrupt }),
      { app: diskApp(home) },
    );
    // Then: the old App and the old plist are back, and no .old is left
    expect(Exit.isInterrupted(exit)).toBe(true);
    expect(liveApp()).toBe("old-bytes");
    expect(existsSync(`${appPath}.old`)).toBe(false);
    expect(existsSync(`${appPath}.new`)).toBe(false);
    expect(state.plist).toEqual(installedPlist(samplePlist));
  });

  it("a plist that cannot be read changes nothing on disk", async () => {
    // Given: an old App and a running agent whose plist cannot be read
    writeOldApp();
    // When
    const { exit, steps, state } = await run(withAgent, installHere, {
      launchdLayer: readPlistFails,
      app: diskApp(home),
    });
    // Then: the read error, and the old App and agent as they were
    expect(exit).toEqual(Exit.fail(readError));
    expect(steps).toEqual([]);
    expect(liveApp()).toBe("old-bytes");
    expect(existsSync(`${appPath}.old`)).toBe(false);
    expect(existsSync(`${appPath}.new`)).toBe(false);
    expect(state).toEqual(withAgent);
  });

  it("a failed bootout puts the old App back and keeps the old Collector", async () => {
    // Given: an old App and a running agent that cannot be booted out
    writeOldApp();
    // When
    const { exit, steps, state } = await run(withAgent, installHere, {
      launchdLayer: bootoutFails,
      app: diskApp(home),
    });
    // Then: the old App is live again and the old agent still runs
    expect(exit).toEqual(
      Exit.fail(
        new CollectorNotLoadedError({
          cause: bootoutError,
          appRestored: true,
          agentRestored: true,
        }),
      ),
    );
    expect(steps).toEqual(["app"]);
    expect(liveApp()).toBe("old-bytes");
    expect(existsSync(`${appPath}.old`)).toBe(false);
    expect(existsSync(`${appPath}.new`)).toBe(false);
    expect(state).toEqual(withAgent);
  });
});
