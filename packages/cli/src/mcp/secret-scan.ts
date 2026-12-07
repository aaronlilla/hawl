import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/**
 * Hard local check: nothing that looks like a secret leaves this PC as tool text or a file (SPEC S-NOSECRET).
 * Runs once in runOne (tool-run.ts) over every tool call. No override. A hit names only the kind, never the value.
 * The format list mirrors apps/relay/src/ai/guard-rules.ts SECRET_EXFIL (a CLI copy: the relay rule is model-judged and looser).
 */

type Json = Record<string, unknown>;

const FORMATS: [string, RegExp][] = [
  ["private key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ["AWS key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["AWS key", /aws_secret_access_key\s*[=:]\s*["']?[A-Za-z0-9/+=]{20,}/i],
  [
    "GitHub token",
    /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/,
  ],
  ["API key", /\bsk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/],
  ["Stripe key", /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/],
  ["Slack token", /\bxox[abpr]-[A-Za-z0-9-]{10,}/],
  ["npm token", /_authToken\s*=\s*["']?[^\s"'$]{8,}/],
  [
    "token (JWT)",
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  ],
];

const PLACEHOLDER =
  /^(?:change[-_ ]?me|x+|\*+|\.{3}|example|test|dummy|empty|none|null|undefined|todo|tbd|redacted|secret|password|passwd|token|pass|your[-_ ].*|<.*>|\$\{.*\}|\$\(.*\)|\$[A-Za-z_]\w*|%.*%|\{\{.*\}\}|.*(?:example|placeholder|dummy|changeme|redacted).*|(.)\1+|fake.*|test[-_].*|sample.*|xxx.*)$/i;
const isPlaceholder = (v: string) => PLACEHOLDER.test(v);
// shortcut: a token with x-runs or "example" in it counts as a fake; a real key never has these
const fakeToken = (t: string) => /x{6,}|\*{4,}|example/i.test(t);

const NAME_WORD =
  /password|passwd|secret|token|api_?key|apikey|private_?key|access_?key|credential|dsn/;
function secretName(name: string): boolean {
  const flat = name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  const n = flat.replace(/-/g, "_");
  return (
    NAME_WORD.test(n) ||
    n.split(/[_.]/).some((w) => w === "auth" || w === "authorization")
  );
}

// NAME=value, NAME: value, "name": "value"
const PAIR =
  /(?<![A-Za-z0-9])["']?([A-Za-z0-9_.-]*[A-Za-z0-9_-])["']?[ \t]*[:=][ \t]*["']?([^\s"',;]+)/g;
// scheme://user:pass@host
const URL_CRED = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]+)@[^\s/]+/gi;

/** A value that looks real: 8+ chars, one token, not a placeholder, not code, with a digit or symbol. */
function realValue(v: string): boolean {
  return (
    v.length >= 8 &&
    !isPlaceholder(v) &&
    !/[()[\]]/.test(v) &&
    !/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)+$/.test(v) &&
    /[^A-Za-z_-]/.test(v)
  );
}

/** The kind of secret in `text`, or null. `local` = exact values found in this PC's secret files. */
export function findSecret(
  text: string,
  local: readonly string[] = [],
): string | null {
  for (const [kind, re] of FORMATS) {
    const m = re.exec(text);
    if (m && !fakeToken(m[0])) return kind;
  }
  for (const m of text.matchAll(PAIR))
    if (secretName(m[1] ?? "") && realValue(m[2] ?? ""))
      return "password or token";
  for (const m of text.matchAll(URL_CRED))
    if (!isPlaceholder(m[1] ?? "")) return "web address with a password";
  for (const v of local)
    if (text.includes(v)) return "value from your secret files";
  return null;
}

const SECRET_FILE =
  /^(?:\.env(?:\..+)?|id_rsa.*|id_ed25519.*|.*\.pem|.*\.key|credentials|\.npmrc|\.netrc)$/i;
const ENV_TEMPLATE = /^\.env\.(?:example|sample|template)$/i;
export const isSecretFileName = (p: string): boolean => {
  const n = basename(p);
  return SECRET_FILE.test(n) && !ENV_TEMPLATE.test(n);
};

const SMALL = 64 * 1024;
async function readSmall(p: string): Promise<string | null> {
  try {
    const s = await stat(p);
    return s.isFile() && s.size <= SMALL ? await readFile(p, "utf8") : null;
  } catch {
    return null;
  }
}

function valuesOf(content: string): string[] {
  const out: string[] = [];
  if (content.includes("PRIVATE KEY")) {
    for (const l of content.split(/\r?\n/))
      if (l.length >= 12 && !l.startsWith("-----")) out.push(l.trim());
    return out;
  }
  for (const raw of content.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith("#")) continue;
    for (const m of l.matchAll(/\b(?:password|login)\s+(\S+)/g))
      out.push(m[1] ?? "");
    const eq = l.indexOf("=");
    const co = l.indexOf(": ");
    const at = eq >= 0 && (co < 0 || eq < co) ? eq : co;
    const v =
      at < 0
        ? l
        : l
            .slice(at + 1)
            .replace(/\s+#.*$/, "")
            .trim()
            .replace(/^["']|["']$/g, "");
    out.push(v);
    const u = /:\/\/[^\s:/@]+:([^\s@/]+)@/.exec(l);
    if (u?.[1]) out.push(u[1]);
  }
  return out;
}

const cache = new Map<string, Promise<string[]>>();
/** Secret values on this PC (folder .env*, ~/.ssh keys, cloud/registry/git credential files). Once per process, errors ignored. */
export function localSecrets(
  folder: string,
  home = homedir(),
): Promise<string[]> {
  const key = `${home}\0${folder}`;
  let p = cache.get(key);
  if (!p) {
    p = (async () => {
      const files: string[] = [];
      const ls = (d: string) => readdir(d).catch(() => [] as string[]);
      for (const n of await ls(folder))
        if (n.startsWith(".env")) files.push(join(folder, n));
      for (const n of await ls(join(home, ".ssh")))
        if (!/\.pub$|^known_hosts|^authorized_keys|^config$/.test(n))
          files.push(join(home, ".ssh", n));
      for (const f of [
        [".aws", "credentials"],
        [".npmrc"],
        [".netrc"],
        [".config", "gh", "hosts.yml"],
        [".git-credentials"],
      ])
        files.push(join(home, ...f));
      const vals = new Set<string>();
      for (const f of files) {
        const c = await readSmall(f);
        if (c)
          for (const v of valuesOf(c))
            if (
              v.length >= 12 &&
              !isPlaceholder(v) &&
              !/^https?:\/\/[^@\s]*$/.test(v)
            )
              vals.add(v);
      }
      return [...vals];
    })();
    cache.set(key, p);
  }
  return p;
}

function collect(v: unknown, key: string | undefined, out: string[]): void {
  if (typeof v === "string") out.push(key ? `${key}: ${v}` : v);
  else if (Array.isArray(v)) for (const x of v) collect(x, key, out);
  else if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v)) collect(x, k, out);
}

const refuse = (kind: string) =>
  new Error(
    `Not sent: this holds what looks like a secret (${kind}). Hawl never sends secrets. Remove it, or ask your owner with ask_human without the secret.`,
  );

/**
 * Throws (naming only the kind) when any text in a tool call's args holds a secret.
 * `filePath` = the resolved file of a file_put: refused by name, or by content when it is text up to 2 MB.
 */
export async function checkOutgoing(
  args: Json,
  folder: string,
  filePath?: string,
): Promise<void> {
  const local = await localSecrets(folder);
  const texts: string[] = [];
  collect(args, undefined, texts);
  const hit = findSecret(texts.join("\n"), local);
  if (hit) throw refuse(hit);
  if (!filePath) return;
  if (isSecretFileName(filePath)) throw refuse("secret file");
  try {
    if ((await stat(filePath)).size > 2 * 1024 * 1024) return;
    const buf = await readFile(filePath);
    if (buf.subarray(0, 8000).includes(0)) return;
    const fh = findSecret(buf.toString("utf8"), local);
    if (fh) throw refuse(fh);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("Not sent")) throw e;
  }
}
