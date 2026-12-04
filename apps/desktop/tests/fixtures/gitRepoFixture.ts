import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { TempWorkspaceFixture } from "./tempWorkspaceFixture";

const execFileAsync = promisify(execFile);

export interface GitCommitRecord {
  hash: string;
  message: string;
  author: string;
  date: string;
}

export class GitRepoFixture {
  public readonly workspace: TempWorkspaceFixture;
  public get path(): string {
    return this.workspace.path;
  }

  private constructor(workspace: TempWorkspaceFixture) {
    this.workspace = workspace;
  }

  public static async create(prefix = "conflux-test-git-"): Promise<GitRepoFixture> {
    const workspace = await TempWorkspaceFixture.create(prefix);
    const fixture = new GitRepoFixture(workspace);
    await fixture.init();
    return fixture;
  }

  public async execGit(args: string[]): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync("git", args, { cwd: this.path });
  }

  public async init(defaultBranch = "main"): Promise<void> {
    await this.execGit(["init", "-b", defaultBranch]);
    await this.execGit(["config", "user.name", "Conflux Test"]);
    await this.execGit(["config", "user.email", "test@conflux.dev"]);
    await this.execGit(["config", "commit.gpgsign", "false"]);

    // Create initial commit
    await this.workspace.writeFile(".gitkeep", "");
    await this.execGit(["add", ".gitkeep"]);
    await this.execGit(["commit", "-m", "Initial commit"]);
  }

  public async commit(
    message: string,
    files?: Record<string, string>,
  ): Promise<string> {
    if (files) {
      for (const [relativePath, content] of Object.entries(files)) {
        await this.workspace.writeFile(relativePath, content);
      }
    }
    await this.execGit(["add", "-A"]);
    await this.execGit(["commit", "-m", message]);

    const { stdout } = await this.execGit(["rev-parse", "HEAD"]);
    return stdout.trim();
  }

  public async createBranch(branchName: string): Promise<void> {
    await this.execGit(["branch", branchName]);
  }

  public async checkout(branchName: string, create = false): Promise<void> {
    const args = create ? ["checkout", "-b", branchName] : ["checkout", branchName];
    await this.execGit(args);
  }

  public async getCurrentBranch(): Promise<string> {
    const { stdout } = await this.execGit(["rev-parse", "--abbrev-ref", "HEAD"]);
    return stdout.trim();
  }

  public async getLog(maxCount = 10): Promise<GitCommitRecord[]> {
    const format = "%H%x00%s%x00%an%x00%ad";
    const { stdout } = await this.execGit([
      "log",
      `--max-count=${maxCount}`,
      `--format=${format}`,
    ]);

    if (!stdout.trim()) return [];

    return stdout
      .trim()
      .split("\n")
      .map((line) => {
        const [hash, message, author, date] = line.split("\0");
        return {
          hash: hash ?? "",
          message: message ?? "",
          author: author ?? "",
          date: date ?? "",
        };
      });
  }

  public async createConflict(
    baseBranch: string,
    featureBranch: string,
    filePath: string,
    baseContent: string,
    featureContent: string,
  ): Promise<void> {
    // 1. Commit common ancestor on baseBranch
    await this.checkout(baseBranch);
    await this.commit(`Add initial ${filePath}`, { [filePath]: "Initial baseline content\n" });

    // 2. Create featureBranch and commit divergent content
    await this.checkout(featureBranch, true);
    await this.commit(`Divergent change on ${featureBranch}`, { [filePath]: featureContent });

    // 3. Switch back to baseBranch and commit divergent change from common ancestor
    await this.checkout(baseBranch);
    await this.commit(`Divergent change on ${baseBranch}`, { [filePath]: baseContent });

    // 4. Attempt merge to produce conflict markers
    try {
      await this.execGit(["merge", "--no-ff", featureBranch]);
    } catch {
      // Merge conflict expected!
    }
  }

  public async cleanup(): Promise<void> {
    await this.workspace.cleanup();
  }
}
