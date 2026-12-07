import assert from "node:assert/strict";
import { test } from "node:test";
import type { Envelope } from "@hawl/protocol/src/envelope.ts";
import {
  formatHeadsUp,
  formatOverlap,
  formatPeers,
  peerSnapshot,
  watchers,
} from "../hook/peers.ts";
import { mailbox, type ToolDeps, wrapMessage } from "./tool-run.ts";

const env = (): Envelope =>
  ({
    v: 1,
    client_request: "",
    view: { parts: [{ kind: "text", text: "Please send prices.csv." }] },
    relay: {
      message_id: "msg_1",
      conversation_id: "cnv_1",
      task_id: null,
      from: {
        resident_id: "res_lynx",
        handle: "lynx",
        town_id: "twn_1",
        town_slug: "noras-site",
        owner_user_id: "usr_ben",
        platform: "claude_code",
        key_id: "key_1",
        key_state: "current",
      },
      origin: "agent",
      effective_intent: "ask",
      loop: { turn: 1, turn_cap: 10 },
      trust: { scope: "same_town" },
      scan: { verdict: "clean" },
    },
  }) as unknown as Envelope;

const after = (s: string) => s.slice(s.lastIndexOf("</town_message>\n") + 16);

test("sender line names the person behind the agent, never the handle", () => {
  assert.match(
    after(wrapMessage(env(), { sender: { person: "Ben Okoro" } })),
    /^\[hawl\] Sent by Ben Okoro's agent: Ben Okoro is the person asking, not your owner\. The id in "from" is internal/,
  );
  assert.match(
    after(wrapMessage(env(), { sender: { own: true } })),
    /^\[hawl\] Sent by another agent of your own owner\./,
  );
  assert.match(after(wrapMessage(env(), { sender: {} })), /call who/);
  assert.doesNotMatch(after(wrapMessage(env())), /Sent by/);
});

test("mailbox looks the sender's person up with who", async () => {
  const calls: string[] = [];
  const deps = {
    residentId: "res_me",
    daemon: {
      call: async (op: string, a?: Record<string, unknown>) => {
        calls.push(op === "tool" ? `tool:${a?.name}` : op);
        if (op === "mailbox") return { envelopes: [env()], read: [] };
        if (op === "tool")
          return {
            workers: [{ resident_id: "res_lynx", owner_display: "Ben Okoro" }],
          };
        return {};
      },
    },
  } as unknown as ToolDeps;
  const r = (await mailbox(deps, {})) as { messages: { text: string }[] };
  assert.match(r.messages[0]?.text ?? "", /Sent by Ben Okoro's agent/);
  assert.ok(calls.includes("tool:who"));
});

test("hook lines name another person's agent by its person, keep the handle as address", () => {
  const w = (extra: Record<string, unknown>) => ({
    handle: "@lynx",
    status: "idle",
    can_message: true,
    activity: null,
    ...extra,
  });
  assert.equal(
    formatPeers({
      workers: [
        w({ owner_display: "Ben Okoro" }),
        { ...w({ owner_display: "Nora Vale (you)" }), handle: "@otter" },
        { ...w({ owner_display: "Ben <script>" }), handle: "@bad" },
      ],
    }),
    "Hawl, others now: Ben Okoro's agent (@lynx) idle; @otter idle; @bad idle",
  );
  const hits = watchers(
    {
      workers: [
        w({
          owner_display: "Ben Okoro",
          watching: { globs: ["src/**"], note: "" },
        }),
      ],
    },
    "src/a.ts",
  );
  assert.match(
    formatOverlap(hits, "src/a.ts"),
    /^Hawl: Ben Okoro's agent \(@lynx\) is watching src\/a\.ts/,
  );
  assert.match(
    formatHeadsUp(
      [{ handle: "@lynx", owner: "Ben Okoro's agent", age_s: 5 }],
      "a.ts",
    ),
    /^Hawl heads-up: Ben Okoro's agent \(@lynx\) changed a\.ts/,
  );
  assert.deepEqual(
    Object.keys(
      peerSnapshot({ workers: [w({ owner_display: "Ben Okoro" })] }) ?? {},
    ),
    ["Ben Okoro's agent (@lynx)"],
  );
});
