import { dirname } from "node:path";

import { Command, CommandExecutor, FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { Data, Effect, Layer, Option, Ref, Schedule, Schema } from "effect";

import { CollectorPaths } from "./paths.js";
import {
  type CollectorPlist,
  CollectorSettingsFromJson,
  collectorLabel,
  collectorPlist,
  InstalledPlist,
  installedPlist,
  startPaths,
} from "./plist.js";

export const LaunchdState = Schema.Struct({
  installed: Schema.Boolean,
  running: Schema.Boolean,
  plist: Schema.NullOr(InstalledPlist),
  installs: Schema.Number,
});

export type LaunchdState = Schema.Schema.Type<typeof LaunchdState>;

export const fakeLaunchd = (
  state: Ref.Ref<LaunchdState>,
  options?: {
    readonly failBootstrap?: boolean;
    readonly bootstrapStuck?: boolean;
    readonly stalledSamples?: number;
    readonly missingPath?: string | undefined;
  },
): Layer.Layer<Launchd> => {
  const failed = () =>
    Effect.fail(
      new LaunchdError({ step: "launchctl bootstrap", detail: "exit 1" }),
    );
  let samples = 0;
  const load = (plist: InstalledPlist) =>
    options?.failBootstrap
      ? failed()
      : Ref.update(state, (s) => ({
          installed: true,
          running: !options?.bootstrapStuck,
          plist,
          installs: s.installs + 1,
        }));
  return Layer.succeed(
    Launchd,
    new Launchd({
      isInstalled: () => Ref.get(state).pipe(Effect.map((s) => s.installed)),
      readPlist: () => Ref.get(state).pipe(Effect.map((s) => s.plist)),
      missingPath: () => Effect.succeed(options?.missingPath ?? null),
      install: (plist) => load(installedPlist(plist)),
      restore: load,
      bootstrap: () =>
        options?.failBootstrap
          ? failed()
          : options?.bootstrapStuck
            ? Effect.void
            : Ref.update(state, (s) => ({ ...s, running: true })),
      bootout: () => Ref.update(state, (s) => ({ ...s, running: false })),
      uninstall: () =>
        Ref.update(state, (s) => ({
          ...s,
          installed: false,
          running: false,
          plist: null,
        })),
      state: () => {
        const stalled = options?.stalledSamples;
        if (stalled !== undefined) {
          return Effect.sync(() => {
            samples += 1;
            return samples > stalled
              ? ("running" as const)
              : ("stopped" as const);
          });
        }
        return Ref.get(state).pipe(
          Effect.map((s) => (s.running ? "running" : "stopped")),
        );
      },
    }),
  );
};

export class LaunchdError extends Data.TaggedError("LaunchdError")<{
  readonly step: string;
  readonly detail: string;
  // The collector log, set on launchctl failures only: a plist write or
  // remove failure happens before the Collector runs, so its cause is in
  // the step and detail, not the log.
  readonly log?: string;
}> {
  override get message(): string {
    const base = `${this.step}: ${this.detail}`;
    return this.log === undefined ? base : `${base} · see ${this.log}`;
  }
}

export type CollectorState = "running" | "stopped";

export const stateFromPrint = (lines: ReadonlyArray<string>): CollectorState =>
  lines.some((l) => l.trim() === "state = running") ? "running" : "stopped";

export class Launchd extends Effect.Service<Launchd>()("Launchd", {
  effect: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const executor = yield* CommandExecutor.CommandExecutor;
    const { plistPath, logDir, logPath } = yield* CollectorPaths;
    const getuid = process.getuid;
    if (getuid === undefined) {
      return yield* Effect.die(new Error("launchd needs a POSIX uid"));
    }
    const domain = `gui/${getuid()}`;
    const exit = (step: string, ...args: ReadonlyArray<string>) =>
      Command.make("launchctl", ...args).pipe(
        Command.exitCode,
        Effect.provideService(CommandExecutor.CommandExecutor, executor),
        Effect.mapError(
          (cause) =>
            new LaunchdError({ step, detail: String(cause), log: logPath }),
        ),
      );
    const state = () =>
      Command.make("launchctl", "print", `${domain}/${collectorLabel}`).pipe(
        Command.lines,
        Effect.provideService(CommandExecutor.CommandExecutor, executor),
        Effect.map(stateFromPrint),
        Effect.mapError(
          (cause) =>
            new LaunchdError({
              step: "launchctl print",
              detail: String(cause),
              log: logPath,
            }),
        ),
      );
    const bootstrap = () =>
      exit("launchctl bootstrap", "bootstrap", domain, plistPath).pipe(
        Effect.flatMap((code) =>
          code === 0 || code === 5
            ? Effect.void
            : Effect.fail(
                new LaunchdError({
                  step: "launchctl bootstrap",
                  detail: `exit ${code}`,
                  log: logPath,
                }),
              ),
        ),
      );
    const kickstart = () =>
      exit(
        "launchctl kickstart",
        "kickstart",
        `${domain}/${collectorLabel}`,
      ).pipe(
        Effect.flatMap((code) =>
          code === 0
            ? Effect.void
            : Effect.fail(
                new LaunchdError({
                  step: "launchctl kickstart",
                  detail: `exit ${code}`,
                  log: logPath,
                }),
              ),
        ),
      );
    const bootout = () =>
      exit("launchctl bootout", "bootout", `${domain}/${collectorLabel}`).pipe(
        Effect.flatMap((code) =>
          code === 0 || code === 3
            ? Effect.void
            : Effect.fail(
                new LaunchdError({
                  step: "launchctl bootout",
                  detail: `exit ${code}`,
                  log: logPath,
                }),
              ),
        ),
      );
    // Writes the plist text, then loads the job from it.
    const load = (text: string) =>
      fs.makeDirectory(dirname(plistPath), { recursive: true }).pipe(
        Effect.andThen(fs.makeDirectory(logDir, { recursive: true })),
        Effect.andThen(fs.writeFileString(plistPath, text)),
        Effect.mapError(
          (e) =>
            new LaunchdError({
              step: `write ${plistPath}`,
              detail: e.message,
            }),
        ),
        // Bootstrap while a previous bootout is still tearing down is
        // accepted but queued behind it, which defers registration ~45 s;
        // wait until launchd reports the job gone so the add lands clean.
        Effect.andThen(
          Effect.ignore(
            exit(
              "launchctl print",
              "print",
              `${domain}/${collectorLabel}`,
            ).pipe(
              Effect.flatMap((code) =>
                code !== 0
                  ? Effect.void
                  : Effect.fail(
                      new LaunchdError({
                        step: "launchctl print",
                        detail: "job still registered",
                        log: logPath,
                      }),
                    ),
              ),
              Effect.retry(
                Schedule.spaced("100 millis").pipe(Schedule.upTo("10 seconds")),
              ),
            ),
          ),
        ),
        Effect.andThen(
          bootstrap().pipe(
            Effect.tapError(() =>
              fs.remove(plistPath, { force: true }).pipe(Effect.ignore),
            ),
          ),
        ),
        // A KeepAlive job re-added after bootout waits ~45 s for launchd's
        // spawn schedule; kickstart spawns it at once, but only once the
        // job is registered, so retry it for a bounded window. Best-effort:
        // a kick that never lands leaves the caller's state poll to catch it.
        Effect.andThen(
          Effect.ignore(
            kickstart().pipe(
              Effect.retry(
                Schedule.spaced("500 millis").pipe(Schedule.upTo("15 seconds")),
              ),
            ),
          ),
        ),
      );
    // The plist's text and plutil's JSON of it, or null when there is none.
    // The file is read first so a read error keeps its own step.
    const plistJson = () =>
      fs.readFileString(plistPath).pipe(
        Effect.catchIf(
          (e) => e._tag === "SystemError" && e.reason === "NotFound",
          () => Effect.succeed(null),
        ),
        Effect.mapError(
          (e) =>
            new LaunchdError({
              step: `read ${plistPath}`,
              detail: e.message,
            }),
        ),
        Effect.flatMap((text) =>
          text === null
            ? Effect.succeed(null)
            : Command.make("plutil", "-convert", "json", "-o", "-", "-").pipe(
                Command.feed(text),
                Command.string,
                Effect.provideService(
                  CommandExecutor.CommandExecutor,
                  executor,
                ),
                Effect.mapError(
                  (cause) =>
                    new LaunchdError({
                      step: "plutil",
                      detail: String(cause),
                    }),
                ),
                Effect.map((json) => ({ text, json })),
              ),
        ),
      );
    return {
      isInstalled: () => fs.exists(plistPath).pipe(Effect.orDie),
      // The text is kept so restore can put the plist back as it was; a
      // plist without our settings has none.
      readPlist: (): Effect.Effect<InstalledPlist | null, LaunchdError> =>
        plistJson().pipe(
          Effect.map((plist) =>
            plist === null
              ? null
              : {
                  text: plist.text,
                  settings: Option.getOrNull(
                    Schema.decodeUnknownOption(CollectorSettingsFromJson)(
                      plist.json,
                    ),
                  ),
                },
          ),
        ),
      // The first file the plist starts the Collector with that is gone, or
      // null. One that cannot be checked counts as gone.
      missingPath: (): Effect.Effect<string | null, LaunchdError> =>
        plistJson().pipe(
          Effect.flatMap((plist) =>
            Effect.findFirst(
              plist === null ? [] : startPaths(plist.json),
              (path) =>
                fs.exists(path).pipe(
                  Effect.orElseSucceed(() => false),
                  Effect.map((exists) => !exists),
                ),
            ),
          ),
          Effect.map(Option.getOrNull),
        ),
      bootstrap,
      bootout,
      state,
      // Remove the plist only after the job is unloaded. bootout already
      // treats an absent job (exit 3) as success; any other unload failure
      // keeps the plist so a still-loaded job is not orphaned.
      uninstall: () =>
        bootout().pipe(
          Effect.andThen(
            fs.remove(plistPath, { force: true }).pipe(
              Effect.mapError(
                (e) =>
                  new LaunchdError({
                    step: `remove ${plistPath}`,
                    detail: e.message,
                  }),
              ),
            ),
          ),
        ),
      install: (plist: CollectorPlist) => load(collectorPlist(plist)),
      // Puts a plist readPlist gave back as it was, in any layout.
      restore: (plist: InstalledPlist) => load(plist.text),
    };
  }),
  dependencies: [NodeContext.layer],
}) {
  // biome-ignore lint/style/useNamingConvention: layers are PascalCase
  static Test = Layer.unwrapEffect(
    Effect.map(
      Ref.make<LaunchdState>({
        installed: true,
        running: true,
        plist: null,
        installs: 0,
      }),
      fakeLaunchd,
    ),
  );
}
