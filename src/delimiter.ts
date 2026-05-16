import { randomBytes } from "node:crypto";

export interface DelimiterPair {
  start: string;
  end: string;
}

export function freshPair(): DelimiterPair {
  return {
    start: `<<DB-START-${randomBytes(16).toString("hex")}>>`,
    end: `<<DB-END-${randomBytes(16).toString("hex")}>>`,
  };
}

export function collides(pair: DelimiterPair, payload: string): boolean {
  return payload.includes(pair.start) || payload.includes(pair.end);
}

export function safePair(payload: string, maxAttempts = 4): DelimiterPair {
  for (let i = 0; i < maxAttempts; i++) {
    const pair = freshPair();
    if (!collides(pair, payload)) return pair;
  }
  throw new Error("delimiter: failed to find collision-free pair");
}
