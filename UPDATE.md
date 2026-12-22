# Update from main (the Maintainer's job)

`main` on GitHub is the shared Workstation. You (this user) work on your own branch, `u/<github-login>`, so main has
things you don't and you have things main doesn't. The server types "Update from main: follow UPDATE.md" when the user
clicks Update and both sides have commits. Your job: bring main's new features in without losing what this user
built, and let them decide only what is truly theirs to decide.

1. `scripts/update.sh prepare`: a separate copy of the app (and of the team plugin, if it is behind too) in
   `.update/app` and `.update/team`, on a branch `update/<stamp>`. Work only there; the running app stays as it is.
2. Read both sides before merging:
   - main's side: `git log --reverse HEAD..origin/main` plus the diffs, grouped into features (what each does for the
     user, which pages and files).
   - this user's side: `git log origin/main..HEAD` plus their feedback items, i.e. what they built and why.
3. `git merge --no-ff --no-commit origin/main` in each copy, then resolve by intent, not line by line:
   - Both features keep working. If main rewrote code their change depended on, re-apply their change on the new
     code (same behaviour, main's new shape).
   - If main now does what their change did, keep main's version and say so ("covered by main").
   - Skills (team plugin): merge rules by meaning. Keep one line per rule, the newer wording, and both sides' facts;
     drop exact duplicates.
   - Commit the merge with a message that lists main's features and what happened to each of theirs.
4. Check it in the copy: `npm test`, `npm run build`, and every page either side changed, on screen (a server from
   the copy on a spare port with a copy of `data/`, never the live one). Fix what breaks; commit fixes separately.
5. Write `data/update/card.json` (in the live folder, not the copy):
   `{ "new": [one line per main feature], "yours": [{ "what", "outcome": "kept" | "adapted" | "covered by main" |
   "dropped", "note" }], "choices": [{ "question", "answer": null }], "checks": "npm test N passed · build ok · pages
   checked", "ready": false }`. The Maintainer page shows it to the user.
6. Choices: only real conflicts of intent (both sides changed the same screen or rule in different directions, or
   something of theirs can't survive main's change). Ask them one at a time in this terminal, each with your
   recommendation. Apply each answer in the copy, re-run step 4, fill `answer`. Decide everything else yourself.
7. Set `"ready": true`. The user clicks Accept (`update.sh accept`: their branch moves to the copy, is pushed, and
   Workstation rebuilds and restarts) or Discard (`update.sh discard`). Never run accept yourself.

If the update can't be made to work, say why in the card's `checks`, leave `ready` false, and tell the user. Discard
is always safe.

## Picking from a teammate's branch (the owner, on main)

The owner types "Review branch u/<login>". Read `git log main..origin/u/<login>` and the diffs, and list each change
in one line with your call: take, take with changes, or skip, and why (does it fit the app, is it minimal, do the
tests pass). Bring in only what the owner picks (`git cherry-pick -x` or a merge in a worktree), checked as in
step 4, as commits on main. Never push main: the owner pushes after reading the diff.
