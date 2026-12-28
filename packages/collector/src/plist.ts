import { Option, Schema } from "effect";

export const collectorLabel = "com.clocktrace.collector";

const escapeXml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// What the Collector's plist holds: how launchd starts it and the settings
// it runs with.
export const CollectorPlist = Schema.Struct({
  app: Schema.String,
  node: Schema.String,
  entry: Schema.String,
  databasePath: Schema.String,
  helperPath: Schema.String,
  logPath: Schema.String,
});

export type CollectorPlist = Schema.Schema.Type<typeof CollectorPlist>;

// A key of plutil's JSON, read under a camelCase name.
const plistKey = <S extends Schema.Schema.Any>(key: string, schema: S) =>
  Schema.propertySignature(schema).pipe(Schema.fromKey(key));

// The settings the Collector runs with, written into its plist.
export const CollectorSettings = Schema.Struct({
  databasePath: Schema.String,
  helperPath: Schema.String,
});

export type CollectorSettings = Schema.Schema.Type<typeof CollectorSettings>;

// The settings in the JSON `plutil -convert json` prints for a Collector
// plist. Every layout setup has written holds them under the same keys, so
// a plist from before the `spawn` verb still gives them.
const PlutilSettings = Schema.Struct({
  environment: plistKey(
    "EnvironmentVariables",
    Schema.Struct({
      databasePath: plistKey("CLOCKTRACE_DB", Schema.String),
      helperPath: plistKey("CLOCKTRACE_HELPER", Schema.String),
    }),
  ),
});

export const CollectorSettingsFromJson = Schema.transform(
  Schema.parseJson(PlutilSettings),
  CollectorSettings,
  {
    strict: true,
    decode: ({ environment }) => environment,
    encode: (settings) => ({ environment: settings }),
  },
);

const PlutilStart = Schema.Struct({
  args: plistKey("ProgramArguments", Schema.Array(Schema.String)),
  environment: plistKey(
    "EnvironmentVariables",
    Schema.Struct({ helperPath: plistKey("CLOCKTRACE_HELPER", Schema.String) }),
  ),
});

// The files the Collector needs to start, from the same JSON: Node and the
// entry, last in ProgramArguments in every layout, then the Helper. None for
// a plist that is not ours.
export const startPaths = (json: string): ReadonlyArray<string> =>
  Option.match(
    Schema.decodeUnknownOption(Schema.parseJson(PlutilStart))(json),
    {
      onNone: () => [],
      onSome: ({ args, environment }) => [
        ...args.slice(-2),
        environment.helperPath,
      ],
    },
  );

// A plist as it sits on disk: its text, to put back as it was, and the
// settings it holds, or null when it holds none of ours.
export const InstalledPlist = Schema.Struct({
  text: Schema.String,
  settings: Schema.NullOr(CollectorSettings),
});

export type InstalledPlist = Schema.Schema.Type<typeof InstalledPlist>;

export const collectorPlist = (
  input: CollectorPlist,
): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${collectorLabel}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(input.app)}</string>
    <string>spawn</string>
    <string>${escapeXml(input.node)}</string>
    <string>${escapeXml(input.entry)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CLOCKTRACE_DB</key>
    <string>${escapeXml(input.databasePath)}</string>
    <key>CLOCKTRACE_HELPER</key>
    <string>${escapeXml(input.helperPath)}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(input.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(input.logPath)}</string>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`;

// The plist install writes for these values, as readPlist gives it back.
export const installedPlist = (plist: CollectorPlist): InstalledPlist => ({
  text: collectorPlist(plist),
  settings: { databasePath: plist.databasePath, helperPath: plist.helperPath },
});
