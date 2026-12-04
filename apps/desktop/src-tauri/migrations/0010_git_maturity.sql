CREATE TABLE git_pull_requests (
        pr_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        number INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        source_branch TEXT NOT NULL,
        target_branch TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        is_draft INTEGER NOT NULL DEFAULT 0,
        author_type TEXT NOT NULL,
        author_id TEXT NOT NULL,
        task_id TEXT,
        run_id TEXT,
        merge_commit_sha TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        closed_at INTEGER,
        merged_at INTEGER
      );

      CREATE TABLE git_review_comments (
        comment_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        pr_id TEXT REFERENCES git_pull_requests(pr_id),
        commit_sha TEXT,
        file_path TEXT NOT NULL,
        line_number INTEGER,
        author_type TEXT NOT NULL,
        author_id TEXT NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE git_checks (
        check_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        commit_sha TEXT NOT NULL,
        pr_id TEXT REFERENCES git_pull_requests(pr_id),
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        conclusion TEXT,
        details_url TEXT,
        duration_ms INTEGER,
        verification_evidence_id TEXT,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE TABLE git_branch_protections (
        rule_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        branch_pattern TEXT NOT NULL,
        require_pull_request INTEGER NOT NULL DEFAULT 1,
        require_approvals INTEGER NOT NULL DEFAULT 1,
        require_passing_checks INTEGER NOT NULL DEFAULT 1,
        block_force_push INTEGER NOT NULL DEFAULT 1,
        enforce_admins INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE git_push_approvals (
        push_approval_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id),
        branch TEXT NOT NULL,
        remote TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        requester_id TEXT NOT NULL,
        requester_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        approver_id TEXT,
        notes TEXT,
        requested_at INTEGER NOT NULL,
        decided_at INTEGER
      );

      CREATE INDEX idx_git_prs_workspace ON git_pull_requests(workspace_id);
      CREATE INDEX idx_git_prs_status ON git_pull_requests(status);
      CREATE INDEX idx_git_prs_branches ON git_pull_requests(source_branch, target_branch);
      CREATE INDEX idx_git_comments_workspace ON git_review_comments(workspace_id);
      CREATE INDEX idx_git_comments_pr ON git_review_comments(pr_id);
      CREATE INDEX idx_git_comments_commit ON git_review_comments(commit_sha);
      CREATE INDEX idx_git_checks_workspace ON git_checks(workspace_id);
      CREATE INDEX idx_git_checks_commit ON git_checks(commit_sha);
      CREATE INDEX idx_git_checks_pr ON git_checks(pr_id);
      CREATE INDEX idx_git_protection_workspace ON git_branch_protections(workspace_id);
      CREATE INDEX idx_git_push_approvals_workspace ON git_push_approvals(workspace_id);
      CREATE INDEX idx_git_push_approvals_status ON git_push_approvals(status);
