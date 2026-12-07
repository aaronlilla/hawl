import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WAITING_LINE } from "./activity.ts";
import { WaitAsks, WaitLines } from "./wait-line.ts";

test("a clear puts back the line the agent had set before the wait", () => {
  const w = new WaitLines();
  w.noted("a", "testing");
  assert.deepEqual(w.args("a", true, false), {
    state: "busy",
    working_on: WAITING_LINE,
  });
  assert.deepEqual(w.args("a", false, false), {
    state: "busy",
    working_on: "testing",
  });
  assert.deepEqual(w.args("a", false, true), {
    state: "idle",
    working_on: "testing",
  });
});

test("a line the agent set during the wait stays after the clear", () => {
  const w = new WaitLines();
  w.noted("a", "testing");
  w.args("a", true, false);
  w.noted("a", "fixing the login");
  assert.deepEqual(w.args("a", false, false), {
    state: "busy",
    working_on: "fixing the login",
  });
});

test("an agent with no line of its own gets none put back, and an emptied line is gone", () => {
  const w = new WaitLines();
  assert.deepEqual(w.args("a", false, true), { state: "idle" });
  w.noted("a", "testing");
  w.noted("a", "");
  assert.deepEqual(w.args("a", false, true), { state: "idle" });
  w.noted("a", "x");
  w.noted("a", undefined);
  assert.deepEqual(w.args("a", false, false), { state: "busy" });
});

test("lines are kept per agent", () => {
  const w = new WaitLines();
  w.noted("a", "one");
  w.noted("b", "two");
  assert.equal(w.args("b", false, false).working_on, "two");
  assert.equal(w.args("a", false, false).working_on, "one");
});

const Q = "Waiting on you in Hawl Workstation: Which database?";
type Frame = { name: string; args: Record<string, unknown> };
/** A relay stand-in: raises hsk_1, hsk_2, ... and records every call. */
function relay(opts: { failCancel?: () => unknown } = {}) {
  const calls: Frame[] = [];
  let n = 0;
  const rpc = async (f: Frame) => {
    calls.push(f);
    if (f.args.cancel_ask_id) {
      const err = opts.failCancel?.();
      if (err) throw err;
      return { status: "cancelled" };
    }
    return { status: "waiting", ask_id: `hsk_${++n}` };
  };
  return { calls, rpc };
}
const tmp = () =>
  join(mkdtempSync(join(tmpdir(), "waitasks-")), "host-picker-asks.json");

test("a waiting question is put to the owner once and withdrawn when the wait ends", async () => {
  const { calls, rpc } = relay();
  const a = new WaitAsks();
  await a.step(rpc, "agent", "s1", true, "Which database?");
  await a.step(rpc, "agent", "s1", true, "Which database?");
  assert.deepEqual(calls, [
    {
      t: "tool.call",
      name: "ask_human",
      args: { to: "owner", host_picker: true, question: Q },
    },
  ]);
  await a.step(rpc, "agent", "s1", false, undefined);
  await a.step(rpc, "agent", "s1", false, undefined);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1]?.args, { cancel_ask_id: "hsk_1" });
});

test("two sessions of one agent each have their own row, and one ending leaves the other", async () => {
  const { calls, rpc } = relay();
  const a = new WaitAsks();
  await a.step(rpc, "agent", "s1", true, "Which database?");
  await a.step(rpc, "agent", "s2", true, "Which database?");
  assert.equal(calls.length, 2);
  await a.step(rpc, "agent", "s1", false, undefined);
  assert.deepEqual(
    calls.slice(2).map((c) => c.args),
    [{ cancel_ask_id: "hsk_1" }],
  );
  await a.step(rpc, "agent", "s2", false, undefined);
  assert.deepEqual(calls[3]?.args, { cancel_ask_id: "hsk_2" });
});

test("a long question is cut to 500 characters and still starts with the app pointer", async () => {
  const { calls, rpc } = relay();
  await new WaitAsks().step(rpc, "agent", "s1", true, "x".repeat(900));
  const sent = String(calls[0]?.args.question);
  assert.equal(sent.length, 500);
  assert.ok(sent.startsWith("Waiting on you in Hawl Workstation: "));
});

test("a wait with no question text, or a relay refusal, raises nothing and logs once per picker", async () => {
  const logs: string[] = [];
  let tries = 0;
  const rpc = async () => {
    tries++;
    throw Object.assign(new Error("refused"), {
      info: { code: "invalid_request" },
    });
  };
  const a = new WaitAsks(undefined, (m) => logs.push(m));
  await a.step(rpc, "agent", "s1", true, undefined);
  await a.step(rpc, "agent", "s1", true, "Q?");
  await a.step(rpc, "agent", "s1", true, "Q?"); // the echo of the same picker
  await a.step(rpc, "agent", "s1", false, undefined);
  assert.equal(tries, 1);
  assert.equal(logs.length, 1);
});

test("a dropped link on the raise is tried once more, and a failed final cancel is retried by any later step", async () => {
  let n = 0;
  let cancelFails = true;
  const calls: Frame[] = [];
  const rpc = async (f: Frame) => {
    calls.push(f);
    if (f.args.cancel_ask_id) {
      if (cancelFails) throw new Error("socket closed");
      return { status: "cancelled" };
    }
    if (++n === 1) throw new Error("relay connection closed");
    return { ask_id: "hsk_1" };
  };
  const a = new WaitAsks(undefined, () => {}, 1);
  await a.step(rpc, "agent", "s1", true, "Which database?");
  assert.deepEqual(
    calls.map((c) => c.args.cancel_ask_id ?? "raise"),
    ["raise", "raise"],
  );
  await a.step(rpc, "agent", "s1", false, undefined); // the session ends, cancel fails
  assert.equal(calls.length, 3);
  cancelFails = false;
  await a.step(rpc, "agent", "s2", false, undefined); // another session's step retries it
  assert.deepEqual(calls[3]?.args, { cancel_ask_id: "hsk_1" });
});

test("a daemon restart still withdraws the row, and the stored id goes only after the cancel worked", async () => {
  const file = tmp();
  const first = relay();
  await new WaitAsks(file).step(
    first.rpc,
    "agent",
    "s1",
    true,
    "Which database?",
  );
  assert.match(readFileSync(file, "utf8"), /hsk_1/);
  // restarted daemon: a fresh object over the same file
  let down = true;
  const second = relay({
    failCancel: () => (down ? new Error("socket closed") : null),
  });
  const b = new WaitAsks(file);
  await b.step(second.rpc, "agent", "s1", false, undefined);
  assert.deepEqual(
    second.calls.map((c) => c.args),
    [{ cancel_ask_id: "hsk_1" }],
  );
  assert.match(
    readFileSync(file, "utf8"),
    /hsk_1/,
    "failed cancel keeps the id",
  );
  down = false;
  await b.step(second.rpc, "agent", "s1", false, undefined); // the next hook event retries
  assert.equal(second.calls.length, 2);
  assert.equal(readFileSync(file, "utf8"), "[]");
});

test("a relay that says the ask is gone drops the stored id", async () => {
  const file = tmp();
  const r = relay({
    failCancel: () =>
      Object.assign(new Error("gone"), { info: { code: "not_found" } }),
  });
  const a = new WaitAsks(file);
  await a.step(r.rpc, "agent", "s1", true, "Which database?");
  await a.step(r.rpc, "agent", "s1", false, undefined);
  assert.equal(readFileSync(file, "utf8"), "[]");
});

test("an end that comes while the raise is in flight cancels it when it returns, and the next picker gets its own row", async () => {
  const calls: Frame[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let n = 0;
  const rpc = async (f: Frame) => {
    calls.push(f);
    if (f.args.cancel_ask_id) return { status: "cancelled" };
    if (n++ === 0) await gate;
    return { ask_id: `hsk_${n}` };
  };
  const a = new WaitAsks();
  const on = a.step(rpc, "agent", "s1", true, "First?");
  const off = a.step(rpc, "agent", "s1", false, undefined);
  release();
  await Promise.all([on, off]);
  assert.deepEqual(
    calls.map((c) => c.args.cancel_ask_id ?? "raise"),
    ["raise", "hsk_1"],
  );
  await a.step(rpc, "agent", "s1", true, "Second?");
  assert.equal(calls.length, 3);
  assert.ok(String(calls[2]?.args.question).endsWith("Second?"));
});
