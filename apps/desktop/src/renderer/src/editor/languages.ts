/**
 * File languages, without loading Monaco (the status bar reads them too). The ids are Monaco's;
 * keep the list in sync with the basic-language contributions imported in monacoSetup.ts.
 */
const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  md: "markdown",
  markdown: "markdown",
  py: "python",
  yml: "yaml",
  yaml: "yaml",
  sh: "shell",
  bash: "shell",
  sql: "sql",
  xml: "xml",
  rs: "rust",
  go: "go",
  java: "java",
  c: "cpp",
  h: "cpp",
  cpp: "cpp",
  cc: "cpp",
  hpp: "cpp",
  cs: "csharp",
  ps1: "powershell",
  psm1: "powershell",
  dockerfile: "dockerfile",
  ini: "ini",
  toml: "ini",
  env: "ini",
  bat: "bat",
  cmd: "bat",
  rb: "ruby",
  php: "php",
  kt: "kotlin",
  swift: "swift",
  graphql: "graphql",
  gql: "graphql",
  svg: "xml",
};

export function languageForPath(relativePath: string): string {
  const ext = relativePath.split(".").pop()?.toLowerCase() ?? "";
  const name = relativePath.split("/").pop()?.toLowerCase() ?? "";
  if (name === "dockerfile") return "dockerfile";
  return LANGUAGE_BY_EXTENSION[ext] ?? "plaintext";
}

const LANGUAGE_LABEL: Record<string, string> = {
  typescript: "TypeScript",
  javascript: "JavaScript",
  json: "JSON",
  css: "CSS",
  scss: "SCSS",
  less: "Less",
  html: "HTML",
  markdown: "Markdown",
  python: "Python",
  yaml: "YAML",
  shell: "Shell Script",
  sql: "SQL",
  xml: "XML",
  rust: "Rust",
  go: "Go",
  java: "Java",
  cpp: "C++",
  csharp: "C#",
  powershell: "PowerShell",
  dockerfile: "Dockerfile",
  ini: "Ini",
  bat: "Batch",
  ruby: "Ruby",
  php: "PHP",
  kotlin: "Kotlin",
  swift: "Swift",
  graphql: "GraphQL",
  plaintext: "Plain Text",
};

/** The language's display name, as VS Code shows it in the status bar ("TypeScript"). */
export function languageLabel(relativePath: string): string {
  const id = languageForPath(relativePath);
  return LANGUAGE_LABEL[id] ?? id;
}
