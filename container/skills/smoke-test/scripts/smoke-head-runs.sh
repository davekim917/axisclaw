# The CI runs that judge one commit, for both gates: every page of GitHub's
# list, less the runs GitHub books on the default branch's head for other work.
# Prints [{headSha,status,conclusion,workflowName}]; fails when it can't read them.
head_runs() {  # <owner/repo> <sha>
  local pages
  pages="$(timeout 10 gh api "repos/$1/actions/runs?head_sha=$2&per_page=100" --jq '[.workflow_runs[]
    | select(.event | IN("workflow_run","status","issue_comment","schedule") | not)
    | {headSha: .head_sha, status, conclusion, workflowName: .name}]' --paginate 2>/dev/null)" || return 1
  jq -cs 'if length > 0 and all(.[]; type == "array") then add else error("no run list") end' <<<"$pages" 2>/dev/null
}
