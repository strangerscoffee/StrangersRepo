// Live updates: one Durable Object that every open page (diary, rota, admin) keeps a WebSocket to, so the server
// can send a change notification instead of each page asking every few seconds. It only ever sends the change
// counters (the same {docs, rota, accounts} as GET /api/changes), never any data: a page that sees a counter move
// fetches what changed the usual way, through its own signed-in requests.
//
// Built for the Workers Free plan: it uses the WebSocket Hibernation API, so open connections cost nothing while
// nothing changes (no duration billed), pings are answered by the runtime without waking it, and messages sent out are
// free. Each connection and each change is one Durable Object request (docs/runtime-api.md, "Live updates").
import { DurableObject } from "cloudflare:workers";
import { Env } from "./http";
import { LiveBatch } from "./liveBatch";

async function counters(env: Env) {
  const { results } = await env.DB.prepare("SELECT k, v FROM meta WHERE k IN ('seq', 'rota', 'accounts')").all<{ k: string; v: number }>();
  const v = Object.fromEntries(results.map((r) => [r.k, r.v]));
  return JSON.stringify({ docs: v.seq ?? 0, rota: v.rota ?? 0, accounts: v.accounts ?? 0 });
}

export class LiveHub extends DurableObject<Env> {
  private readonly updates = new LiveBatch(async tradeOnly => {
    const sockets = this.ctx.getWebSockets().filter(ws => !tradeOnly || !this.ctx.getTags(ws).includes("rota"));
    if (!sockets.length) return;
    const msg = await counters(this.env);
    for (const ws of sockets) {
      try { ws.send(msg); } catch { /* closing already */ }
    }
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keep-alives from pages ("ping") get "pong" from the runtime itself, without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    // Older Workers send /notify with their own snapshot during rollouts.
    // Read current counters here so a delayed request cannot rewind a client.
    if ((url.pathname === "/invalidate" || url.pathname === "/notify") && req.method === "POST") {
      await this.updates.enqueue(url.searchParams.get("topic") === "trade");
      return new Response(null, { status: 204 });
    }
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket.", { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, url.pathname === "/subscribe/rota" ? ["rota"] : []);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(): Promise<void> { /* pages only send pings, answered automatically */ }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try { ws.close(code, reason); } catch { /* already closed */ }
  }
}

const hub = (env: Env) => env.LIVE!.get(env.LIVE!.idFromName("all"));

/** Opens a page's live connection (GET /api/live, signed in, from the site's own pages). */
export function openLive(req: Request, env: Env, rotaOnly: boolean): Promise<Response> {
  return hub(env).fetch(rotaOnly ? new Request(new URL("/subscribe/rota", req.url), req) : req);
}

/** Sends the current change counters after a write. Trade changes skip Rota subscribers. */
export async function notifyLive(env: Env, tradeOnly = false): Promise<void> {
  if (!env.LIVE) return;
  try {
    const topic = tradeOnly ? "?topic=trade" : "";
    const target = hub(env);
    let result = await target.fetch("https://live/invalidate" + topic, { method: "POST" });
    // A hub still on the previous build understands only the push protocol.
    if (result.status === 426) {
      await result.body?.cancel();
      result = await target.fetch("https://live/notify" + topic, { method: "POST", body: await counters(env) });
    }
    if (!result.ok) throw new Error("Change notification failed: " + result.status);
  } catch (e) { console.error("live", e); }
}
