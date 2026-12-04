//! Generated/artifact file filter (port of `workspace/generatedFileFilter.ts`).
//! Keeps build output, lockfiles, source maps and minified bundles out of the search index.
//! (`.confluxignore` patterns are applied by the index walker as a custom ignore file.)

pub const ARTIFACT_DIRS: [&str; 15] = [
    "node_modules",
    "dist",
    "build",
    "out",
    ".next",
    ".turbo",
    ".cache",
    "coverage",
    ".git",
    ".conflux",
    ".nuxt",
    ".output",
    "target",
    "bin",
    "obj",
];

const LOCKFILES: [&str; 8] =
    ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lockb", "composer.lock", "Cargo.lock", "Gemfile.lock", "poetry.lock"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Category {
    Lockfile,
    Minified,
    Sourcemap,
    BuildArtifact,
}

pub fn is_artifact_dir(name: &str) -> bool {
    ARTIFACT_DIRS.contains(&name)
}

/// Why `path` (workspace-relative, either separator) should not be indexed, if it shouldn't.
pub fn evaluate(path: &str) -> Option<Category> {
    let normalized = path.replace('\\', "/");
    let segments: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty()).collect();
    let (file_name, dirs) = segments.split_last()?;
    if dirs.iter().any(|d| is_artifact_dir(d)) {
        return Some(Category::BuildArtifact);
    }
    if LOCKFILES.contains(file_name) {
        return Some(Category::Lockfile);
    }
    if file_name.ends_with(".map") {
        return Some(Category::Sourcemap);
    }
    if [".min.js", ".min.css", ".bundle.js", ".chunk.js"].iter().any(|s| file_name.ends_with(s)) {
        return Some(Category::Minified);
    }
    None
}

pub fn should_ignore(path: &str) -> bool {
    evaluate(path).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_generated_files() {
        assert_eq!(evaluate("packages/a/dist/index.js"), Some(Category::BuildArtifact));
        assert_eq!(evaluate("node_modules\\x\\y.js"), Some(Category::BuildArtifact));
        assert_eq!(evaluate("pnpm-lock.yaml"), Some(Category::Lockfile));
        assert_eq!(evaluate("app/Cargo.lock"), Some(Category::Lockfile));
        assert_eq!(evaluate("web/app.js.map"), Some(Category::Sourcemap));
        assert_eq!(evaluate("vendor/jquery.min.js"), Some(Category::Minified));
        assert_eq!(evaluate("static/main.chunk.js"), Some(Category::Minified));
        // Only directory segments count as artifact dirs; a file named "build" is fine.
        assert_eq!(evaluate("scripts/build"), None);
        assert_eq!(evaluate("src/index.ts"), None);
        assert_eq!(evaluate(""), None);
    }
}
