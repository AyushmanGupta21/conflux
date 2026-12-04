import type { NatsConnection, Subscription } from "nats";
import { EVENT_SUBJECTS } from "./outboxPublisher";
import type { EventMessage, RealtimeGateway } from "./realtimeServer";

/**
 * Each realtime node listens to every committed event and forwards it to its own
 * subscribers. Ordering and completeness are enforced by the gateway (gap fill from
 * Postgres), so a plain subscription is enough here.
 */
export function startEventConsumer(nc: NatsConnection, gateway: RealtimeGateway, log?: (message: string) => void): Subscription {
  const sub = nc.subscribe(EVENT_SUBJECTS);
  void (async () => {
    for await (const msg of sub) {
      try {
        const event = JSON.parse(new TextDecoder().decode(msg.data)) as EventMessage;
        await gateway.dispatch(event);
      } catch (error) {
        log?.(`event dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  })();
  return sub;
}
