import { accessSync, constants } from "node:fs";
import type { ConnectionOptions } from "nats";
import { parseNatsServers, type ServerConfig } from "@conflux/config";

type NatsConfig = Pick<
  ServerConfig,
  "NATS_URL" | "NATS_USER" | "NATS_PASSWORD" | "NATS_TOKEN" | "NATS_TLS_CA" | "NATS_TLS_CERT" | "NATS_TLS_KEY"
>;

/**
 * NATS client options from the validated config (production rules live in @conflux/config).
 * TLS is required when any server is `tls://` or a CA/client certificate is configured; nats.js
 * ignores the URL scheme itself, so the `tls` object is what makes it refuse a plaintext server.
 * TLS files are checked here so a typo fails start-up instead of every reconnect attempt.
 */
export function natsConnectionOptions(config: NatsConfig, name = "conflux-api"): ConnectionOptions {
  const servers = parseNatsServers(config.NATS_URL).flatMap((s) => (s ? [s.url] : []));
  const options: ConnectionOptions = { servers, name };
  if (config.NATS_USER && config.NATS_PASSWORD) {
    options.user = config.NATS_USER;
    options.pass = config.NATS_PASSWORD;
  } else if (config.NATS_TOKEN) {
    options.token = config.NATS_TOKEN;
  }
  const wantsTls =
    parseNatsServers(config.NATS_URL).some((s) => s?.scheme === "tls") || Boolean(config.NATS_TLS_CA || config.NATS_TLS_CERT);
  if (wantsTls) {
    const files: Array<[string, string | undefined]> = [
      ["NATS_TLS_CA", config.NATS_TLS_CA],
      ["NATS_TLS_CERT", config.NATS_TLS_CERT],
      ["NATS_TLS_KEY", config.NATS_TLS_KEY],
    ];
    for (const [variable, path] of files) {
      if (!path) continue;
      try {
        accessSync(path, constants.R_OK);
      } catch {
        throw new Error(`${variable}: file is not readable`);
      }
    }
    options.tls = {
      ...(config.NATS_TLS_CA ? { caFile: config.NATS_TLS_CA } : {}),
      ...(config.NATS_TLS_CERT ? { certFile: config.NATS_TLS_CERT } : {}),
      ...(config.NATS_TLS_KEY ? { keyFile: config.NATS_TLS_KEY } : {}),
    };
  }
  return options;
}

/** What may be logged about the NATS client: servers, auth mode and TLS, never secrets. */
export function describeNatsOptions(options: ConnectionOptions): Record<string, unknown> {
  return {
    servers: options.servers,
    auth: options.user ? "user_password" : options.token ? "token" : options.tls && "certFile" in options.tls ? "tls_client_cert" : "none",
    tls: options.tls ? (options.tls.certFile ? "mutual" : "required") : "opportunistic",
  };
}
