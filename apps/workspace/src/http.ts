/** Small HTTP helpers shared by the JSON API and the MCP endpoint. */

/** An error with an HTTP status, for what the engine's own errors don't cover. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const first = (v: string | null) => v?.split(",")[0]?.trim() || undefined;

/** Did the browser reach us over https, directly or through a reverse proxy? */
export const isHttps = (req: Request) => (first(req.headers.get("x-forwarded-proto")) ?? new URL(req.url).protocol.replace(":", "")) === "https";

/**
 * False when a state-changing request comes from another site's page: browsers send `Origin`, and
 * it must name the host this request was made to. Requests without `Origin` don't come from a page.
 */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin === null || req.method === "GET" || req.method === "HEAD") return true;
  const host = first(req.headers.get("x-forwarded-host")) ?? req.headers.get("host") ?? new URL(req.url).host;
  try {
    const from = new URL(origin);
    // Parsing both the same way drops a default port that only one of them spells out.
    return from.host !== "" && from.host === new URL(`${from.protocol}//${host}`).host;
  } catch {
    return false; // "null", or not a URL
  }
}

/** Read a request body as text, giving up once it passes `max` bytes. */
export async function readText(req: Request, max: number): Promise<string> {
  const tooLarge = () => new HttpError(413, "too_large", "the request is too large");
  if (Number(req.headers.get("content-length") ?? 0) > max) throw tooLarge();
  if (!req.body) return "";
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) throw tooLarge();
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * The address a request came from. `X-Forwarded-For` counts only when the connection is from this
 * machine (the reverse proxy), and then only its last entry: the one the proxy itself added.
 */
export function clientAddress(req: Request, peer = ""): string {
  const forwarded = LOOPBACK.has(peer) ? req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() : undefined;
  return forwarded || peer;
}
