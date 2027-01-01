/**
 * The `/mcp` endpoint's front door. Arsenale's MCP server believes whatever `as` a call names, so
 * this checks the token and every JSON-RPC message before the message reaches it:
 *
 *   agent token     may read, and do an agent's work as `agent:<id>`. Never acts as a person.
 *   delegate token  may read, and run the delegates people turned on. It can recommend and order, but
 *                   never approve or reject: every decision it sends must leave it to the person.
 *   personal token  acts as one person: `as` and `personId` are filled in, or refused if they name
 *                   someone else.
 *
 * Tools and methods not listed here are refused, so a new one does nothing until it is added.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer, type Engine } from "@arsenale/server";
import type { QueueItem } from "@arsenale/spec";
import { activePerson, type Auth, type Caller } from "./auth";
import { HttpError, readText, sameOrigin } from "./http";

const MAX_BODY = 4 * 1024 * 1024;

/**
 * Every tool, by how a personal token may use it.
 *   read  nothing to check
 *   as    acts as `as`
 *   own   acts through `personId` or `queueItemId`, or reads a person's private delegate
 */
export const TOOLS = new Map<string, "read" | "as" | "own">([
  ...["list_personas", "get_persona", "list_delegate_templates", "get_delegate_template", "list_people", "get_person", "list_agents", "list_review_policies"].map((t) => [t, "read"] as const),
  ...["list_proposals", "get_proposal", "list_artifacts", "get_artifact", "get_queue", "list_events"].map((t) => [t, "read"] as const),
  ...["create_persona", "update_persona", "create_delegate_template", "update_delegate_template", "add_person", "update_person"].map((t) => [t, "as"] as const),
  ...["register_agent", "update_agent", "create_review_policy", "update_review_policy"].map((t) => [t, "as"] as const),
  ...["propose", "update_proposal", "submit_proposal", "withdraw_proposal", "claim_proposal", "complete_proposal", "set_proposal_priority"].map((t) => [t, "as"] as const),
  ...["submit_artifact", "withdraw_artifact", "review_artifact"].map((t) => [t, "as"] as const),
  ...["get_delegates", "update_delegate", "list_delegate_history", "get_delegate_task", "submit_delegate_answer"].map((t) => [t, "own"] as const),
]);

/** What an agent token may call besides the `read` tools, always with `as: agent:<id>`. */
const AGENT_TOOLS = new Set(["claim_proposal", "submit_artifact", "withdraw_artifact", "complete_proposal", "propose", "review_artifact"]);

/** What a delegate token may call besides the `read` tools. */
const DELEGATE_TOOLS = new Set(["get_delegates", "list_delegate_history", "get_delegate_task", "submit_delegate_answer"]);

const METHODS = new Set(["initialize", "ping", "notifications/initialized", "notifications/cancelled", "notifications/progress", "tools/list", "prompts/list"]);

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

class Refused extends Error {
  constructor(
    message: string,
    readonly code = -32003,
  ) {
    super(message);
  }
}

/** Arguments for something that acts through a person or one of their queue items: only ever their own. */
async function ownArgs(engine: Engine, personId: string, args: Json): Promise<Json> {
  if (args.personId !== undefined && args.personId !== personId) throw new Refused("this token can only use its own person's delegates");
  if (args.queueItemId !== undefined) {
    const item = typeof args.queueItemId === "string" ? await engine.storage.collection<QueueItem>("queue").get(args.queueItemId) : undefined;
    if (item?.personId !== personId) throw new Refused("that queue item is not waiting on this token's person");
  }
  return { ...args, personId };
}

async function toolArgs(engine: Engine, caller: Caller, tool: string, args: Json): Promise<Json> {
  const use = TOOLS.get(tool);
  if (caller.kind === "agent") {
    if (use === "read") return args;
    if (tool === "register_agent") {
      if (args.as !== undefined) throw new Refused('register_agent takes no "as" with an agent token');
      return args;
    }
    if (!AGENT_TOOLS.has(tool)) throw new Refused(`an agent token can't use ${tool}`);
    if (typeof args.as !== "string" || !/^agent:./.test(args.as)) throw new Refused('an agent token acts only as an agent: pass "as": "agent:<id>"');
    return args;
  }
  if (caller.kind === "delegate") {
    if (engine.providers) throw new Refused("this server runs delegates with its own model");
    if (use === "read") return args;
    if (!DELEGATE_TOOLS.has(tool)) throw new Refused(`a delegate token can't use ${tool}`);
    if (tool === "submit_delegate_answer" && args.kind !== "prioritization" && !(isObject(args.judgement) && args.judgement.verdict === "defer")) {
      throw new Refused("a delegate token can only recommend: the verdict must be defer");
    }
    return args;
  }
  const me = `person:${caller.personId}`;
  if (use === "read") return args;
  if (use === "as") {
    if (args.as !== undefined && args.as !== me) throw new Refused(`this token acts only as ${me}`);
    return { ...args, as: me };
  }
  if (use === "own") return ownArgs(engine, caller.personId, args);
  throw new Refused(`a personal token can't use ${tool}`);
}

/** Check one message. Returns it as it may be passed on, with the acting person filled in. */
async function checkMessage(engine: Engine, caller: Caller, msg: unknown): Promise<Json> {
  if (!isObject(msg) || typeof msg.method !== "string") throw new Refused("not a JSON-RPC request", -32600);
  if (METHODS.has(msg.method)) return msg;
  if (msg.method !== "tools/call" && msg.method !== "prompts/get") throw new Refused(`method ${msg.method} is not available`, -32601);

  const params = msg.params;
  if (!isObject(params) || typeof params.name !== "string") throw new Refused(`${msg.method} needs a name`, -32602);
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!isObject(args)) throw new Refused("arguments must be an object", -32602);

  if (msg.method === "tools/call") return { ...msg, params: { ...params, arguments: await toolArgs(engine, caller, params.name, args) } };
  // The prompts are a person's delegate instructions.
  if (caller.kind !== "personal") throw new Refused(`${caller.kind === "agent" ? "an agent" : "a delegate"} token can't use delegate prompts`);
  return { ...msg, params: { ...params, arguments: await ownArgs(engine, caller.personId, args) } };
}

const rpcError = (msg: unknown, code: number, message: string) => ({
  jsonrpc: "2.0",
  id: isObject(msg) && (typeof msg.id === "string" || typeof msg.id === "number") ? msg.id : null,
  error: { code, message },
});

/**
 * Check a parsed body: one message or a batch. A batch runs only if every message in it is
 * allowed. Returns the body to pass on, or the JSON-RPC answer that refuses it.
 */
export async function checkBody(engine: Engine, caller: Caller, body: unknown): Promise<{ ok: true; body: unknown } | { ok: false; answer: unknown }> {
  const batch = Array.isArray(body) ? body : [body];
  if (!batch.length) return { ok: false, answer: rpcError(null, -32600, "empty batch") };
  const checked: Json[] = [];
  const refusals = new Map<unknown, Refused>();
  for (const msg of batch) {
    try {
      checked.push(await checkMessage(engine, caller, msg));
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      refusals.set(msg, e);
    }
  }
  if (!refusals.size) return { ok: true, body: Array.isArray(body) ? checked : checked[0] };
  const answers = batch.map((msg) => {
    const r = refusals.get(msg);
    return r ? rpcError(msg, r.code, r.message) : rpcError(msg, -32003, "not run: another message in this batch was refused");
  });
  return { ok: false, answer: Array.isArray(body) ? answers : answers[0] };
}

export function createMcpHandler(engine: Engine, auth: Auth) {
  const callerOf = async (req: Request): Promise<Caller | undefined> => {
    const token = /^Bearer +(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    const caller = token ? auth.tokenCaller(token) : undefined;
    if (caller?.kind !== "personal") return caller;
    return (await activePerson(engine, caller.personId)) && caller;
  };
  const error = (status: number, code: number, message: string, headers?: Record<string, string>) => Response.json(rpcError(null, code, message), { status, headers });

  return async function handle(req: Request): Promise<Response> {
    if (!sameOrigin(req)) return error(403, -32003, "requests from other sites are refused");
    const caller = await callerOf(req);
    if (!caller) return error(401, -32001, "a valid token is needed: create one in the workspace under Settings and send it as Authorization: Bearer <token>", { "www-authenticate": "Bearer" });
    // Every request stands alone, so there is no stream to open (GET) or session to end (DELETE).
    if (req.method !== "POST") return error(405, -32000, "use POST", { allow: "POST" });

    let body: unknown;
    try {
      body = JSON.parse(await readText(req, MAX_BODY));
    } catch (e) {
      return e instanceof HttpError ? error(e.status, -32600, e.message) : error(400, -32700, "the body must be JSON");
    }
    const checked = await checkBody(engine, caller, body);
    if (!checked.ok) return Response.json(checked.answer);

    // Stateless: a fresh MCP server and transport per request; all state lives in the engine.
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await createMcpServer(engine).connect(transport);
    return transport.handleRequest(req, { parsedBody: checked.body });
  };
}
