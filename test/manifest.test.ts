import fs from "node:fs";
import { describe, expect, it } from "vitest";
import type { HostApi, HostTool, HostToolContext } from "../src/openclaw/host-api.js";
import type { HerdrRuntime } from "../src/openclaw/runtime.js";
import { registerHerdrTools } from "../src/openclaw/tools.js";

describe("openclaw.plugin.json", () => {
  // OpenClaw 2026.12 refuses a registered tool missing from contracts.tools ("plugin tool is undeclared").
  it("declares exactly the tools the plugin registers", () => {
    const manifest = JSON.parse(fs.readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8")) as {
      contracts: { tools: string[] };
      toolMetadata: Record<string, unknown>;
    };
    const names: string[] = [];
    const api = {
      registerTool: (factory: (ctx: HostToolContext) => HostTool) => names.push(factory({} as HostToolContext).name),
    } as unknown as HostApi;
    registerHerdrTools(api, {} as HerdrRuntime);
    expect([...manifest.contracts.tools].sort()).toEqual([...names].sort());
    expect(Object.keys(manifest.toolMetadata).sort()).toEqual([...names].sort());
  });
});
