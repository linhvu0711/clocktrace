import {
  App,
  AppMissingError,
  CollectorPaths,
  collectorFix,
  Launchd,
} from "@clocktrace/collector";
import { Command } from "@effect/cli";
import type { FileSystem } from "@effect/platform";
import { Data, Effect } from "effect";

import { line, mark, Style } from "./format.js";
import { type ReportedError, reportLaunchd } from "./output.js";
import { Prompt } from "./prompt.js";
import { type NotSetUpError, requireSetUp } from "./set-up.js";

export class StartPathMissingError extends Data.TaggedError(
  "StartPathMissingError",
)<{
  readonly path: string;
}> {
  override get message(): string {
    return collectorFix({ collector: "stopped", missingPath: this.path }).join(
      ", ",
    );
  }
}

export const start = (): Effect.Effect<
  void,
  NotSetUpError | ReportedError | AppMissingError | StartPathMissingError,
  Prompt | Launchd | App | CollectorPaths | FileSystem.FileSystem | Style
> =>
  requireSetUp.pipe(
    Effect.andThen(
      Effect.gen(function* () {
        const launchd = yield* Launchd;
        const prompt = yield* Prompt;
        const look = yield* Style;
        const app = yield* App;
        if (!(yield* app.isInstalled())) {
          const { appMainPath } = yield* CollectorPaths;
          return yield* new AppMissingError({ path: appMainPath });
        }
        // bootstrap passes even when a file the job starts with is gone.
        const missingPath = yield* reportLaunchd(launchd.missingPath());
        if (missingPath !== null) {
          return yield* new StartPathMissingError({ path: missingPath });
        }
        yield* reportLaunchd(launchd.bootstrap());
        yield* prompt.print(
          line([mark("ok", look), " collector running"], look),
        );
      }),
    ),
  );

export const startCommand = Command.make("start", {}, () => start()).pipe(
  Command.withDescription("start the collector"),
);
