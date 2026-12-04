import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface MockRepository {
  id: number;
  name: string;
  fullName: string;
  defaultBranch: string;
  private: boolean;
  branches: string[];
}

export interface FakeGitServerOptions {
  repositories?: MockRepository[];
  validTokens?: string[];
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
}

export class FakeGitProviderServer {
  private server: Server | null = null;
  private port = 0;
  private repositories: Map<string, MockRepository> = new Map();
  private validTokens: Set<string> = new Set();
  private requests: RecordedRequest[] = [];

  constructor(options: FakeGitServerOptions = {}) {
    const defaultRepos: MockRepository[] = options.repositories ?? [
      {
        id: 101,
        name: "conflux-core",
        fullName: "conflux-org/conflux-core",
        defaultBranch: "main",
        private: false,
        branches: ["main", "feature/multiplayer", "fix/reconnect"],
      },
      {
        id: 102,
        name: "conflux-cloud",
        fullName: "conflux-org/conflux-cloud",
        defaultBranch: "main",
        private: true,
        branches: ["main", "staging"],
      },
    ];

    for (const repo of defaultRepos) {
      this.repositories.set(repo.fullName.toLowerCase(), repo);
    }

    if (options.validTokens) {
      for (const token of options.validTokens) {
        this.validTokens.add(token);
      }
    } else {
      this.validTokens.add("ghp_valid_test_token");
      this.validTokens.add("glpat_valid_test_token");
    }
  }

  public async start(): Promise<string> {
    return new Promise((resolve, reject) => {
      this.server = createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(err) }));
        });
      });

      this.server.listen(0, "127.0.0.1", () => {
        const address = this.server?.address() as AddressInfo;
        this.port = address.port;
        resolve(this.getBaseUrl());
      });

      this.server.on("error", reject);
    });
  }

  public getBaseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  public getRequests(): readonly RecordedRequest[] {
    return [...this.requests];
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const method = req.method?.toUpperCase() ?? "GET";

    let bodyData = "";
    req.on("data", (chunk) => {
      bodyData += chunk;
    });

    await new Promise((resolve) => req.on("end", resolve));

    let parsedBody: unknown = undefined;
    if (bodyData) {
      try {
        parsedBody = JSON.parse(bodyData);
      } catch {
        parsedBody = bodyData;
      }
    }

    this.requests.push({
      method,
      url: req.url ?? "/",
      headers: req.headers,
      body: parsedBody,
    });

    res.setHeader("Content-Type", "application/json");

    // Token check helper
    const authHeader = req.headers["authorization"] ?? "";
    const isAuthorized =
      this.validTokens.size === 0 ||
      Array.from(this.validTokens).some((t) => authHeader.includes(t));

    // GitHub Endpoints
    if (url.pathname === "/api/v3/user" || url.pathname === "/user") {
      if (!isAuthorized) {
        res.statusCode = 401;
        res.end(JSON.stringify({ message: "Bad credentials" }));
        return;
      }
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          login: "octocat",
          id: 1,
          name: "The Octocat",
          email: "octocat@github.com",
        }),
      );
      return;
    }

    if (url.pathname === "/api/v3/user/repos" || url.pathname === "/user/repos") {
      if (!isAuthorized) {
        res.statusCode = 401;
        res.end(JSON.stringify({ message: "Bad credentials" }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify(Array.from(this.repositories.values())));
      return;
    }

    // Single repo or branches
    const repoMatch = url.pathname.match(/^\/(api\/v3\/)?repos\/([^/]+)\/([^/]+)(\/(.+))?$/);
    if (repoMatch) {
      const owner = repoMatch[2];
      const repoName = repoMatch[3];
      const subpath = repoMatch[5];
      const fullName = `${owner}/${repoName}`.toLowerCase();
      const repo = this.repositories.get(fullName);

      if (!repo) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }

      if (subpath === "branches") {
        res.statusCode = 200;
        res.end(
          JSON.stringify(
            repo.branches.map((b) => ({
              name: b,
              commit: { sha: "6148acfb6889b703" },
            })),
          ),
        );
        return;
      }

      if (subpath === "pulls") {
        if (method === "POST") {
          res.statusCode = 201;
          res.end(
            JSON.stringify({
              id: 1,
              number: 42,
              title: (parsedBody as any)?.title ?? "Test PR",
              state: "open",
              html_url: `https://github.com/${fullName}/pull/42`,
            }),
          );
          return;
        }

        res.statusCode = 200;
        res.end(
          JSON.stringify([
            {
              id: 1,
              number: 42,
              title: "feat: add multiplayer cursor layer",
              state: "open",
            },
          ]),
        );
        return;
      }

      res.statusCode = 200;
      res.end(JSON.stringify(repo));
      return;
    }

    // GitLab Endpoints
    if (url.pathname === "/api/v4/user") {
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          id: 1,
          username: "gitlab-user",
          name: "GitLab User",
        }),
      );
      return;
    }

    if (url.pathname === "/api/v4/projects") {
      res.statusCode = 200;
      res.end(
        JSON.stringify(
          Array.from(this.repositories.values()).map((r) => ({
            id: r.id,
            name: r.name,
            path_with_namespace: r.fullName,
            default_branch: r.defaultBranch,
          })),
        ),
      );
      return;
    }

    // Fallback 404
    res.statusCode = 404;
    res.end(JSON.stringify({ message: "Endpoint not found" }));
  }

  public async stop(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => {
        this.server = null;
        resolve();
      });
    });
  }
}
