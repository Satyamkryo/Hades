import type { ServerResponse } from "node:http";
import type { ActivityEvent } from "../activity/events.js";
import type { ActivityLog } from "../activity/log.js";

/**
 * The Server-Sent Events hub for the Session's live stream. Each event goes
 * out as `id: <seq>`, `event: activity`, `data: <json>`, plus a `: keep-alive`
 * comment every 15 s. A client that reconnects with `Last-Event-ID` first
 * gets the kept events after that id replayed from the ring. At most 8
 * clients; the oldest is dropped when a ninth connects.
 */

const MAX_CLIENTS = 8;

/** Drop a client whose buffered response passes this many bytes. */
const MAX_BUFFER_BYTES = 1024 * 1024;

interface Client {
  res: ServerResponse;
  heartbeat: NodeJS.Timeout;
}

function frame(event: ActivityEvent): string {
  return `id: ${event.seq}\nevent: activity\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Write one chunk, reporting false only when the client must go: the buffer
 * already passes the limit or the write throws. A `false` return from
 * `res.write` is ordinary backpressure, not a dead client; the limit above
 * drops a client that never drains.
 */
function pushText(res: ServerResponse, text: string): boolean {
  try {
    const buffered = (res as unknown as { writableLength?: unknown }).writableLength;
    if (typeof buffered === "number" && buffered > MAX_BUFFER_BYTES) return false;
    res.write(text);
    return true;
  } catch {
    return false;
  }
}

export class SseHub {
  private readonly clients = new Set<Client>();
  private heartbeatsStarted = false;

  constructor(private readonly activity: ActivityLog) {}

  get size(): number {
    return this.clients.size;
  }

  add(res: ServerResponse, lastEventId: string | undefined): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    // Push the headers before the replay so a slow client sees them first.
    res.flushHeaders?.();
    // Replay first so a reconnecting Screen sees what it missed, in order.
    if (lastEventId !== undefined && lastEventId !== "") {
      const after = Number.parseInt(lastEventId, 10);
      if (Number.isFinite(after)) {
        for (const event of this.activity.eventsAfter(after)) {
          if (!pushText(res, frame(event))) {
            try {
              res.end();
            } catch {
              // Already gone.
            }
            return;
          }
        }
      }
    }
    let client: Client | undefined;
    const heartbeat = setInterval(() => {
      if (client === undefined) return;
      if (!pushText(client.res, ": keep-alive\n\n")) this.drop(client);
    }, 15_000);
    // An open handle keeps the process alive only while the server runs; it
    // is cleared when the client leaves or the server closes.
    heartbeat.unref?.();
    client = { res, heartbeat };
    this.clients.add(client);
    if (this.clients.size > MAX_CLIENTS) {
      const oldest = this.clients.values().next();
      if (!oldest.done && oldest.value !== client) this.drop(oldest.value);
    }
    const current = client;
    res.on("close", () => this.drop(current));
    if (!this.heartbeatsStarted) this.heartbeatsStarted = true;
  }

  private drop(client: Client): void {
    if (!this.clients.has(client)) return;
    this.clients.delete(client);
    clearInterval(client.heartbeat);
    try {
      client.res.end();
    } catch {
      // The client is already gone.
    }
  }

  /** Push one event to every connected Screen. Listener failures stay here. */
  broadcast(event: ActivityEvent): void {
    const text = frame(event);
    for (const client of [...this.clients]) {
      if (!pushText(client.res, text)) this.drop(client);
    }
  }

  /** End every stream. The pages then show the Séance lost state. */
  close(): void {
    for (const client of [...this.clients]) this.drop(client);
  }
}
