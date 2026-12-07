// Bundle the functions for Cloud Build. The @agent-civilizations/* workspace
// packages exist only in this monorepo — Cloud Build receives the functions/
// folder alone, so their code must be compiled into the bundle. Registry
// dependencies stay external and are installed from package.json as usual.
import { build } from "esbuild";

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: "lib/index.js",
  external: [
    "firebase-admin",
    "firebase-admin/*",
    "firebase-functions",
    "firebase-functions/*",
    "@google-cloud/firestore",
    "fast-xml-parser",
    "ulid",
    "zod",
    // OpenTimestamps pulls in web3 + XMLHttpRequest — leave to npm at
    // runtime instead of bundling. Cloud Build's npm install will
    // resolve these from functions/package.json.
    "javascript-opentimestamps",
  ],
  logLevel: "info",
});
