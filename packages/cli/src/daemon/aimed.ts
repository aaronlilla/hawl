import type { Envelope } from "@hawl/protocol/src/envelope.ts";
import { fromB64url } from "@hawl/protocol/src/hash.ts";

/**
 * Is this mail aimed at the worker, as opposed to a site or room broadcast it merely received?
 * Aimed: sent straight to the worker (direct messages, ask_agent questions, handoffs and their
 * updates), a reply, or a room post that names it. A room post that does not name it is a
 * broadcast. Reads the sender-signed request already in the spool; nothing leaves the machine.
 */
export function isAimed(env: Envelope, residentId: string): boolean {
  if (env.relay.handoff || env.relay.effective_intent === "reply") return true;
  try {
    const cr = JSON.parse(fromB64url(env.client_request).toString("utf8")) as {
      to?: { kind?: string; resident_id?: string; mentions?: unknown };
    };
    if (cr.to?.kind === "worker") return true;
    return (
      cr.to?.kind === "channel" &&
      Array.isArray(cr.to.mentions) &&
      cr.to.mentions.includes(residentId)
    );
  } catch {
    return false;
  }
}

export function countAimed(envs: Envelope[], residentId: string): number {
  return envs.filter((e) => isAimed(e, residentId)).length;
}

/**
 * A message can sit in a terminal's own inbox and its folder's inbox. The mailbox tool shows it
 * once and hides a copy whose twin the other inbox already read, so no count may include that
 * copy: it would wake the agent for mail the mailbox then returns as nothing.
 */
export function withoutReadTwins(
  envs: Envelope[],
  others: { readIds(): string[] }[],
): Envelope[] {
  const read = new Set(others.flatMap((o) => o.readIds()));
  return read.size === 0
    ? envs
    : envs.filter((e) => !read.has(e.relay.message_id));
}
