import { readFileSync, writeFileSync } from "node:fs";
import { WAITING_LINE } from "./activity.ts";

/**
 * The status line each agent set itself with `status_set`, so the waiting line can give it back. The relay replaces the line on every
 * status_set that has no `working_on`, so a clear that sent only the state erased what the agent had said ("testing") before the wait.
 * A line the agent sets during the wait lands here too, and that one is what comes back.
 */
export class WaitLines {
  private readonly own = new Map<string, string>();

  /** The agent called status_set (an empty or missing `working_on` clears its line). */
  noted(agent: string, workingOn: unknown): void {
    if (typeof workingOn === "string" && workingOn !== "")
      this.own.set(agent, workingOn);
    else this.own.delete(agent);
  }

  /** The `status_set` args for a wait starting (`on`) or ending (`idle`: the turn ended, else the agent went on). */
  args(agent: string, on: boolean, idle: boolean) {
    if (on) return { state: "busy", working_on: WAITING_LINE };
    const line = this.own.get(agent);
    return { state: idle ? "idle" : "busy", ...(line && { working_on: line }) };
  }
}

type Rpc = (frame: {
  t: "tool.call";
  name: string;
  args: Record<string, unknown>;
}) => Promise<unknown>;

export const WAIT_ASK_PREFIX = "Waiting on you in Hawl Workstation: ";

/** One row this daemon raised for a host picker. `ended`: the wait is over and the withdrawal is still owed. */
type Entry = {
  key: string;
  id: string;
  q: string;
  at: number;
  ended: boolean;
  fails: number;
};

/** The relay expires an open ask after a day, so an older stored id is moot. */
const ENTRY_TTL_MS = 24 * 3_600_000;
const MAX_CANCEL_TRIES = 5;

/** The relay answered with an error code (a ToolError); anything else is the link failing. */
const isRefusal = (e: unknown) =>
  !!(e as { info?: { code?: string } })?.info?.code;

/**
 * A host question the owner answers in the app (Claude's AskUserQuestion) also goes to the owner's Needs you list as a
 * read-only host_picker row, and is withdrawn when the wait ends. Rows are keyed by agent and host session, kept in `file`
 * so a daemon restart still withdraws them, and handled in order per key so an end that comes while the raise is still in
 * flight cancels it as soon as it returns. Best effort: a refused call leaves just the status line.
 */
export class WaitAsks {
  private entries: Entry[] = [];
  private readonly chain = new Map<string, Promise<void>>();
  /** Keys whose current picker the relay refused: not tried again until the wait ends (an old relay would refuse each echo). */
  private readonly refused = new Map<string, string>();

  private readonly file: string | undefined;
  private readonly log: (m: string) => void;

  private readonly retryMs: number;

  constructor(
    file?: string,
    log: (m: string) => void = () => {},
    retryMs = 1_500,
  ) {
    this.file = file;
    this.log = log;
    this.retryMs = retryMs;
    try {
      if (file) {
        const all = JSON.parse(readFileSync(file, "utf8")) as Entry[];
        this.entries = all.filter(
          (e) =>
            e && typeof e.id === "string" && Date.now() - e.at < ENTRY_TTL_MS,
        );
      }
    } catch {
      // no file yet, or unreadable: start empty
    }
  }

  private save(): void {
    try {
      if (this.file) writeFileSync(this.file, JSON.stringify(this.entries));
    } catch {
      // the row still works until a restart
    }
  }

  /** `on`: the host picker opened with `question`; otherwise it ended. Calls for one agent and session run in order. */
  step(
    rpc: Rpc,
    agent: string,
    session: string,
    on: boolean,
    question: string | undefined,
  ): Promise<void> {
    const key = `${agent}|${session}`;
    const run = (this.chain.get(key) ?? Promise.resolve()).then(() =>
      this.once(rpc, key, on, question),
    );
    this.chain.set(key, run);
    void run.finally(() => {
      if (this.chain.get(key) === run) this.chain.delete(key);
    });
    return run;
  }

  private async once(
    rpc: Rpc,
    key: string,
    on: boolean,
    question: string | undefined,
  ): Promise<void> {
    try {
      const live = this.entries.find((e) => e.key === key && !e.ended);
      if (on) {
        if (!question) return;
        const q = (WAIT_ASK_PREFIX + question).slice(0, 500);
        if (live?.q === q || this.refused.get(key) === q) return;
        if (live) live.ended = true; // a different picker: the old row is stale
        // The relay marks it host_picker: a read-only row that points the owner to the app.
        const raise = () =>
          rpc({
            t: "tool.call",
            name: "ask_human",
            args: { to: "owner", host_picker: true, question: q },
          }) as Promise<{ ask_id?: string } | undefined>;
        try {
          let r: { ask_id?: string } | undefined;
          try {
            r = await raise();
          } catch (e) {
            if (isRefusal(e)) throw e;
            // A dropped link: the relay answers a repeat of an open picker with the same row, so one more try is safe.
            await new Promise((x) => setTimeout(x, this.retryMs));
            r = await raise();
          }
          if (r?.ask_id) {
            this.entries.push({
              key,
              id: r.ask_id,
              q,
              at: Date.now(),
              ended: false,
              fails: 0,
            });
            this.save();
          }
        } catch (e) {
          // Only a real refusal is remembered; a transport error is tried again on the next echo of the picker.
          if (isRefusal(e)) this.refused.set(key, q);
          this.log(
            `host picker row not raised: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      } else {
        this.refused.delete(key);
        if (live) live.ended = true;
      }
      await this.settle(rpc, key);
      // A cancel that failed as its session ended gets no later step of its own: any other step retries it.
      const left = new Set(
        this.entries
          .filter((x) => x.ended && x.key !== key && !this.chain.has(x.key))
          .map((x) => x.key),
      );
      for (const k of left) await this.settle(rpc, k);
    } catch {
      // the status line still says it waits
    }
  }

  /** Withdraw every ended row of this key. An id leaves the store only when the cancel worked or the relay says it is gone. */
  private async settle(rpc: Rpc, key: string): Promise<void> {
    for (const e of this.entries.filter((x) => x.key === key && x.ended)) {
      try {
        await rpc({
          t: "tool.call",
          name: "ask_human",
          args: { cancel_ask_id: e.id },
        });
      } catch (err) {
        const code = (err as { info?: { code?: string } })?.info?.code;
        if (code !== "not_found" && ++e.fails < MAX_CANCEL_TRIES) continue;
      }
      this.entries = this.entries.filter((x) => x !== e);
    }
    this.save();
  }
}
