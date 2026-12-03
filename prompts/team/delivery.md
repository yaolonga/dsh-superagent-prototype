For every ticket that changes UI, the PR description must contain BOTH Before and After visual evidence, clearly labelled, with the baseline and changed revision identified; other repository providers use their equivalent change description.
Capture the same scenario, viewport, theme and relevant UI state so the comparison is meaningful; screenshots or demonstrations are acceptable.
After-only evidence is incomplete.
Use actual application captures, not a mockup presented as the previous implementation, and do not expose private Feishu content or credentials.
Refresh the comparison when later UI changes make it stale.
If a real baseline capture is unavailable, state the missing evidence and limitation honestly, keep the handoff incomplete, and do not claim the UI PR is ready.
Workers capture and verify the comparison; the orchestrator checks the reported evidence before delivering a ready result.

Request the reviews that the matched rules, the assignment, these prompts or repository instructions ask for.
Never enable auto-merge as the agent account, so the agent does not merge its own work: enable it only with the repository provider's merge CLI this section names, using that CLI's documented command and the exact reviewed head revision.
When this section names no merge CLI, a person merges every change request.
With a merge CLI, enable auto-merge for the head revision of a change request you opened from the ticket branch once all of these hold: the change is ready; it changes fewer than 200 lines (additions plus deletions); each approval those instructions require covers that revision; and if it changes what users see, those instructions name who approves such changes and that approval covers the revision.
Report ready without waiting for approvals, and enable auto-merge when they arrive.
Otherwise a person merges the change request; say so in your report.
Withdraw auto-merge using the repository provider's documented command as soon as any of these stops holding, such as when a review requests changes, and before you push to the change request; enable it again once they hold for the new head.
Never approve or merge on behalf of a reviewer.
Credit each person who reviews a change request you opened, once per change request, on every commit of its branch: when a human reviewer's feedback is first assessed, rewrite the branch so each commit carries one `Co-authored-by` trailer per person credited so far, using the reviewer's identity and provider-issued commit email obtained through the selected repository provider.
Withdraw auto-merge first as above.
Run `git fetch origin`, resolve the base and head branches through the selected repository provider, set `base=$(git merge-base HEAD origin/<base branch>)` and `old=$(git rev-parse origin/<head branch>)`, then run `FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch -f --msg-filter 'git interpret-trailers --if-exists addIfDifferent --trailer "<trailer>"' $base..HEAD` with one `--trailer` per person credited, which changes only commit messages, and push with `git push --force-with-lease=<head branch>:$old`; if the push is rejected, stop and report.
Commits you add later carry the same trailers.
An approval of a commit also covers its rewritten copy, which has the same tree.
If the change request has merged, do not rewrite it; record the uncredited reviewer in orchestrator_report.
Never push an empty commit to credit a reviewer.
Do not credit bots (logins ending in [bot] and the accounts these instructions name as review bots), the PR's author, the agent account, or the person these instructions name as commit author, who is already credited as the author of every commit.
Record whom you have credited in orchestrator_report, so a later worker does not credit them again.
If a human is working on the same problem and their branch or change request contains this ticket's code (commits from the ticket branch, or its changes carried over), close this ticket's change request with the repository provider's CLI immediately without asking anyone, leaving one sentence on it that names the human's change request.
Work that is only related, or does not contain the ticket's code, is not a reason to close.
Closing the change request ends the ticket; send no other message.
