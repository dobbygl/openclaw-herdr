import { HerdrClient, HerdrRequestError, HerdrTransportError, isUnknownMethodError } from "../herdr/client.js";
import type { AgentInfo, TabInfo } from "../herdr/types.js";
import { compactPaneText } from "../core/compact.js";
import {
  formatAgentList,
  formatSendAccepted,
  formatServerList,
  formatStatus,
  preview,
  type ServerGroup,
} from "../core/format.js";
import {
  formatTargetRef,
  helpText,
  parseHerdrCommand,
  parseTargetRef,
  TargetSyntaxError,
  type HerdrCommand,
} from "../core/parse.js";
import { LOCAL_SERVER_ID, ServerRegistry, shortReason, type ServerDescription } from "../core/servers.js";
import { listLabelledAgents, operatorTabLabel } from "../core/labels.js";
import { parseAnswerKeys } from "../core/keys.js";
import { describeCandidates, resolveTarget } from "../core/targets.js";
import { messages, type Messages } from "../core/i18n.js";
import { WatchStore, type WatchRecord } from "../core/watch-store.js";
import { HerdrWatcher, type Notifier } from "../core/watcher.js";
import type { HerdrPluginConfig } from "./config.js";
import type { HostLogger } from "./host-api.js";

export interface StartAgentOptions {
  name: string;
  agentKind: string;
  paneId?: string;
  cwd?: string;
  timeoutMs?: number;
  agentArgs?: string[];
}

export interface Caller {
  sessionKey?: string;
  agentId?: string;
}

/** A target that was resolved down to one live agent on one server. */
interface LocatedTarget {
  server: ServerDescription;
  client: HerdrClient;
  agent: AgentInfo;
  /** What the operator can copy back: `w1:p1`, or `w1:p1@buildbox`. */
  ref: string;
}

type LocateOutcome = { ok: true; target: LocatedTarget } | { ok: false; message: string };

/**
 * One object that both the slash command and the agent tools call into.
 * It owns the server registry (local plus every Herdr machine), the durable
 * watch list and the event watcher.
 *
 * Every command takes a `selector[@server]` target: the selector is resolved
 * against *that server's* agent list, so `w1:p1` and `w1:p1@buildbox` are two
 * different panes and neither can be confused for the other.
 */
export class HerdrRuntime {
  readonly client: HerdrClient;
  /** The plugin's own chat text, in `config.language`. */
  readonly messages: Messages;
  #registry: ServerRegistry | undefined;
  #store: WatchStore | undefined;
  #watcher: HerdrWatcher | undefined;
  #logger: HostLogger;

  constructor(
    readonly config: HerdrPluginConfig,
    private readonly notifier: Notifier,
    logger: HostLogger,
    client?: HerdrClient,
    /** Pre-built registry; the service builds one at `start()` when omitted. */
    registry?: ServerRegistry,
  ) {
    this.#logger = logger;
    this.messages = messages(config.language);
    if (config.invalidLanguage !== undefined) {
      logger.warn?.(`herdr: language ${config.invalidLanguage} is not supported (en, es); replying in English`);
    }
    this.client =
      client ??
      new HerdrClient({
        ...(config.socketPath ? { socketPath: config.socketPath } : {}),
        requestTimeoutMs: config.requestTimeoutMs,
      });
    this.#registry = registry;
  }

  /**
   * The registry is built here, not in the constructor: it needs `stateDir`
   * for the ssh ControlMaster sockets, which only the service knows.
   */
  async start(stateDir: string, logger?: HostLogger): Promise<void> {
    if (logger) this.#logger = logger;
    const registry =
      this.#registry ??
      new ServerRegistry({
        ...(this.config.socketPath ? { socketPath: this.config.socketPath } : {}),
        requestTimeoutMs: this.config.requestTimeoutMs,
        remoteEnabled: this.config.remote.enabled,
        allowSend: this.config.remote.allowSend,
        ...(this.config.herdrBin ? { herdrBin: this.config.herdrBin } : {}),
        ...(this.config.sshBin ? { sshBin: this.config.sshBin } : {}),
        stateDir,
        localClient: this.client,
        logger: this.#logger,
      });
    this.#registry = registry;
    await registry.prepare();

    const store = new WatchStore(stateDir, this.#logger);
    await store.load();
    this.#store = store;
    this.#watcher = new HerdrWatcher(
      (serverId) => registry.clientFor(serverId),
      store,
      this.notifier,
      this.#logger,
      {
        readLines: this.config.readLines,
        serverLabel: (serverId) => registry.describe(serverId).label,
        onServerError: (serverId, reason) => registry.reportFailure(serverId, reason),
      },
    );
    await this.#watcher.start();
    this.#logger.info?.(
      `herdr: watching ${store.list().length} pane(s); socket ${this.client.socketPath}; remote machines ${registry.remoteEnabled ? "enabled" : "disabled"}`,
    );
  }

  async stop(): Promise<void> {
    await this.#watcher?.stop();
  }

  /** Entry point for `/herdr ...`. Always returns chat-ready text. */
  async handleCommand(rawArgs: string | undefined, caller: Caller): Promise<string> {
    const command = parseHerdrCommand(this.messages, rawArgs);
    try {
      return await this.#run(command, caller);
    } catch (error) {
      return describeFailure(this.messages, error);
    }
  }

  /**
   * `/herdr list`: this host first, then one group per machine. Each machine is
   * pinged first (issue 5), so a sleeping box costs one short probe and shows
   * up as `down` with its reason instead of stalling the whole list.
   */
  async list(): Promise<string> {
    const registry = this.#registry;
    const watches = this.#store?.list() ?? [];
    const m = this.messages;
    if (!registry) return formatAgentList(m, await listLabelledAgents(this.client), watches);
    const servers = await registry.servers();
    const groups = await Promise.all(servers.map((server) => this.#groupFor(registry, server)));
    const catalogError = registry.catalogError();
    return formatServerList(m, groups, watches, catalogError ? m.machineListUnavailable(catalogError) : undefined);
  }

  async status(target: string | undefined): Promise<string> {
    const located = await this.#locate(target);
    if (!located.ok) return located.message;
    const { agent, client, server, ref } = located.target;
    const tail = await this.#safeRead(client, agent.pane_id, 12);
    return formatStatus(
      this.messages,
      agent,
      tail,
      this.#store?.byPane({ serverId: server.id, paneId: agent.pane_id }),
      ref,
      server.isLocal ? undefined : server.label,
    );
  }

  /**
   * Renames a live agent in place, and its tab header when that is safe.
   *
   * `syncTab`: `true` requires the header to follow (refused before any write
   * when it cannot), `false` never touches it, and undefined (the default)
   * updates it only on a single-pane tab whose header is not a label the
   * operator chose. Nothing is written until the name is known not to shadow
   * another agent's selector. Every write is read back; a lost connection is
   * reported as uncertain rather than as a failure.
   */
  async renameAgent(target: string, name: string, syncTab?: boolean): Promise<string> {
    const m = this.messages;
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) return m.renameInvalidName;
    const located = await this.#locate(target);
    if (!located.ok) return located.message;
    const { agent, client, server, ref } = located.target;
    const refusal = this.#refuseSend(server, ref);
    if (refusal) return refusal;

    try {
      const header = syncTab === false ? { sync: false as const } : await this.#headerPlan(client, agent, name, syncTab === true);
      if (!header.sync && syncTab === true) return m.renameHeaderRefused(header.why ?? "");
      const owner = await this.#nameOwner(client, agent, name, header.sync ? header.tabs : undefined);
      if (owner) return m.renameNameInUse(name, owner);

      // Recheck the occupant right before changing a name on a long-lived pane.
      const before = await client.getAgent(agent.pane_id);
      if (before.terminal_id !== agent.terminal_id || before.agent !== agent.agent) return m.renameOccupantChanged(ref);
      if (before.name !== name) {
        try {
          await client.renameAgent(agent.pane_id, name);
        } catch (error) {
          if (!(error instanceof HerdrTransportError)) return m.renameNotApplied(ref, describeFailure(m, error));
          this.#reportTransport(server, error);
          const applied = await this.#nameApplied(client, agent, name);
          if (applied === undefined) return m.renameUncertain(ref, name, error.message);
          if (!applied) return m.renameNotApplied(ref, m.cannotReachHerdr(error.message));
        }
      }
      if (!(await this.#nameApplied(client, agent, name))) return m.renameUnverified(ref, name);
      await this.#relabelWatches(server.id, agent, name);

      const done = m.renameDone(ref, name);
      if (!header.sync) return header.why ? `${done}\n${m.renameHeaderKept(header.why)}` : done;
      const headerOutcome = await this.#syncHeader(client, server, agent, name, syncTab === true);
      return headerOutcome ? `${done}\n${m.renameHeaderFailed(name, headerOutcome)}` : `${done} ${m.renameHeaderSynced}`;
    } catch (error) {
      if (error instanceof HerdrTransportError) this.#reportTransport(server, error);
      throw error;
    }
  }

  /**
   * Whether the tab header can follow the new name, decided before any write.
   * A missing `tab.list`, a missing pane count or a shared tab mean "no";
   * in the default mode an operator label is kept as well.
   */
  async #headerPlan(
    client: HerdrClient,
    agent: AgentInfo,
    name: string,
    force: boolean,
  ): Promise<{ sync: true; tabs: TabInfo[] } | { sync: false; why?: string }> {
    const m = this.messages;
    const tabs = await this.#tabsOrUndefined(client);
    if (!tabs) return { sync: false, why: m.headerNoTabList };
    const tab = tabs.find((t) => t.tab_id === agent.tab_id);
    if (!tab) return { sync: false, why: m.headerTabMissing };
    const panes = await this.#paneCount(client, tab);
    if (panes === undefined) return { sync: false, why: m.headerPaneCountUnknown };
    if (panes !== 1) return { sync: false, why: m.headerTabShared(panes) };
    const label = operatorTabLabel(tab);
    if (!force && label !== undefined && label !== name && label.toLowerCase() !== agent.name?.toLowerCase()) {
      return { sync: false, why: m.headerOperatorLabel(label) };
    }
    return { sync: true, tabs };
  }

  async #tabsOrUndefined(client: HerdrClient): Promise<TabInfo[] | undefined> {
    try {
      return await client.listTabs();
    } catch (error) {
      if (isUnknownMethodError(error, "tab.list")) return undefined;
      throw error;
    }
  }

  /** `pane_count` is optional in `tab.list`; fall back to counting `pane.list` rows. */
  async #paneCount(client: HerdrClient, tab: TabInfo): Promise<number | undefined> {
    if (typeof tab.pane_count === "number") return tab.pane_count;
    try {
      const panes = await client.listPanes(tab.workspace_id);
      return panes.filter((pane) => pane.tab_id === tab.tab_id).length || undefined;
    } catch (error) {
      if (isUnknownMethodError(error, "pane.list")) return undefined;
      throw error;
    }
  }

  /**
   * Who `name` would collide with, as `w1:p2 (name)`, or undefined when it is
   * free. Every selector level `resolveTarget` matches on is checked against
   * the other live agents, so the new name can neither shadow nor be shadowed;
   * dead rows are ignored. When the header will follow, other tabs' labels
   * count too, even tabs without a live agent.
   */
  async #nameOwner(client: HerdrClient, agent: AgentInfo, name: string, tabs: TabInfo[] | undefined): Promise<string | undefined> {
    const wanted = name.toLowerCase();
    const others = (await listLabelledAgents(client)).filter((a) => a.agent !== null && a.pane_id !== agent.pane_id);
    for (const other of others) {
      const values = [other.pane_id, other.terminal_id, other.name, other.tab_label, other.agent];
      if (values.some((value) => value?.toLowerCase() === wanted)) return describeCandidates([other]);
    }
    const labelled = tabs?.find((t) => t.tab_id !== agent.tab_id && operatorTabLabel(t)?.toLowerCase() === wanted);
    return labelled ? labelled.tab_id : undefined;
  }

  /** True when the same occupant now carries `name`, false when not, undefined when Herdr cannot say. */
  async #nameApplied(client: HerdrClient, agent: AgentInfo, name: string): Promise<boolean | undefined> {
    let after: AgentInfo;
    try {
      after = await client.getAgent(agent.pane_id);
    } catch {
      return undefined;
    }
    return after.pane_id === agent.pane_id && after.terminal_id === agent.terminal_id && after.agent === agent.agent && after.name === name;
  }

  /** Watches print the label they were created with; keep them in step with the verified name. */
  async #relabelWatches(serverId: string, agent: AgentInfo, name: string): Promise<void> {
    const store = this.#store;
    if (!store) return;
    try {
      for (const watch of store.listByPane({ serverId, paneId: agent.pane_id })) {
        if (watch.terminalId === agent.terminal_id && watch.agentLabel !== name) {
          await store.update(watch.id, { agentLabel: name });
        }
      }
    } catch (error) {
      // The rename itself is done; a stale label in a notification is not worth failing it.
      this.#logger.warn?.(`herdr: could not relabel watches for ${agent.pane_id}: ${describeError(error)}`);
    }
  }

  /** Writes the header after the agent rename. Returns why it did not change, or undefined on success. */
  async #syncHeader(client: HerdrClient, server: ServerDescription, agent: AgentInfo, name: string, force: boolean): Promise<string | undefined> {
    const m = this.messages;
    try {
      const current = await client.getAgent(agent.pane_id);
      // Planned against the pre-rename agent: its old name is still what a
      // header that merely mirrored it would show.
      const plan = await this.#headerPlan(client, agent, name, force);
      if (current.tab_id !== agent.tab_id || current.terminal_id !== agent.terminal_id) return m.headerTabChanged;
      if (!plan.sync) return plan.why ?? m.headerTabChanged;
      const tab = plan.tabs.find((t) => t.tab_id === agent.tab_id);
      if (tab && tab.label !== name) {
        try {
          await client.renameTab(agent.tab_id, name);
        } catch (error) {
          if (!(error instanceof HerdrTransportError)) throw error;
          this.#reportTransport(server, error);
        }
      }
      const verified = (await client.listTabs()).find((t) => t.tab_id === agent.tab_id);
      if (!verified) return m.headerTabMissing;
      return verified.label === name ? undefined : m.headerStillShows(verified.label);
    } catch (error) {
      if (error instanceof HerdrTransportError) this.#reportTransport(server, error);
      return describeFailure(m, error);
    }
  }

  #reportTransport(server: ServerDescription, error: HerdrTransportError): void {
    if (!server.isLocal) this.#registry?.reportFailure(server.id, error.message);
  }

  async read(target: string, lines: number | undefined): Promise<string> {
    const located = await this.#locate(target);
    if (!located.ok) return located.message;
    const { agent, client, ref } = located.target;
    const read = await client.readAgent(agent.pane_id, {
      source: "recent",
      lines: lines ?? this.config.readLines,
    });
    const compact = compactPaneText(this.messages, read.text, { maxLines: lines ?? this.config.readLines });
    return compact ? "```\n" + compact + "\n```" : this.messages.readEmpty(ref);
  }

  /**
   * Sends one prompt. The order is deliberate (finding 1): the watch and its
   * confirmed subscription exist *before* `agent.prompt`, so an agent that
   * answers in a second cannot finish inside a window where nobody listens.
   *
   * The reply distinguishes three outcomes, because telling the operator
   * "nothing was sent" about a prompt that did land is the worst failure here:
   *  - not sent      — target refused, agent blocked, or Herdr refused the call.
   *  - sent          — with or without a working watch.
   *  - uncertain     — the transport died mid-prompt; it may have been delivered.
   *
   * A remote pane is read-only unless its machine is listed in
   * `remote.allowSend`: reading someone else's box is cheap, typing into an
   * agent there is not.
   */
  async send(target: string | undefined, text: string, caller: Caller, watch = true): Promise<string> {
    const located = await this.#locate(target, { onAmbiguous: "line" });
    if (!located.ok) return located.message;
    const { agent, client, server, ref } = located.target;
    const m = this.messages;
    const refusal = this.#refuseSend(server, ref);
    if (refusal) return refusal;
    if (agent.agent_status === "blocked") {
      const keys = parseAnswerKeys(text);
      if (keys) return this.#answerBlocked(located.target, keys, caller, watch);
      const tail = await this.#safeRead(client, agent.pane_id, 20);
      return [
        m.blockedNotSent(ref),
        m.blockedAnswerWithKeys(ref),
        tail ? "```\n" + compactPaneText(m, tail, { maxLines: 20 }) + "\n```" : "",
      ].join("\n");
    }

    const watcher = this.#watcher;
    const sessionKey = caller.sessionKey;
    let record: WatchRecord | undefined;
    let trackingFailed = false;
    if (watch && sessionKey && watcher) {
      try {
        record = await watcher.watch({
          // The observed state, never an invented "working": what the agent is
          // doing is Herdr's to say, and `seqAtStart` is captured from it.
          agent,
          serverId: server.id,
          sessionKey,
          ...(caller.agentId ? { agentId: caller.agentId } : {}),
          promptPreview: preview(text),
          timeoutMinutes: this.config.watchTimeoutMinutes,
          language: this.config.language,
        });
      } catch (error) {
        trackingFailed = true;
        this.#logger.error?.(`herdr: could not start the watch for ${ref}: ${describeError(error)}`);
      }
    }

    try {
      await client.prompt(agent.pane_id, text);
    } catch (error) {
      if (error instanceof HerdrTransportError) {
        // We do not know whether Herdr got it. Keep the watch: if the prompt
        // did land, the subscription still reports the completion.
        return [
          m.sendUnconfirmed(ref, error.message),
          record ? m.sendMaybeDeliveredWatching : m.sendMaybeDelivered,
          `> ${preview(text)}`,
        ].join("\n");
      }
      if (record) await watcher?.cancel(record.id);
      return m.nothingSent(ref, describeFailure(m, error));
    }

    if (record && watcher) {
      // The prompt is in. Ask Herdr once: a fast agent may already be finished
      // and the pane may even have changed hands. `reconcile` never throws.
      await watcher.reconcile(record.id, "post-prompt");
    }
    return formatSendAccepted(m, agent, text, record ? "watching" : trackingFailed ? "tracking_failed" : "off", ref);
  }

  async watch(target: string, caller: Caller): Promise<string> {
    const m = this.messages;
    if (!caller.sessionKey) return m.watchNeedsSession;
    if (!this.#watcher) return m.watcherNotRunning;
    const located = await this.#locate(target);
    if (!located.ok) return located.message;
    const { agent, server, ref } = located.target;
    try {
      await this.#watcher.watch({
        agent,
        serverId: server.id,
        sessionKey: caller.sessionKey,
        ...(caller.agentId ? { agentId: caller.agentId } : {}),
        promptPreview: agent.terminal_title_stripped ?? m.currentTask,
        timeoutMinutes: this.config.watchTimeoutMinutes,
        language: this.config.language,
      });
    } catch (error) {
      return m.watchFailed(ref, shortMessage(error));
    }
    return m.watchStarted(ref, agent.agent_status);
  }

  /**
   * Opens a pane and starts an agent in it. Reuses an existing shell pane whose
   * label equals the name (so a pane the operator prepared by hand is used),
   * otherwise creates a new tab labelled with the name in the focused
   * workspace. Starting an agent is input, so a remote machine needs
   * `remote.allowSend`. The agent's Herdr name is the target from then on.
   */
  async startAgent(options: StartAgentOptions): Promise<string> {
    const { name: rawName, agentKind, cwd } = options;
    const m = this.messages;
    let parsed: { selector: string; server?: string };
    try {
      parsed = parseTargetRef(rawName);
    } catch (error) {
      if (error instanceof TargetSyntaxError) return m.targetSyntax(error.problem);
      throw error;
    }
    const name = parsed.selector;
    const server = await this.#resolveServer(parsed.server);
    if (!server.ok) return server.message;
    const suffix = server.server.isLocal ? undefined : server.server.label;
    const refusal = this.#refuseSend(server.server, formatTargetRef(name, suffix));
    if (refusal) return refusal;
    let client: HerdrClient;
    try {
      client = await this.#clientFor(server.server.id);
    } catch (error) {
      return this.#unreachable(server.server, error);
    }
    try {
      const agents = await client.listAgents();
      const taken = agents.find((agent) => agent.agent !== null && agent.name === name);
      if (taken) return m.startNameTaken(formatTargetRef(name, suffix), taken.agent ?? "", taken.pane_id);
      const panes = await client.listPanes();
      let pane = options.paneId
        ? panes.find((candidate) => candidate.pane_id === options.paneId)
        : panes.find((candidate) => (candidate.label ?? "") === name && !candidate.agent);
      if (options.paneId && !pane) return m.startNoPane(formatTargetRef(options.paneId, suffix));
      if (options.paneId && pane?.agent) return m.startPaneBusy(formatTargetRef(options.paneId, suffix), pane.agent);
      let created = false;
      if (!pane) {
        pane = await client.createTab({ label: name, ...(cwd ? { cwd } : {}), focus: false });
        created = true;
        // The shell in a brand-new pane needs a moment to reach its prompt;
        // Herdr refuses `agent.start` until then (`agent_pane_busy`).
        await client.waitForIdleShell(pane.pane_id);
      }
      const agent = await client.startAgent({
        name,
        kind: agentKind,
        paneId: pane.pane_id,
        ...(options.agentArgs ? { args: options.agentArgs } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      const ref = formatTargetRef(agent.pane_id, suffix);
      return [
        m.started(name, agentKind, ref, created),
        m.startSendHint(formatTargetRef(name, suffix)),
      ].join("\n");
    } catch (error) {
      if (error instanceof HerdrRequestError) {
        return m.startRefused(agentKind, name, error.message, error.code);
      }
      return this.#unreachable(server.server, error);
    }
  }

  /**
   * Stops watching. Policy (finding 10): watches are keyed by (server, pane,
   * session), so several chats may watch the same pane and `unwatch` only
   * removes the caller's own watch — one chat can never silence another.
   * Without a session (a surface that cannot be notified anyway) it clears the
   * pane entirely. A `@server` suffix scopes it to that machine.
   */
  async unwatch(target: string, caller: Caller): Promise<string> {
    const watcher = this.#watcher;
    const m = this.messages;
    if (!watcher) return m.watcherNotRunning;
    let parsed: { selector: string; server?: string };
    try {
      parsed = parseTargetRef(target);
    } catch (error) {
      if (error instanceof TargetSyntaxError) return m.targetSyntax(error.problem);
      throw error;
    }
    const server = await this.#resolveServer(parsed.server);
    if (!server.ok) return server.message;
    // The pane may be gone (that is often why the operator unwatches), so an
    // explicit pane id that no longer resolves is still taken literally. Any
    // other selector must resolve to exactly one agent: an ambiguous label is
    // refused with its candidates, never guessed at or reported as unwatched.
    const suffix = server.server.isLocal ? undefined : server.server.label;
    const literalPane = PANE_ID.test(parsed.selector);
    let agents: AgentInfo[];
    try {
      agents = await listLabelledAgents(await this.#clientFor(server.server.id));
    } catch (error) {
      if (!literalPane) return this.#unreachable(server.server, error);
      agents = [];
    }
    const resolved = resolveTarget(m, agents, parsed.selector);
    if (!resolved.ok && (resolved.reason === "ambiguous" || !literalPane)) {
      return server.server.isLocal ? resolved.message : m.onMachine(server.server.label, resolved.message);
    }
    const paneId = resolved.ok ? resolved.agent.pane_id : parsed.selector;
    const ref = formatTargetRef(paneId, suffix);
    const paneRef = { serverId: server.server.id, paneId };
    if (!caller.sessionKey) {
      const removed = await watcher.unwatch(paneRef);
      return removed > 0 ? m.unwatchedCount(ref, removed) : m.notWatched(ref);
    }
    if ((await watcher.unwatch(paneRef, caller.sessionKey)) > 0) return m.unwatched(ref);
    const others = this.#store?.listByPane(paneRef).length ?? 0;
    return others > 0 ? m.watchedElsewhere(ref) : m.notWatched(ref);
  }

  async #run(command: HerdrCommand, caller: Caller): Promise<string> {
    switch (command.kind) {
      case "help":
        return helpText(this.messages);
      case "list":
        return this.list();
      case "status":
        return this.status(command.target);
      case "read":
        return this.read(command.target, command.lines);
      case "watch":
        return this.watch(command.target, caller);
      case "unwatch":
        return this.unwatch(command.target, caller);
      case "send":
        return this.send(command.target, command.text, caller);
      case "start":
        return this.startAgent(command);
      case "error":
        return command.message;
    }
  }

  // ---- internals ----

  /**
   * `selector[@server]` → one live agent on one server.
   *
   * Without a target it means "the only agent on this host"; when this host
   * runs several (or none) the answer is the full grouped list, which is what
   * the operator needs in order to name one.
   */
  async #locate(
    target: string | undefined,
    options: { onAmbiguous?: "list" | "line" } = {},
  ): Promise<LocateOutcome> {
    let selector: string | undefined;
    let serverName: string | undefined;
    if (target !== undefined) {
      try {
        const parsed = parseTargetRef(target);
        selector = parsed.selector;
        serverName = parsed.server;
      } catch (error) {
        if (error instanceof TargetSyntaxError) return { ok: false, message: this.messages.targetSyntax(error.problem) };
        throw error;
      }
    }
    const server = await this.#resolveServer(serverName);
    if (!server.ok) return { ok: false, message: server.message };
    let client: HerdrClient;
    try {
      client = await this.#clientFor(server.server.id);
    } catch (error) {
      return { ok: false, message: this.#unreachable(server.server, error) };
    }
    let agents: AgentInfo[];
    try {
      agents = await listLabelledAgents(client);
    } catch (error) {
      // Name the server that failed: "cannot reach Herdr" is wrong when the
      // Herdr that went quiet is on another machine.
      return { ok: false, message: this.#unreachable(server.server, error) };
    }
    if (selector === undefined) {
      const live = agents.filter((agent) => agent.agent !== null);
      if (live.length !== 1) {
        // `status` shows the whole herd (that is the question it answers); a
        // prompt gets one short line naming the candidates, not a wall of text.
        const ambiguity = resolveTarget(this.messages, agents, undefined);
        if (options.onAmbiguous === "line" && !ambiguity.ok) return { ok: false, message: ambiguity.message };
        return { ok: false, message: await this.list() };
      }
      selector = (live[0] as AgentInfo).pane_id;
    }
    const resolved = resolveTarget(this.messages, agents, selector);
    if (!resolved.ok) {
      // Which herd was searched matters: `w1:p1` exists on several machines.
      return {
        ok: false,
        message: server.server.isLocal ? resolved.message : this.messages.onMachine(server.server.label, resolved.message),
      };
    }
    const suffix = server.server.isLocal ? undefined : server.server.label;
    return {
      ok: true,
      target: {
        server: server.server,
        client,
        agent: resolved.agent,
        ref: formatTargetRef(resolved.agent.pane_id, suffix),
      },
    };
  }

  async #resolveServer(
    name: string | undefined,
  ): Promise<{ ok: true; server: ServerDescription } | { ok: false; message: string }> {
    const registry = this.#registry;
    if (!registry) {
      if (name === undefined || name === LOCAL_SERVER_ID) {
        return { ok: true, server: { id: LOCAL_SERVER_ID, label: LOCAL_SERVER_ID, isLocal: true } };
      }
      return { ok: false, message: this.messages.server({ kind: "unknown", server: name, known: [LOCAL_SERVER_ID] }) };
    }
    const resolved = await registry.resolve(name);
    return resolved.ok ? resolved : { ok: false, message: this.messages.server(resolved.problem) };
  }

  /** Always through the registry, so `local` has exactly one client too. */
  async #clientFor(serverId: string): Promise<HerdrClient> {
    if (!this.#registry) return this.client;
    return this.#registry.client(serverId);
  }

  /** One `/herdr list` group: ping the machine, then ask it for its agents. */
  async #groupFor(registry: ServerRegistry, server: ServerDescription): Promise<ServerGroup> {
    const base = { id: server.id, label: server.label, isLocal: server.isLocal };
    if (!server.isLocal) {
      const health = await registry.ping(server.id);
      if (!health.ok) return { ...base, down: health.reason ?? "no answer" };
    }
    try {
      const client = await this.#clientFor(server.id);
      return { ...base, agents: await listLabelledAgents(client) };
    } catch (error) {
      // A refusal keeps Herdr's code (`permission_denied`), so it is not read as an outage.
      const reason = error instanceof HerdrRequestError ? `${shortMessage(error)} (${error.code})` : shortMessage(error);
      // Only a transport failure is a health verdict: Herdr answering and
      // refusing must not put the machine's other watches into backoff.
      if (!server.isLocal && error instanceof HerdrTransportError) registry.reportFailure(server.id, reason);
      return { ...base, down: reason };
    }
  }

  /**
   * Answers an approval or question UI with key presses. The occupant is asked
   * again right before typing: keys meant for one menu must not land in another
   * terminal, nor in an agent that has meanwhile left the prompt. Afterwards the
   * pane is watched like a normal send, so a follow-up prompt or the end of the
   * task is reported back.
   */
  async #answerBlocked(
    target: LocatedTarget,
    keys: string[],
    caller: Caller,
    watch: boolean,
  ): Promise<string> {
    const { agent, client, server, ref } = target;
    const m = this.messages;
    const shown = keys.join(" ");
    let current: AgentInfo;
    try {
      current = await client.getAgent(agent.pane_id);
    } catch (error) {
      return m.nothingSent(ref, describeFailure(m, error));
    }
    if (current.terminal_id !== agent.terminal_id || current.agent_status !== "blocked") {
      return m.answerTargetChanged(ref);
    }
    try {
      await client.sendKeys(agent.pane_id, keys);
    } catch (error) {
      if (error instanceof HerdrTransportError) {
        return [m.sendUnconfirmed(ref, error.message), m.sendMaybeDelivered].join("\n");
      }
      return m.nothingSent(ref, describeFailure(m, error));
    }
    const lines = [m.answerSent(ref, shown)];
    const after = await this.#settleAfterKeys(client, current);
    if (!after) return [...lines, m.sendMaybeDelivered].join("\n");
    if (after.terminal_id !== current.terminal_id) return [...lines, m.answerTargetChanged(ref)].join("\n");
    if (after.agent_status === "blocked") {
      // Still at a prompt (the cursor moved, or the next question came up):
      // show it now instead of a watch notification about a screen that is
      // already being answered.
      const tail = await this.#safeRead(client, agent.pane_id, 20);
      return [
        ...lines,
        m.stillWaiting(ref),
        tail ? "```\n" + compactPaneText(m, tail, { maxLines: 20 }) + "\n```" : "",
      ].join("\n");
    }
    // A trust dialog or a cancelled question leaves the agent ready: there is
    // nothing to wait for, and a watch would only expire later.
    if (after.agent_status === "idle" || after.agent_status === "done") {
      return [...lines, m.answerReady(ref)].join("\n");
    }
    const watcher = this.#watcher;
    if (!watch || !caller.sessionKey || !watcher) return [...lines, m.trackingOff].join("\n");
    try {
      const record = await watcher.watch({
        agent: after,
        serverId: server.id,
        sessionKey: caller.sessionKey,
        ...(caller.agentId ? { agentId: caller.agentId } : {}),
        promptPreview: shown,
        timeoutMinutes: this.config.watchTimeoutMinutes,
        language: this.config.language,
      });
      await watcher.reconcile(record.id, "post-prompt");
      lines.push(m.trackingWatching);
    } catch (error) {
      this.#logger.error?.(`herdr: could not start the watch for ${ref}: ${describeError(error)}`);
      lines.push(m.trackingFailed);
    }
    return lines.join("\n");
  }

  /**
   * How long an answer gets to move the agent off its prompt before the reply
   * reports it as still waiting. Herdr's own state, polled: never the screen.
   */
  answerSettleMs = 2_000;

  async #settleAfterKeys(client: HerdrClient, before: AgentInfo): Promise<AgentInfo | undefined> {
    const deadline = Date.now() + this.answerSettleMs;
    let latest: AgentInfo | undefined;
    for (;;) {
      try {
        latest = await client.getAgent(before.pane_id);
      } catch {
        return latest;
      }
      const moved = latest.agent_status !== "blocked" || latest.state_change_seq !== before.state_change_seq;
      if (moved || latest.terminal_id !== before.terminal_id || Date.now() >= deadline) return latest;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  /** The `remote.allowSend` gate. Shared by every path that types into a pane. */
  #refuseSend(server: ServerDescription, ref: string): string | undefined {
    if (server.isLocal) return undefined;
    if (this.#registry?.allowsSend(server.id) ?? false) return undefined;
    return this.messages.readOnly(ref, server.label).join("\n");
  }

  #unreachable(server: ServerDescription, error: unknown): string {
    if (server.isLocal) return describeFailure(this.messages, error);
    return this.messages.cannotReachMachine(server.label, shortMessage(error));
  }

  async #safeRead(client: HerdrClient, paneId: string, lines: number): Promise<string | undefined> {
    try {
      return (await client.readAgent(paneId, { source: "recent", lines })).text;
    } catch {
      return undefined;
    }
  }
}

/** Herdr's pane id shape (`w1:p2`): the one selector that is meaningful after its pane is gone. */
const PANE_ID = /^[a-z][a-z0-9]*:p[0-9]+$/iu;

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The last, actionable segment of a layered transport message. */
function shortMessage(error: unknown): string {
  return shortReason(describeError(error));
}

/** A failure in the operator's language. Herdr's own message and code stay verbatim. */
export function describeFailure(m: Messages, error: unknown): string {
  if (error instanceof HerdrRequestError) {
    if (error.code === "agent_blocked") return m.agentBlocked;
    return m.herdrRefused(error.message, error.code);
  }
  if (error instanceof HerdrTransportError) return m.cannotReachHerdr(error.message);
  return m.pluginError((error as Error).message ?? String(error));
}
