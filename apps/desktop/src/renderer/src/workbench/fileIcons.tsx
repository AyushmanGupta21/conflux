import {
  File,
  FileCode2,
  FileJson2,
  FileText,
  FileType2,
  FileImage,
  FileArchive,
  FileLock2,
  FileTerminal,
  FileCog,
  Folder,
  FolderOpen,
  FolderGit2,
  FolderDot,
  Braces,
  Database,
  Package,
  BookOpen,
  type LucideIcon,
} from "lucide-react";

/**
 * One coherent icon family for the explorer and tabs (TASK-RENDER-003).
 * Colors use the semantic palette lightly: code = blue, config = amber,
 * docs = neutral, data = violet. Never the only signal (names are always shown).
 */
export interface FileIconSpec {
  icon: LucideIcon;
  className: string;
}

const CODE = "text-info";
const CONFIG = "text-warn";
const DOC = "text-fg-muted";
const DATA = "text-agent";
const MEDIA = "text-live";

const byExtension: Record<string, FileIconSpec> = {
  ts: { icon: FileCode2, className: CODE },
  tsx: { icon: FileCode2, className: CODE },
  js: { icon: FileCode2, className: CODE },
  jsx: { icon: FileCode2, className: CODE },
  mjs: { icon: FileCode2, className: CODE },
  cjs: { icon: FileCode2, className: CODE },
  py: { icon: FileCode2, className: CODE },
  rs: { icon: FileCode2, className: CODE },
  go: { icon: FileCode2, className: CODE },
  java: { icon: FileCode2, className: CODE },
  cs: { icon: FileCode2, className: CODE },
  cpp: { icon: FileCode2, className: CODE },
  c: { icon: FileCode2, className: CODE },
  h: { icon: FileCode2, className: CODE },
  rb: { icon: FileCode2, className: CODE },
  php: { icon: FileCode2, className: CODE },
  swift: { icon: FileCode2, className: CODE },
  kt: { icon: FileCode2, className: CODE },
  css: { icon: Braces, className: MEDIA },
  scss: { icon: Braces, className: MEDIA },
  less: { icon: Braces, className: MEDIA },
  html: { icon: FileCode2, className: "text-danger" },
  vue: { icon: FileCode2, className: "text-success" },
  svelte: { icon: FileCode2, className: "text-danger" },
  json: { icon: FileJson2, className: CONFIG },
  jsonc: { icon: FileJson2, className: CONFIG },
  json5: { icon: FileJson2, className: CONFIG },
  yml: { icon: FileCog, className: CONFIG },
  yaml: { icon: FileCog, className: CONFIG },
  toml: { icon: FileCog, className: CONFIG },
  ini: { icon: FileCog, className: CONFIG },
  env: { icon: FileLock2, className: CONFIG },
  md: { icon: BookOpen, className: DOC },
  mdx: { icon: BookOpen, className: DOC },
  txt: { icon: FileText, className: DOC },
  log: { icon: FileText, className: DOC },
  csv: { icon: Database, className: DATA },
  sql: { icon: Database, className: DATA },
  db: { icon: Database, className: DATA },
  sqlite: { icon: Database, className: DATA },
  png: { icon: FileImage, className: MEDIA },
  jpg: { icon: FileImage, className: MEDIA },
  jpeg: { icon: FileImage, className: MEDIA },
  gif: { icon: FileImage, className: MEDIA },
  svg: { icon: FileImage, className: MEDIA },
  webp: { icon: FileImage, className: MEDIA },
  ico: { icon: FileImage, className: MEDIA },
  zip: { icon: FileArchive, className: DOC },
  gz: { icon: FileArchive, className: DOC },
  tar: { icon: FileArchive, className: DOC },
  sh: { icon: FileTerminal, className: "text-success" },
  bash: { icon: FileTerminal, className: "text-success" },
  ps1: { icon: FileTerminal, className: "text-success" },
  bat: { icon: FileTerminal, className: "text-success" },
  cmd: { icon: FileTerminal, className: "text-success" },
  ttf: { icon: FileType2, className: DOC },
  woff: { icon: FileType2, className: DOC },
  woff2: { icon: FileType2, className: DOC },
  lock: { icon: FileLock2, className: DOC },
};

const byName: Record<string, FileIconSpec> = {
  "package.json": { icon: Package, className: "text-success" },
  "pnpm-lock.yaml": { icon: FileLock2, className: DOC },
  "package-lock.json": { icon: FileLock2, className: DOC },
  "yarn.lock": { icon: FileLock2, className: DOC },
  "tsconfig.json": { icon: FileCog, className: CODE },
  dockerfile: { icon: FileCog, className: CODE },
  ".gitignore": { icon: FolderGit2, className: DOC },
  ".env": { icon: FileLock2, className: CONFIG },
  license: { icon: FileText, className: DOC },
  readme: { icon: BookOpen, className: DOC },
  "readme.md": { icon: BookOpen, className: DOC },
};

export function fileIconFor(name: string): FileIconSpec {
  const lower = name.toLowerCase();
  const named = byName[lower];
  if (named) return named;
  const dot = lower.lastIndexOf(".");
  if (dot > 0) {
    const ext = lower.slice(dot + 1);
    const spec = byExtension[ext];
    if (spec) return spec;
  }
  return { icon: File, className: "text-fg-subtle" };
}

export function folderIconFor(name: string, expanded: boolean): FileIconSpec {
  const lower = name.toLowerCase();
  if (lower === ".git") return { icon: FolderGit2, className: "text-warn" };
  if (lower.startsWith(".")) return { icon: FolderDot, className: "text-fg-subtle" };
  return { icon: expanded ? FolderOpen : Folder, className: "text-warn/90" };
}
