import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHadesServer, type ServerDeps } from "../../src/server.js";

/** Connect an in-memory client to a fresh server. Callers must `await close()` when done. */
export async function connect(deps: Partial<ServerDeps> = {}): Promise<{
  client: Client;
  slot: import("../../src/run-slot.js").RunSlot;
  judgmentSlots: import("../../src/judgment-slot.js").JudgmentSlots;
  wardingSlots: import("../../src/repo-slots.js").WardingSlots;
  archiveSlots: import("../../src/repo-slots.js").ArchiveSlots;
  cerberusSlots: import("../../src/repo-slots.js").CerberusSlots;
  close: () => Promise<void>;
}> {
  const { server, slot, judgmentSlots, wardingSlots, archiveSlots, cerberusSlots } = createHadesServer(deps);
  const client = new Client({ name: "hades-test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    slot,
    judgmentSlots,
    wardingSlots,
    archiveSlots,
    cerberusSlots,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}
