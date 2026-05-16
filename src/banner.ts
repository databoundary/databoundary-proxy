// One-shot, stderr-only "first judge auth failure" notice. The risk this
// guards against: a user manually edits Claude Desktop config (or bypasses
// `databoundary install`), the wrap path is healthy enough that responses
// keep flowing to the host, but every judge call quietly errors out with
// "ANTHROPIC_API_KEY is not set" — verdicts never make it to the audit log
// and the user has no surface signal that anything is wrong.
//
// The banner is meant to be the missing surface signal: louder than a log
// line, but bounded to one emission per process so it doesn't pollute stderr
// when the host hammers the wrapped server during a long session.

let alreadyFired = false;

/** Recognize auth-class judge failures. Conservative on purpose — better to
 *  miss a near-miss than to fire on unrelated network errors and train users
 *  to ignore the banner. */
export function isAuthFailure(message: string): boolean {
  const m = message.toLowerCase();
  if (m.includes("anthropic_api_key is not set")) return true;
  if (m.includes("401") && (m.includes("auth") || m.includes("unauthor"))) return true;
  if (m.includes("invalid x-api-key")) return true;
  if (m.includes("authentication_error")) return true;
  return false;
}

/** Emit the banner at most once per process. Returns true the first time it
 *  fires, false on subsequent calls (so callers can use it to gate adjacent
 *  one-shot bookkeeping if needed). */
export function maybeEmitAuthBanner(message: string, write: (s: string) => void = defaultWrite): boolean {
  if (alreadyFired) return false;
  if (!isAuthFailure(message)) return false;
  alreadyFired = true;
  write(buildBanner(message));
  return true;
}

/** Reset state — only for tests. The wrap path runs one banner per process. */
export function resetBannerForTests(): void {
  alreadyFired = false;
}

function buildBanner(message: string): string {
  // Plain ASCII box so it survives terminals that strip ANSI, and we don't
  // bring in a chalk dep just for an SOS. The body must stay short — anyone
  // staring at MCP stderr is already in a stressful debugging context.
  const body = [
    "",
    "============================================================",
    "  databoundary: judge call failed authentication",
    "------------------------------------------------------------",
    `  ${truncate(message, 200)}`,
    "",
    "  Tool responses are still being passed through to the host,",
    "  but no prompt-injection verdicts are being recorded.",
    "",
    "  Run `databoundary doctor` for a diagnosis, or re-run",
    "  `databoundary install` with ANTHROPIC_API_KEY set in your",
    "  shell to bake the key into the wrapped config entries.",
    "============================================================",
    "",
  ];
  return body.join("\n");
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + "…";
}

function defaultWrite(s: string): void {
  process.stderr.write(s);
}
