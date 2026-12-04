import { describe, expect, it } from "vitest";
import { changesetPathProblem, isExecSensitive, isSensitiveFileName, secretKind } from "./changesets";

describe("changeset paths", () => {
  it("accepts ordinary project files", () => {
    for (const p of ["src/app.ts", "README.md", "docs/a b/c.md", ".gitignore", ".github-notes.md", "src/.gitkeep", "my.git/x", "src/config.ts"]) {
      expect(changesetPathProblem(p), p).toBeNull();
    }
  });

  it("refuses .git, .conflux and their short names at any depth, in any case", () => {
    for (const p of [".git/config", ".GIT/hooks/pre-commit", "sub/.git/config", ".conflux/state.json", "a/.Conflux/x", "GIT~1/config", "CONFLU~1/x"]) {
      expect(changesetPathProblem(p), p).not.toBeNull();
    }
  });

  it("refuses ':', Windows reserved names, trailing dots and spaces, control and invalid characters", () => {
    for (const p of [
      "C:foo.ts",
      "src/a.ts:stream",
      "src/CON",
      "src/con.ts",
      "nul",
      "lpt1.txt",
      "COM9/x.ts",
      "src/a.",
      "src/dir./a.ts",
      "src/dir /a.ts",
      "src/a\u0001.ts",
      "src/a?.ts",
      "src/a*.ts",
      'src/"a".ts',
      "src/a|b.ts",
    ]) {
      expect(changesetPathProblem(p), JSON.stringify(p)).not.toBeNull();
    }
  });

  it("recognises sensitive file names (the device's own rule)", () => {
    for (const p of [".env", "app/.env.local", "id_rsa", "keys/server.pem", "tls.key", "credentials.json", "config/secrets.yaml", "secret"]) {
      expect(isSensitiveFileName(p), p).toBe(true);
    }
    for (const p of ["src/env.ts", "src/keyboard.ts", "docs/credentials-guide.md", "secretary.ts"]) {
      expect(isSensitiveFileName(p), p).toBe(false);
    }
  });
});

describe("exec_sensitive", () => {
  it("flags files that can run code on the receiving device", () => {
    for (const p of [
      ".vscode/tasks.json",
      ".vscode/settings.json",
      "packages/web/.vscode/launch.json",
      ".github/workflows/ci.yml",
      ".husky/pre-commit",
      ".devcontainer/devcontainer.json",
      "package.json",
      "apps/api/package.json",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "Cargo.lock",
      "Makefile",
      "GNUmakefile",
      "Dockerfile",
      "docker/Dockerfile.dev",
      "api.dockerfile",
      "build.rs",
      "crates/x/build.rs",
      "scripts/setup.sh",
      "scripts/install.PS1",
      "run.bat",
      "tools/go.cmd",
      "vite.config.ts",
      "eslint.config.js",
      "apps/web/tailwind.config.cjs",
      "PACKAGE.JSON",
    ]) {
      expect(isExecSensitive(p), p).toBe(true);
    }
  });

  it("leaves ordinary source and docs alone", () => {
    for (const p of ["src/app.ts", "src/config.ts", "src/config/index.ts", "docs/build.md", "src/package.ts", "src/shell.ts", "README.md", "vscode.ts", "src/makefile.ts"]) {
      expect(isExecSensitive(p), p).toBe(false);
    }
  });
});

describe("secrets in content", () => {
  it("names the kind of credential, never the value", () => {
    // Built at runtime so the repository secret scanner never sees a token-shaped literal.
    const aws = "AKIA" + "Q".repeat(16);
    const key = "-----BEGIN " + "RSA PRIVATE KEY-----";
    const gh = "ghp_" + "a1".repeat(18);
    expect(secretKind(`const k = "${aws}";`)).toBe("AWS access key");
    expect(secretKind(`${key}\nMIIE...`)).toBe("private key");
    expect(secretKind(`token: ${gh}`)).toBe("GitHub token");
    expect(secretKind("export const answer = 42;")).toBeNull();
  });
});
