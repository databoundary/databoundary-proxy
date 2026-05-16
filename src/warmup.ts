// Passive warmup (TICKET_009_4 §warmup, parent §"核心设计点 3").
//
// Goal: avoid "first impression = slow" by having a tool inventory ready
// before the host's first tools/call. Original framing was "scan all servers
// and probe common tools"; that requires synthetic tool invocations whose
// side effects we cannot predict (a "safe" tool list would have to be
// maintained per server). User chose the conservative path: observe-only.
//
// What we do: piggy-back on the host's own tools/list request that every MCP
// host sends right after `initialize`. We capture the request id, watch for
// the matching response, parse out the tool names, and emit one structured
// log line. No synthetic JSON-RPC traffic, no protocol injection.
//
// What this buys: the audit timeline records the tool inventory at session
// start, so a later "tool X was called but never advertised" event is
// detectable. Actual baseline seeding still happens on the first real call —
// that's a known limitation of choosing the side-effect-free route.

export interface WarmupState {
  pendingListIds: Set<string | number>;
  seenTools: string[] | null;
}

export function createWarmupState(): WarmupState {
  return { pendingListIds: new Set(), seenTools: null };
}

export function noteRequest(state: WarmupState, msg: Record<string, unknown>): void {
  if (msg.method !== "tools/list") return;
  if (msg.id === undefined || msg.id === null) return;
  state.pendingListIds.add(msg.id as string | number);
}

export interface WarmupObservation {
  tools: string[];
}

export function noteResponse(
  state: WarmupState,
  msg: Record<string, unknown>,
): WarmupObservation | null {
  if (msg.id === undefined || msg.id === null) return null;
  const id = msg.id as string | number;
  if (!state.pendingListIds.has(id)) return null;
  state.pendingListIds.delete(id);

  const result = msg.result as Record<string, unknown> | undefined;
  if (!result || !Array.isArray(result.tools)) return null;

  const tools: string[] = [];
  for (const t of result.tools) {
    if (t && typeof t === "object") {
      const name = (t as Record<string, unknown>).name;
      if (typeof name === "string") tools.push(name);
    }
  }
  state.seenTools = tools;
  return { tools };
}
