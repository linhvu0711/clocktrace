---
status: amends ADR-0008; amends ADR-0010
---

# Under Homebrew, saved paths go through the links an upgrade keeps

`setup` saves four absolute paths outside the install: Node and the Collector entry in the launchd plist, the Helper beside them, and Node and the MCP entry in each Registration. Node resolves symlinks, so under Homebrew all of them named a version's own Cellar folder. When Homebrew replaced Node 26.15.0, that folder went, and after the next restart neither the Collector nor the MCP server could start. `status` said only `stopped`.

`stablePath` in `packages/collector/src/stable-path.ts` now rewrites a Cellar path to the links that lead to the same file:

- `Cellar/<formula>/<version>/` becomes `opt/<formula>/`, the link Homebrew moves to the new version on each upgrade.
- `node_modules/.pnpm/<folder>/node_modules/` becomes `node_modules/`. The store folder's name holds dependency versions and a hash, so the Collector entry needs this too.

It saves the new path only when that path exists and leads to the file that is running. Every other path stays as it was: a Node from another installer, a workspace checkout, or an old version the `opt` link no longer names. The rule looks at one path at a time, so a checkout run by Homebrew's Node saves that Node through `opt` and its own entry as before.

## Considered options

- Save the bare commands and let PATH find them. Rejected in ADR 0008: a Host started from the Dock does not see Homebrew's folders.
- Save `/opt/homebrew/bin/node`. Rejected: `brew unlink node` removes it, and Homebrew does not link a versioned formula such as `node@22` there by default. The `opt` link is there for both.
- Keep the Cellar paths and have the formula run `setup` after each install. Rejected: an upgrade of Node alone does not run our formula.

## Consequences

- An upgrade of Node needs no `setup`.
- An upgrade of Clocktrace still does. The Collector and the MCP server would start without it, but `setup` is what copies the new `Clocktrace.app` into `~/Applications` and restarts the Collector on the new code.
- A plist or Registration written by 0.1.3 or older keeps its Cellar paths until `setup` runs once.
- `status` checks that the paths in the plist still exist. When one is gone it names it and says to run `clocktrace setup`, since `clocktrace start` would load the same plist.
