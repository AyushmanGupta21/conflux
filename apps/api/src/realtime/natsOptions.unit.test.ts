import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { describeNatsOptions, natsConnectionOptions } from "./natsOptions";

/** NATS client options built from the validated config; secrets never reach loggable output. */
const secret = ["nats", "unit", String(Date.now())].join("-");
const dir = mkdtempSync(join(tmpdir(), "cfx-nats-"));
const ca = join(dir, "ca.pem");
writeFileSync(ca, "placeholder");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("natsConnectionOptions", () => {
  it("passes a plain local URL unchanged (dev: no auth, opportunistic TLS)", () => {
    const options = natsConnectionOptions({ NATS_URL: "nats://127.0.0.1:4222" });
    expect(options).toEqual({ servers: ["nats://127.0.0.1:4222"], name: "conflux-api" });
    expect(describeNatsOptions(options)).toEqual({ servers: ["nats://127.0.0.1:4222"], auth: "none", tls: "opportunistic" });
  });

  it("splits server lists and passes user/password", () => {
    const options = natsConnectionOptions({ NATS_URL: "nats://a:4222, nats://b:4222", NATS_USER: "conflux-api", NATS_PASSWORD: secret });
    expect(options).toMatchObject({ servers: ["nats://a:4222", "nats://b:4222"], user: "conflux-api", pass: secret });
    expect(options.tls).toBeUndefined();
  });

  it("requires TLS for tls:// servers or a configured CA, and passes the files", () => {
    expect(natsConnectionOptions({ NATS_URL: "tls://nats:4222", NATS_TOKEN: secret })).toMatchObject({ token: secret, tls: {} });
    expect(natsConnectionOptions({ NATS_URL: "nats://nats:4222", NATS_TLS_CA: ca }).tls).toEqual({ caFile: ca });
  });

  it("fails start-up on an unreadable TLS file, naming the variable only", () => {
    expect(() => natsConnectionOptions({ NATS_URL: "tls://nats:4222", NATS_TLS_CA: join(dir, "missing.pem") })).toThrow(/^NATS_TLS_CA: file is not readable$/);
  });

  it("describes auth mode and TLS without credentials", () => {
    const options = natsConnectionOptions({ NATS_URL: "tls://nats:4222", NATS_USER: "conflux-api", NATS_PASSWORD: secret, NATS_TLS_CA: ca });
    const described = describeNatsOptions(options);
    expect(described).toEqual({ servers: ["tls://nats:4222"], auth: "user_password", tls: "required" });
    expect(JSON.stringify(described)).not.toContain(secret);
    expect(describeNatsOptions(natsConnectionOptions({ NATS_URL: "nats://n:4222", NATS_TOKEN: secret }))).toMatchObject({ auth: "token" });
  });
});
