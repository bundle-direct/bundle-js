/** The committed spec and generated code match the API's public spec (regenerate: pnpm --filter @bundle-direct/sdk generate). */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createClient } from "@hey-api/openapi-ts";
import config from "../openapi-ts.config.ts";
import { sdkOpenApi } from "../../spec/build.ts";

const root = new URL("..", import.meta.url).pathname;
const read = (p: string) => readFileSync(join(root, p), "utf8");

describe("generated code is up to date", () => {
  it("sdks/spec/openapi.json = the public spec, reshaped", () => {
    expect(JSON.parse(read("../spec/openapi.json"))).toEqual(sdkOpenApi());
  });

  it("the Swift SDK was generated from this spec (sdks/swift/scripts/generate.sh)", async () => {
    const { createHash } = await import("node:crypto");
    expect(read("../swift/Sources/BundleSDK/Generated/spec.sha256").trim()).toBe(createHash("sha256").update(read("../spec/openapi.json")).digest("hex"));
    execFileSync(process.execPath, [join(root, "../swift/scripts/methods.ts"), "--check"], { stdio: "pipe" });
  });

  it("src/generated and src/methods.gen.ts = what the generators make from it", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "bundle-sdk-"));
    try {
      await createClient({ ...config, input: join(root, "../spec/openapi.json"), output: { ...(config.output as object), path: join(tmp, "src/generated") }, logs: { level: "silent" } });
      const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(dir.length + 1)).sort();
      const fresh = join(tmp, "src/generated");
      expect(files(fresh)).toEqual(files(join(root, "src/generated")));
      for (const f of files(fresh)) expect(readFileSync(join(fresh, f), "utf8"), f).toBe(read(`src/generated/${f}`));
      cpSync(join(root, "scripts"), join(tmp, "scripts"), { recursive: true });
      const script = read("scripts/methods.ts").replace("../../spec/openapi.json", join(root, "../spec/openapi.json"));
      writeFileSync(join(tmp, "scripts/methods.ts"), script);
      execFileSync(process.execPath, [join(tmp, "scripts/methods.ts")], { stdio: "pipe" });
      expect(readFileSync(join(tmp, "src/methods.gen.ts"), "utf8")).toBe(read("src/methods.gen.ts"));
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }, 60_000);
});
