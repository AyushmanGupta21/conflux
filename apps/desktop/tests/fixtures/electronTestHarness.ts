import type { Page } from "@playwright/test";
import { launchApp, createTempUserDataDir, type LaunchedApp, type TauriApp } from "../helpers/launchApp";

export interface ElectronHarnessOptions {
  extraArgs?: string[];
  userDataDir?: string;
  env?: Record<string, string>;
  waitForSelector?: string;
  timeoutMs?: number;
}

export class ElectronTestHarness {
  public readonly app: TauriApp;
  public readonly page: Page;
  public readonly userDataDir: string;
  private launchedApp: LaunchedApp;
  private consoleLogs: string[] = [];
  private pageErrors: Error[] = [];

  private constructor(launchedApp: LaunchedApp, page: Page) {
    this.launchedApp = launchedApp;
    this.app = launchedApp.app;
    this.page = page;
    this.userDataDir = launchedApp.userDataDir;

    this.page.on("console", (msg) => {
      this.consoleLogs.push(`[${msg.type()}] ${msg.text()}`);
    });

    this.page.on("pageerror", (err) => {
      this.pageErrors.push(err);
    });
  }

  public static async launch(options: ElectronHarnessOptions = {}): Promise<ElectronTestHarness> {
    const userDataDir = options.userDataDir ?? (await createTempUserDataDir());
    const launched = await launchApp(options.extraArgs, userDataDir, {
      CONFLUX_ENV: "test",
      ...options.env,
    });

    const page = await launched.app.firstWindow();
    await page.waitForLoadState("domcontentloaded");

    const selector = options.waitForSelector ?? '[data-testid="workspace-header"]';
    if (selector) {
      await page.waitForSelector(selector, { timeout: options.timeoutMs ?? 15_000 });
    }

    return new ElectronTestHarness(launched, page);
  }

  public getConsoleLogs(): readonly string[] {
    return [...this.consoleLogs];
  }

  public getPageErrors(): readonly Error[] {
    return [...this.pageErrors];
  }

  public async evaluateInRenderer<T, R>(fn: (args: T) => R | Promise<R>, args?: T): Promise<R> {
    return this.page.evaluate(fn, args as any);
  }

  public async captureScreenshot(filePath: string): Promise<Buffer> {
    return this.page.screenshot({ path: filePath, fullPage: true });
  }

  public async close(): Promise<void> {
    await this.launchedApp.close();
  }
}
