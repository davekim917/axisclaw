## The PR description's claims

Before you review the change, list every specific claim the PR description above makes: each thing it says the change
does, blocks, allows, guarantees, fixes, or was tested to do (including passes, failures, skips, and coverage), and
any pasted test output. A general statement of purpose is not a claim unless it is specific enough to be false. The
title is not part of the description.

Then check every finding against that list. When a finding makes a listed behavioral, security, scope, or test-outcome
claim (passes, failures, skips, or coverage) false, it blocks under the review policy's exception for a finding that
contradicts a claim in the PR body, at any severity: quote the claim in the finding's body and mark the finding
blocking. Purely clerical or non-behavioral PR-body inaccuracies on unchanged code (such as off-by-one line-number
citations, stale test totals, or historical phrasing that does not misstate behavior, security, scope, or test
pass/fail/skip/coverage outcomes) do not block: record them as non-blocking P3 notes instead.

Mark a claim contradicted only when the code at head shows it is false: name the file and line that make it false.
A claim you can neither confirm nor refute from the code here, such as test output you cannot rerun, is not
contradicted; if it matters, say so in a non-blocking finding.

## Guards and gates

When the change touches a safety guard (a guard, gate, hook, allowlist or permission check whose job is to refuse an action), compare what the changed code lets through
with what the guard at the base stopped. A change that lets through something the base's guard stopped is a permission
bypass and blocks. A gap the guard already had at the base is recorded, not blocked: tag it `pre-existing` and mark it
non-blocking, unless it also makes a claim in the PR description false: then the claims rule above still blocks it.

## Destructive defects

Checking the description does not replace the review for destructive defects. Report and block every destructive
defect the review policy names, whether or not the description mentions the code it is in.
