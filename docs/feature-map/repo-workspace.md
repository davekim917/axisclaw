---
feature: repo-workspace
rank: 5
mcp_tools: [clone_repo, create_worktree, git_commit, git_push, open_pr]
skills: [pr-review-loop]
---

# Repository workspace

**Triggered by:** a request in chat to work on a repository: the agent clones it, opens a worktree, commits, pushes and opens a PR through the repository tools.

**Success looks like:** the worktree appears under `/workspace/worktrees/`, commits land on the agent's branch, and a PR link is posted in the thread.

**Observe it:**
- `messages_out`: `kind = 'system'`, `action = 'repository_checkout'`, `'repository_refresh'` or `'repository_publish'`.
- `repo_operations` and `repo_operation_attempts` (central): the host's repository operations and their attempts.

**Verify:** not covered by the probe; a test group has no repository grants by design.
