import { Type } from "typebox";
import type { HostApi, HostTool, HostToolContext, HostToolResult } from "./host-api.js";
import { describeFailure, type HerdrRuntime } from "./runtime.js";

function text(value: string, details?: unknown): HostToolResult {
  return { content: [{ type: "text", text: value }], details };
}

function caller(ctx: HostToolContext) {
  return {
    ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
    ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
  };
}

async function guarded(runtime: HerdrRuntime, run: (runtime: HerdrRuntime) => Promise<string>): Promise<HostToolResult> {
  try {
    return text(await run(runtime));
  } catch (error) {
    return text(describeFailure(runtime.messages, error));
  }
}

const TargetParam = Type.String({
  description:
    "Herdr pane id (w6:p1), agent name, tab label (sample#reviewer), or agent kind when unique (claude, codex). Add @machine for a saved Herdr machine: w6:p1@buildbox. No suffix means this host.",
});

export function registerHerdrTools(api: HostApi, runtime: HerdrRuntime, resolveRuntime: () => HerdrRuntime = () => runtime): void {
  const tools: Array<(ctx: HostToolContext) => HostTool> = [
    () => ({
      name: "herdr_rename",
      label: "Herdr: rename agent",
      description:
        "Rename a live agent without restarting it. The name must not match another live agent's name, tab label, terminal id or kind. By default the tab header follows only on a single-pane tab whose header is not an operator label; syncTab=true requires the header to follow (refused before any change when it cannot, and replaces an operator label), syncTab=false never touches it. Reads back pane, terminal and name. If the reply says the outcome is uncertain or the header did not change, check /herdr list before retrying. Remote machines require remote.allowSend.",
      parameters: Type.Object(
        {
          target: TargetParam,
          name: Type.String({ pattern: "^[a-z][a-z0-9_-]{0,31}$", description: "New agent name: [a-z][a-z0-9_-]{0,31}." }),
          syncTab: Type.Optional(Type.Boolean({ description: "true: header must follow; false: agent name only; omit: follow when safe." })),
        },
        { additionalProperties: false },
      ),
      execute: (_id, params) => {
        const p = params as { target: string; name: string; syncTab?: boolean };
        return guarded(runtime, () => runtime.renameAgent(p.target, p.name, p.syncTab));
      },
    }),
    () => ({
      name: "herdr_list",
      label: "Herdr: list agents",
      description:
        "List the coding agents Herdr currently sees, with name (Herdr agent name or operator tab label, when set), pane id, kind, state and working directory. Local agents first, then one group per saved Herdr machine (refs like w1:p1@buildbox); a machine that cannot be reached is shown as down.",
      parameters: Type.Object({}, { additionalProperties: false }),
      execute: () => guarded(resolveRuntime(), (runtime) => runtime.list()),
    }),
    (ctx) => ({
      name: "herdr_send",
      label: "Herdr: send prompt",
      description:
        "Send a prompt to one coding agent running in Herdr and watch it. Returns immediately; a '[Herdr watch event]' arrives when the agent finishes or needs input. If the agent is blocked at an approval, trust or question prompt, prose is refused and the prompt is shown instead; answer it by sending only the keys to press (e.g. '1', 'enter', 'esc', 'y', 'down enter'), and only after showing the prompt to the user and getting their choice. Refuses if the target machine is not in the plugin's remote.allowSend list.",
      parameters: Type.Object(
        {
          target: Type.Optional(TargetParam),
          text: Type.String({
            description: "The prompt to submit, verbatim. For a blocked agent: the keys to press, space-separated.",
          }),
          watch: Type.Optional(Type.Boolean({ description: "Notify when done. Default true." })),
        },
        { additionalProperties: false },
      ),
      execute: (_id, params) => {
        const p = params as { target?: string; text: string; watch?: boolean };
        return guarded(resolveRuntime(), (runtime) => runtime.send(p.target, p.text, caller(ctx), p.watch ?? true));
      },
    }),
    () => ({
      name: "herdr_read",
      label: "Herdr: read pane",
      description: "Read the last lines of one agent's terminal output.",
      parameters: Type.Object(
        { target: TargetParam, lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 400 })) },
        { additionalProperties: false },
      ),
      execute: (_id, params) => {
        const p = params as { target: string; lines?: number };
        return guarded(resolveRuntime(), (runtime) => runtime.read(p.target, p.lines));
      },
    }),
    (ctx) => ({
      name: "herdr_watch",
      label: "Herdr: watch agent",
      description: "Watch an agent that is already working and get a '[Herdr watch event]' when it finishes or blocks.",
      parameters: Type.Object({ target: TargetParam }, { additionalProperties: false }),
      execute: (_id, params) => guarded(resolveRuntime(), (runtime) => runtime.watch((params as { target: string }).target, caller(ctx))),
    }),
    () => ({
      name: "herdr_start",
      label: "Herdr: start agent",
      description:
        "Open a new Herdr pane (or reuse an empty pane labelled with the name) and start a coding agent in it. The name becomes the target for herdr_send. Remote machines need remote.allowSend.",
      parameters: Type.Object(
        {
          name: Type.String({ description: "Agent name, lowercase [a-z0-9_-], optionally @machine (as in `herdr agent start <name>`)." }),
          kind: Type.Optional(Type.String({ description: "Agent kind (`--kind`): claude (default), codex, gemini, …" })),
          pane: Type.Optional(Type.String({ description: "Existing idle shell pane to use (`--pane w1:p2`). Omit to open a new pane." })),
          cwd: Type.Optional(Type.String({ description: "Working directory when a new pane is opened." })),
          timeoutMs: Type.Optional(Type.Integer({ minimum: 3001, maximum: 300000, description: "Startup wait (`--timeout`)." })),
          args: Type.Optional(Type.Array(Type.String(), { description: "Native agent arguments passed after `--`." })),
        },
        { additionalProperties: false },
      ),
      execute: (_id, params) => {
        const p = params as { name: string; kind?: string; pane?: string; cwd?: string; timeoutMs?: number; args?: string[] };
        return guarded(resolveRuntime(), (runtime) =>
          runtime.startAgent({
            name: p.name,
            agentKind: p.kind ?? "claude",
            ...(p.pane ? { paneId: p.pane } : {}),
            ...(p.cwd ? { cwd: p.cwd } : {}),
            ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
            ...(p.args ? { agentArgs: p.args } : {}),
          }),
        );
      },
    }),
    () => ({
      name: "herdr_status",
      label: "Herdr: status",
      description: "Current state of one agent (or all when target is omitted) plus the tail of its output.",
      parameters: Type.Object({ target: Type.Optional(TargetParam) }, { additionalProperties: false }),
      execute: (_id, params) => guarded(resolveRuntime(), (runtime) => runtime.status((params as { target?: string }).target)),
    }),
  ];
  for (const factory of tools) {
    api.registerTool(factory, { optional: true });
  }
}
