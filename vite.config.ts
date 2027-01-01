import { defineConfig, loadEnv, type PluginOption, type UserConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";
import tsConfigPaths from "vite-tsconfig-paths";
import viteReact from "@vitejs/plugin-react";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";

// The deploy target (Liara) runs the app as a plain Node process, and its
// buildpack does not forward app environment variables into the build step
// (only into the runtime start step), so the preset cannot be chosen by an env
// var at deploy time. Default to `node-server`; pass
// NITRO_PRESET=cloudflare-module explicitly (see `build:cloudflare`) when
// deploying to Cloudflare instead.
const nitroPreset = process.env.NITRO_PRESET || "node-server";

export default defineConfig(async ({ command, mode }): Promise<UserConfig> => {
  const plugins: PluginOption[] = [
    tailwindcss(),
    tsConfigPaths({ projects: ["./tsconfig.json"] }),
    tanstackStart({
      // Server-only modules must never end up in the client bundle.
      importProtection: {
        behavior: "error",
        client: { files: ["**/server/**"], specifiers: ["server-only"] },
      },
      // src/server.ts wraps the framework's server entry (SSR error page,
      // standard headers, request limits).
      server: { entry: "server" },
    }),
  ];

  if (command === "build") {
    const { nitro } = await import("nitro/vite");
    // Nitro does not compress build output unless asked to; gzip and brotli
    // sidecars are written at build time and served automatically to
    // clients that accept them.
    plugins.push(
      nitro({ preset: nitroPreset, compressPublicAssets: { gzip: true, brotli: true } }),
    );
  }

  plugins.push(viteReact());

  // VITE_* variables are inlined into both the client and the server bundles.
  const define: Record<string, string> = {};
  for (const [key, value] of Object.entries(loadEnv(mode, process.cwd(), "VITE_"))) {
    define[`import.meta.env.${key}`] = JSON.stringify(value);
  }

  const isDevBuild = command === "build" && mode === "development";

  return {
    define,
    ...(isDevBuild
      ? {
          environments: {
            client: { define: { "process.env.NODE_ENV": JSON.stringify("development") } },
          },
          // Keep function/class names readable in development builds. Vite 8's
          // types no longer list this option; it is passed through unchanged.
          esbuild: { keepNames: true } as UserConfig["esbuild"],
        }
      : {}),
    css: { transformer: "lightningcss" },
    resolve: {
      alias: { "@": `${process.cwd()}/src` },
      dedupe: [
        "react",
        "react-dom",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "@tanstack/react-query",
        "@tanstack/query-core",
      ],
    },
    optimizeDeps: {
      include: [
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
      ],
    },
    // Dev server listens on localhost only; pass `--host` to expose it on the
    // network (it serves project files, so only on a trusted network).
    server: {
      port: 8080,
      watch: { awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 100 } },
    },
    plugins,
  };
});
