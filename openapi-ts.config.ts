/** Hey API: sdks/spec/openapi.json → src/generated (types, one function per operation, the fetch client). */
import type { UserConfig } from "@hey-api/openapi-ts";

export default {
  input: "../spec/openapi.json",
  output: { path: "src/generated", importFileExtension: ".ts", postProcess: [] },
  plugins: ["@hey-api/client-fetch", "@hey-api/typescript", { name: "@hey-api/sdk", operations: { strategy: "flat" } }],
} satisfies UserConfig;
