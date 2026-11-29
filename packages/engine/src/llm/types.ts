/** Minimal LLM seam. Injected in tests; the real client comes later (llm/client.ts). */
export interface LlmClient {
  /** `signal` cancels this one call; implementations should stop work and settle promptly. */
  complete(system: string, user: string, callOptions?: { signal?: AbortSignal }): Promise<string>;
}
