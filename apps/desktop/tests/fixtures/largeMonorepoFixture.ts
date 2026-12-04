/**
 * Large Monorepo Fixture Generator
 * Section 67: LARGE REPOSITORIES — P1 (TASK-LARGEREPO-001)
 *
 * Generates deterministic, multi-package monorepos with configurable scales
 * (e.g. 500 to 50,000+ files) containing apps, packages, nested configs,
 * generated artifacts, and lockfiles for testing and performance benchmarks.
 */

import * as fs from "fs";
import * as path from "path";

export interface MonorepoFixtureOptions {
  totalFiles?: number;
  appsCount?: number;
  packagesCount?: number;
  includeGeneratedFiles?: boolean;
}

export interface MonorepoNode {
  path: string;
  name: string;
  isDirectory: boolean;
  size?: number;
  content?: string;
  children?: MonorepoNode[];
}

export class LargeMonorepoFixture {
  /**
   * Generates an in-memory virtual tree representing a large monorepo.
   */
  public static generateVirtualTree(options?: MonorepoFixtureOptions): {
    root: MonorepoNode;
    allFiles: string[];
    generatedFiles: string[];
    totalCount: number;
  } {
    const totalTarget = options?.totalFiles ?? 1000;
    const appsCount = options?.appsCount ?? 3;
    const packagesCount = options?.packagesCount ?? 6;
    const includeGenerated = options?.includeGeneratedFiles ?? true;

    const allFiles: string[] = [];
    const generatedFiles: string[] = [];

    const root: MonorepoNode = {
      path: "",
      name: "conflux-monorepo",
      isDirectory: true,
      children: [],
    };

    // Root manifests and lockfiles
    const rootItems: Array<{ name: string; isGen?: boolean; content: string }> = [
      { name: "package.json", content: '{\n  "name": "enterprise-monorepo",\n  "private": true\n}' },
      { name: "tsconfig.json", content: '{\n  "compilerOptions": { "strict": true }\n}' },
      { name: "turbo.json", content: '{\n  "$schema": "https://turbo.build/schema.json"\n}' },
      { name: ".gitignore", content: "node_modules\ndist\n.next\n*.map\n" },
    ];

    if (includeGenerated) {
      rootItems.push(
        { name: "pnpm-lock.yaml", isGen: true, content: "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n" },
        { name: "package-lock.json", isGen: true, content: '{\n  "lockfileVersion": 3\n}' },
      );
    }

    for (const item of rootItems) {
      root.children!.push({
        path: item.name,
        name: item.name,
        isDirectory: false,
        size: item.content.length,
        content: item.content,
      });
      allFiles.push(item.name);
      if (item.isGen) generatedFiles.push(item.name);
    }

    // Apps folder
    const appsFolder: MonorepoNode = { path: "apps", name: "apps", isDirectory: true, children: [] };
    root.children!.push(appsFolder);

    // Packages folder
    const packagesFolder: MonorepoNode = { path: "packages", name: "packages", isDirectory: true, children: [] };
    root.children!.push(packagesFolder);

    let createdCount = allFiles.length;
    const numBuckets = Math.max(1, appsCount + packagesCount);
    const filesPerPackage = Math.max(5, Math.ceil((totalTarget - createdCount) / numBuckets));

    // Generate Apps
    for (let a = 1; a <= appsCount; a++) {
      const appName = a === 1 ? "web" : a === 2 ? "desktop" : `service-${a}`;
      const appPath = `apps/${appName}`;
      const appNode: MonorepoNode = { path: appPath, name: appName, isDirectory: true, children: [] };
      appsFolder.children!.push(appNode);

      this.populatePackageContents(appNode, appPath, filesPerPackage, includeGenerated, allFiles, generatedFiles);
      createdCount += filesPerPackage;
    }

    // Generate Packages
    for (let p = 1; p <= packagesCount; p++) {
      const pkgName = p === 1 ? "ui" : p === 2 ? "utils" : p === 3 ? "db" : `lib-${p}`;
      const pkgPath = `packages/${pkgName}`;
      const pkgNode: MonorepoNode = { path: pkgPath, name: pkgName, isDirectory: true, children: [] };
      packagesFolder.children!.push(pkgNode);

      this.populatePackageContents(pkgNode, pkgPath, filesPerPackage, includeGenerated, allFiles, generatedFiles);
      createdCount += filesPerPackage;
    }

    // If still under totalTarget, add extra source files to the first app
    const remainder = totalTarget - allFiles.length;
    if (remainder > 0 && appsFolder.children && appsFolder.children.length > 0) {
      const firstApp = appsFolder.children[0]!;
      const srcNode = firstApp.children?.find((c) => c.name === "src");
      for (let i = 1; i <= remainder; i++) {
        const extraPath = `${firstApp.path}/src/extra_${i}.ts`;
        const extraContent = `export const EXTRA_${i} = ${i};\n`;
        srcNode?.children?.push({
          path: extraPath,
          name: `extra_${i}.ts`,
          isDirectory: false,
          content: extraContent,
        });
        allFiles.push(extraPath);
      }
    }

    return {
      root,
      allFiles,
      generatedFiles,
      totalCount: allFiles.length,
    };
  }

  /**
   * Generates a physical monorepo on disk in a target directory.
   */
  public static async createOnDisk(
    targetDir: string,
    options?: MonorepoFixtureOptions,
  ): Promise<{ fileCount: number; rootDir: string }> {
    const { allFiles, generatedFiles, root } = this.generateVirtualTree(options);

    await fs.promises.mkdir(targetDir, { recursive: true });

    const writeNode = async (node: MonorepoNode, currentDir: string) => {
      const nodePath = path.join(currentDir, node.name);
      if (node.isDirectory) {
        await fs.promises.mkdir(nodePath, { recursive: true });
        if (node.children) {
          for (const child of node.children) {
            await writeNode(child, nodePath);
          }
        }
      } else {
        await fs.promises.writeFile(nodePath, node.content ?? `// Content of ${node.name}\n`, "utf-8");
      }
    };

    if (root.children) {
      for (const child of root.children) {
        await writeNode(child, targetDir);
      }
    }

    return { fileCount: allFiles.length, rootDir: targetDir };
  }

  private static populatePackageContents(
    pkgNode: MonorepoNode,
    pkgPath: string,
    fileCount: number,
    includeGenerated: boolean,
    allFiles: string[],
    generatedFiles: string[],
  ): void {
    const srcNode: MonorepoNode = { path: `${pkgPath}/src`, name: "src", isDirectory: true, children: [] };
    pkgNode.children!.push(srcNode);

    // package.json & tsconfig
    const manifestPath = `${pkgPath}/package.json`;
    pkgNode.children!.push({
      path: manifestPath,
      name: "package.json",
      isDirectory: false,
      content: `{\n  "name": "@conflux/${pkgNode.name}",\n  "version": "1.0.0"\n}`,
    });
    allFiles.push(manifestPath);

    // Generated build artifacts if requested
    if (includeGenerated) {
      const distPath = `${pkgPath}/dist`;
      const distNode: MonorepoNode = { path: distPath, name: "dist", isDirectory: true, children: [] };
      pkgNode.children!.push(distNode);

      const bundleFile = `${distPath}/bundle.min.js`;
      const mapFile = `${distPath}/bundle.js.map`;
      distNode.children!.push({ path: bundleFile, name: "bundle.min.js", isDirectory: false, content: "// minified" });
      distNode.children!.push({ path: mapFile, name: "bundle.js.map", isDirectory: false, content: '{"version":3}' });
      allFiles.push(bundleFile, mapFile);
      generatedFiles.push(bundleFile, mapFile);
    }

    // Source files
    const sourceFilesToCreate = Math.max(1, fileCount - 3);
    for (let i = 1; i <= sourceFilesToCreate; i++) {
      const fileName = `module_${i}.ts`;
      const filePath = `${pkgPath}/src/${fileName}`;
      const content = `/** Module ${i} */\nexport function calc_${i}(x: number): number {\n  return x * ${i};\n}\n`;
      srcNode.children!.push({
        path: filePath,
        name: fileName,
        isDirectory: false,
        size: content.length,
        content,
      });
      allFiles.push(filePath);
    }
  }
}
