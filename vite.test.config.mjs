import { fileURLToPath } from "node:url";

export default {
  resolve: {
    alias: { electron: fileURLToPath(new URL("./test/electron-stub.mjs", import.meta.url)) },
  },
  ssr: { noExternal: ["electron"] },
  build: {
    ssr: true,
    outDir: "out-test",
    rollupOptions: { input: ["test/crawler.test.ts", "test/rotation.test.ts"] },
  },
};
