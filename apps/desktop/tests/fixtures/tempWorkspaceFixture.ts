import { mkdtemp, rm, writeFile, readFile, stat, readdir, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, relative } from "node:path";

export interface NodeProjectOptions {
  name?: string;
  version?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
}

export class TempWorkspaceFixture {
  public readonly path: string;
  private cleanedUp = false;

  private constructor(dirPath: string) {
    this.path = dirPath;
  }

  public static async create(prefix = "conflux-test-ws-"): Promise<TempWorkspaceFixture> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    return new TempWorkspaceFixture(dir);
  }

  public resolvePath(...segments: string[]): string {
    return join(this.path, ...segments);
  }

  public async writeFile(relativePath: string, content: string): Promise<string> {
    const fullPath = this.resolvePath(relativePath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");
    return fullPath;
  }

  public async readFile(relativePath: string): Promise<string> {
    const fullPath = this.resolvePath(relativePath);
    return readFile(fullPath, "utf8");
  }

  public async exists(relativePath: string): Promise<boolean> {
    try {
      await stat(this.resolvePath(relativePath));
      return true;
    } catch {
      return false;
    }
  }

  public async listFiles(subDir = ""): Promise<string[]> {
    const targetDir = this.resolvePath(subDir);
    const results: string[] = [];

    async function walk(currentDir: string): Promise<void> {
      const entries = await readdir(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        const full = join(currentDir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          results.push(full);
        }
      }
    }

    await walk(targetDir);
    return results.map((f) => relative(this.path, f).replace(/\\/g, "/"));
  }

  public async initNodeProject(options: NodeProjectOptions = {}): Promise<void> {
    const pkg = {
      name: options.name ?? "test-project",
      version: options.version ?? "1.0.0",
      main: "src/index.js",
      scripts: options.scripts ?? { test: "echo test" },
      dependencies: options.dependencies ?? {},
    };

    await this.writeFile("package.json", JSON.stringify(pkg, null, 2));
    await this.writeFile("src/index.js", "console.log('Hello from test project');\n");
    await this.writeFile("README.md", `# ${pkg.name}\n\nGenerated test fixture.\n`);
  }

  public async initMonorepo(apps: string[] = ["web"], packages: string[] = ["utils"]): Promise<void> {
    await this.writeFile(
      "pnpm-workspace.yaml",
      `packages:\n  - "apps/*"\n  - "packages/*"\n`,
    );

    for (const app of apps) {
      await this.writeFile(
        `apps/${app}/package.json`,
        JSON.stringify({ name: `@app/${app}`, version: "0.0.1" }, null, 2),
      );
      await this.writeFile(`apps/${app}/src/main.ts`, `// ${app} entry\n`);
    }

    for (const pkg of packages) {
      await this.writeFile(
        `packages/${pkg}/package.json`,
        JSON.stringify({ name: `@pkg/${pkg}`, version: "0.0.1" }, null, 2),
      );
      await this.writeFile(`packages/${pkg}/src/index.ts`, `export const PKG = "${pkg}";\n`);
    }
  }

  public async cleanup(): Promise<void> {
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    try {
      await rm(this.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch (error) {
      console.warn(`[TempWorkspaceFixture] Cleanup failed for ${this.path}:`, error);
    }
  }
}
