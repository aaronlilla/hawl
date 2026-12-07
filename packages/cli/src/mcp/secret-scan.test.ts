import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkOutgoing,
  findSecret,
  isSecretFileName,
  localSecrets,
} from "./secret-scan.ts";

// Built from pieces so no real-looking key sits in the repo.
const r = (c: string, n: number) => c.repeat(n);
const alnum = "aB3dE5gH7jK9mN2pQ4sT6vW8yZ1cF";

test("known formats are refused", () => {
  const hits: [string, string][] = [
    ["private key", `-----BEGIN ${"RSA "}PRIVATE KEY-----\nabc`],
    ["private key", `-----BEGIN ${"OPENSSH "}PRIVATE KEY-----`],
    ["AWS key", `id ${"AKIA"}${r("Q7", 8)}`],
    ["AWS key", `aws_secret_access_key = ${alnum}${alnum}`],
    ["GitHub token", `${"ghp"}_${alnum}${alnum}`],
    ["GitHub token", `${"github_pat"}_${alnum}${alnum}`],
    ["API key", `${"sk"}-${"ant"}-api03-${alnum}`],
    ["API key", `${"sk"}-proj-${alnum}9`],
    ["Stripe key", `${"sk"}_${"live"}_${alnum}`],
    ["Slack token", `${"xoxb"}-1234567890-${alnum}`],
    ["npm token", `//registry.npmjs.org/:_authToken=${alnum}`],
    [
      "token (JWT)",
      `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${alnum}`,
    ],
  ];
  for (const [kind, t] of hits)
    assert.equal(findSecret(t), kind, t.slice(0, 30));
});

test("pasted env and config secrets are refused", () => {
  for (const t of [
    "DB_PASSWORD=s3cr3tValue99",
    "API_KEY: 9f8e7d6c5b4a",
    '"client_secret": "Zx81kqLm0pQw"',
    "authToken = abcd1234efgh",
    "postgres://admin:Hunter2xyz@db.internal:5432/app",
  ])
    assert.ok(findSecret(t), t);
});

test("normal work passes", () => {
  for (const t of [
    "I rotated the token and reset the password; the API key is in the vault.",
    "const key = process.env.API_KEY;",
    "apiKey: process.env.API_KEY,",
    "const token = getToken();",
    "password: string;",
    "API_KEY=your-api-key-here",
    "DB_PASSWORD=changeme\nSECRET_KEY=<secret>\nTOKEN=${TOKEN}",
    "STRIPE_KEY=xxxxxxxxxxxx",
    "postgres://user:pass@localhost:5432/test",
    `AWS example ${"AKIA"}IOSFODNN7EXAMPLE`,
    `${"sk"}_${"test"}_xxxxxxxxxxxxxxxx`,
    "author: Jonathan Smith, token: expired",
    "risk-assessment-framework-document-final",
  ])
    assert.equal(findSecret(t), null, t);
});

test("secret file names", () => {
  for (const n of [
    ".env",
    ".env.local",
    "id_rsa",
    "id_ed25519.pub",
    "a/b/server.pem",
    "x.key",
    "credentials",
    ".npmrc",
    ".netrc",
  ])
    assert.ok(isSecretFileName(n), n);
  for (const n of [".env.example", "readme.md", "keys.ts", "src/env.ts"])
    assert.ok(!isSecretFileName(n), n);
});

test("values from this PC's secret files are refused, and checkOutgoing covers args and files", async () => {
  const home = await mkdtemp(join(tmpdir(), "hawl-sec-home-"));
  const folder = await mkdtemp(join(tmpdir(), "hawl-sec-folder-"));
  await mkdir(join(home, ".ssh"));
  await writeFile(
    join(home, ".ssh", "id_rsa"),
    `-----BEGIN ${"OPENSSH "}PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU\n-----END-----\n`,
  );
  await writeFile(join(folder, ".env"), "PORT=3000\nFOO=plainlongvalue77\n");
  const local = await localSecrets(folder, home);
  assert.ok(local.includes("plainlongvalue77"));
  assert.ok(local.includes("b3BlbnNzaC1rZXktdjEAAAAABG5vbmU"));
  assert.ok(!local.includes("3000"));
  assert.equal(
    findSecret("the value is plainlongvalue77 ok", local),
    "value from your secret files",
  );
  assert.equal(findSecret("port is 3000", local), null);

  // checkOutgoing reads the real home; the folder .env is enough to exercise args here.
  await assert.rejects(
    checkOutgoing({ text: "see plainlongvalue77" }, folder),
    (e: Error) =>
      e.message.startsWith("Not sent:") &&
      !e.message.includes("plainlongvalue77"),
  );
  await checkOutgoing(
    { text: "hello team", evidence: { files: ["fil_1"] } },
    folder,
  );

  await writeFile(join(folder, "notes.txt"), "DB_PASSWORD=s3cr3tValue99\n");
  await writeFile(
    join(folder, "ok.txt"),
    "just notes about the password flow\n",
  );
  await writeFile(join(folder, "id_rsa"), "anything");
  await assert.rejects(
    checkOutgoing({}, folder, join(folder, "notes.txt")),
    /Not sent/,
  );
  await assert.rejects(
    checkOutgoing({}, folder, join(folder, "id_rsa")),
    /secret file/,
  );
  await checkOutgoing({}, folder, join(folder, "ok.txt"));
});
