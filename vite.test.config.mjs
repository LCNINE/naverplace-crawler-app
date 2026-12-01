import { fileURLToPath } from "node:url";

export default {
  resolve: {
    alias: { electron: fileURLToPath(new URL("./test/electron-stub.mjs", import.meta.url)) },
  },
  ssr: { noExternal: ["electron"] },
  build: { ssr: "test/crawler.test.ts", outDir: "out-test" },
};
