/**
 * A small client for the standard Arsenale MCP interface. The agents use nothing else to talk
 * to the workspace, so they work against any Arsenale server, not just this one.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Agent, Artifact, ArtifactContent, Proposal, Review } from "@arsenale/spec";

export type ArtifactInput = {
  kind: string;
  title: string;
  summary?: string;
  content: ArtifactContent;
  risk?: "low" | "medium" | "high";
  recommendation?: string;
  supersedes?: string;
  metadata?: Record<string, unknown>;
};

/** The workspace didn't accept the token. */
export class TokenRefused extends Error {
  constructor(url: string) {
    super(`${url} refused the token. It may have been revoked. For an agent: create an agent token in the workspace under Settings and set ARSENALE_TOKEN, or delete the server's agent-token file and restart the server. For a delegate: put a new personal token in the delegate-tokens file`);
  }
}

export class Arsenale {
  private client?: Client;
  constructor(
    private url: string,
    private token?: string,
  ) {}

  private async connect() {
    if (this.client) return this.client;
    const client = new Client({ name: "arsenale-workspace-agents", version: "0.2.0" });
    const headers = this.token ? { authorization: `Bearer ${this.token}` } : undefined;
    await client.connect(new StreamableHTTPClientTransport(new URL(this.url), { requestInit: { headers } }));
    this.client = client;
    return client;
  }

  async call<T>(tool: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await this.connect()
      .then((client) => client.callTool({ name: tool, arguments: args }))
      .catch((e) => {
        throw e instanceof StreamableHTTPError && e.code === 401 ? new TokenRefused(this.url) : e;
      });
    if (res.isError) {
      const text = (res.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("\n");
      throw new Error(`${tool}: ${text}`);
    }
    const out = res.structuredContent as Record<string, unknown>;
    return ("items" in out && Object.keys(out).length === 1 ? out.items : out) as T;
  }

  /** The calls an agent needs, typed. `as` is the agent's own id. */
  forAgent(id: string) {
    const as = `agent:${id}`;
    return {
      id,
      proposals: (q: { status?: string; claimedBy?: string }) => this.call<Proposal[]>("list_proposals", { ...q, limit: 100 }),
      proposal: (proposalId: string) => this.call<Proposal & { artifacts: Artifact[] }>("get_proposal", { id: proposalId }),
      artifacts: (q: { status?: string; proposalId?: string }) => this.call<Artifact[]>("list_artifacts", { ...q, limit: 200 }),
      artifact: (artifactId: string) => this.call<Artifact & { reviews: Review[] }>("get_artifact", { id: artifactId }),
      claim: (proposalId: string) => this.call<Proposal>("claim_proposal", { id: proposalId, as }),
      submit: (proposalId: string, input: ArtifactInput) => this.call<Artifact>("submit_artifact", { proposalId, ...input, as }),
      complete: (proposalId: string, reason?: string) => this.call<Proposal>("complete_proposal", { id: proposalId, reason, as }),
    };
  }

  /** Register an agent once. Registering is workspace setup, so it is done as the system. */
  async ensureAgent(input: { id: string; name: string; description: string; handles: string[] }) {
    const agents = await this.call<Agent[]>("list_agents");
    if (agents.some((a) => a.id === input.id)) return;
    await this.call("register_agent", input);
  }
}

export type AgentApi = ReturnType<Arsenale["forAgent"]>;
