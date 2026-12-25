import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(process.argv[2] ?? "references/minimax-code");
const { build } = await import(pathToFileURL(join(root, "node_modules", "esbuild", "lib", "main.js")).href);
const { createTuiBundleModuleLocationConfig } = await import(
  pathToFileURL(join(root, "scripts", "lib", "tui-npm-bundle-profile.mjs")).href
);
const metadata = JSON.parse(readFileSync(join(root, "release", "extraction.json"), "utf8"));
const packages = new Map(metadata.packageRoots.map((directory) => {
  const manifest = JSON.parse(readFileSync(join(root, directory, "package.json"), "utf8"));
  return [manifest.name, { directory, manifest }];
}));
const location = createTuiBundleModuleLocationConfig();

await build({
  absWorkingDir: root,
  stdin: {
    contents: [
      "export { configureLocalRuntimeLogging } from '@mavis/shared/local-runtime-logging/logger';",
      "export { canonicalRecord } from '@mavis/harness';",
      "export { createCanonicalHistoryFileAdapter } from './packages/local-runtime-v2/src/service/session-system/sessions/representation/canonical-history.ts';",
      "export { createSessionHistoryLocationResolver } from './packages/local-runtime-v2/src/service/session-system/messages/history/session-history-location.ts';",
      "export { createEmbeddedRuntimeHost } from './packages/tui/src/runtime/embedded-host.ts';",
      "export { getDefaultLocalRuntimeConfig } from './packages/local-runtime/src/index.ts';",
      "export { DatabaseClient } from './packages/local-runtime-v2/src/infra/db/client.ts';",
      "export { createSessionSystemCanonicalHistoryProvider } from './packages/local-runtime-v2/src/service/session-system/messages/history/canonical-history-provider.ts';",
      "export { createSessionRepository } from './packages/local-runtime-v2/src/service/session-system/sessions/repo/drizzle.ts';",
      "export { createMessageRepository } from './packages/local-runtime-v2/src/service/session-system/messages/repo/drizzle.ts';",
    ].join("\n"),
    resolveDir: root,
    sourcefile: "benchmark-entry.ts",
    loader: "ts",
  },
  outfile: join(root, "dist", "benchmark-native.mjs"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  external: ["better-sqlite3", "@mariozechner/clipboard", "@vscode/ripgrep", "@larksuiteoapi/node-sdk"],
  banner: { js: location.banner },
  define: {
    ...location.define,
    __CLI_VERSION__: JSON.stringify(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version),
    __CLI_CHANNEL__: '"source"',
    __IS_NPM_BUILD__: "true",
    __BUILD_PROFILE__: '"tui"',
    __TUI_BUILD_ENV__: '"prod"',
    __TUI_BUILD_VARIANT__: '"standard"',
    __TUI_NPM_DIST_TAG__: '"latest"',
  },
  plugins: [{
    name: "upstream-workspace-sources",
    setup(bundler) {
      bundler.onResolve({ filter: /^[^./]/ }, ({ path: specifier }) => {
        const parts = specifier.split("/");
        const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
        const pkg = packages.get(name);
        if (!pkg) return;
        const subpath = specifier === name ? "." : `.${specifier.slice(name.length)}`;
        const exports = pkg.manifest.exports;
        const exported = exports?.[subpath] ?? (subpath === "." ? exports : undefined);
        const target = (typeof exported === "string"
          ? exported
          : (exported?.types ?? exported?.import ?? exported?.default))
          ?? (subpath === "." ? pkg.manifest.types : undefined);
        if (typeof target !== "string" || !target.startsWith("./")) {
          throw new Error(`Unmapped workspace export: ${specifier}`);
        }
        const path = resolve(root, pkg.directory, target
          .replace(/^\.\/dist\//, "./src/")
          .replace(/\.d\.ts$/, ".ts")
          .replace(/\.js$/, ".ts"));
        if (!existsSync(path)) throw new Error(`Missing workspace source: ${specifier}`);
        return { path };
      });
    },
  }],
  logLevel: "warning",
});
