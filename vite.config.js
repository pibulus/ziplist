import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

// Keep DiceBear's ~400KB avatar collections in a named client-only chunk so the
// service worker can runtime-cache it on demand instead of precaching it on
// every visitor's initial install.
function dicebearChunkPlugin() {
  return {
    name: "zl-dicebear-chunk",
    apply: "build",
    configResolved(config) {
      if (config.build?.ssr) return;
      const patchOutput = (out) => {
        const prevManualChunks = out.manualChunks;
        out.manualChunks = (id, meta) => {
          if (id.includes("/node_modules/@dicebear/")) {
            return "dicebear-avatars";
          }
          return typeof prevManualChunks === "function"
            ? prevManualChunks(id, meta)
            : undefined;
        };
        const prevChunkFileNames = out.chunkFileNames;
        out.chunkFileNames = (chunkInfo) => {
          if (chunkInfo.name === "dicebear-avatars") {
            return "_app/immutable/chunks/dicebear-avatars-[hash].js";
          }
          if (typeof prevChunkFileNames === "function") {
            return prevChunkFileNames(chunkInfo);
          }
          return prevChunkFileNames || "_app/immutable/chunks/[hash].js";
        };
      };
      const output = config.build.rollupOptions.output;
      if (Array.isArray(output)) {
        output.forEach(patchOutput);
      } else if (output) {
        patchOutput(output);
      } else {
        const nextOutput = {};
        patchOutput(nextOutput);
        config.build.rollupOptions.output = nextOutput;
      }
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [dicebearChunkPlugin(), sveltekit()],
  server: {
    port: 3001, // Default ZipList dev port
    host: true, // allows access from other devices on the network
    strictPort: true, // exits if port is already taken (no fallback)
  },
  esbuild: {
    // In production strip debugger + chatty console.log/.debug, but KEEP
    // console.warn/.error so prod still surfaces real failures.
    pure: mode === "production" ? ["console.log", "console.debug"] : [],
    drop: mode === "production" ? ["debugger"] : [],
  },
}));
