# Maintenance pass

Every fix here is incremental. Once in a while the Maintainer steps back over the whole console and both skills and
removes what the increments left behind. The server types "Maintenance pass due" into the idle Maintainer every 14
days, or after 60 commits once 4 days have passed (`maintenance` in `data/config.json`; `scripts/maintenance.sh status`).
The user asked for it to run on its own: do the pass without asking them, then tell them what changed. **Run
maintenance** on the Maintainer page starts one now; it is the only button for all of this (21 Dec): feedback first, then
the cleanup, then the walkthrough.

## 0. Feedback queue (first)
Every open item in the feedback queue: fix it (normal dev rules: a fix may add code), or mark `wontfix` with a reason
(`scripts/feedback.sh`). Decide minor calls yourself. Look for patterns across items (several fixes in one area = one
design problem). Commit, test and restart before the cleanup starts.

**Rules for the cleanup (1–5):** in the code, remove, don't add: no new features, no behaviour the user would notice, every test and
the build green, the line count negative. In skills and facts, moving and merging is the point (22 Dec: removal-only passes
left the writing rules in four places and page rules in three), so their line count may come out about flat. Small commits, one area each. Use agents for independent areas (skills, docs,
code), with worktrees for repo work, and merge their branches yourself.

## 1. Console repo
- Dead code: exports nothing imports, config keys nothing reads, `server/messages.ts` ids no code uses (and their
  `guide/troubleshooting.md` entries), routes no UI calls, commented-out code.
- Special cases stacked on special cases that one rule now covers. Duplicated helpers.
- `server/sessions/prompts.ts` and `server/prompts.ts`: read them as a session would. Cut repeats, contradictions and rules
  the code now enforces. Check `tests/` for asserted strings first.
- Docs: `DESIGN.md` still matches the code; `CLAUDE.md` map and rules still true; README is setup only. Guide stays
  high-level (no new sections), and loses any line about a button, page or flow the code no longer has. For each page whose
  ideas changed since the last pass (git log of `web/src/<page>`), read its Guide section as a newcomer: does it say what
  the page's things *are*, not only what its buttons do? (22 Dec: Atlas listed its buttons but never said what a fact, a
  topic or the crew is, and no pass noticed.) Rewrite that section if not.
- Keep every rule under "Rules that must survive every change" in `CLAUDE.md`.

## 2. Skills: structure first (Personal, writing, pages, checkout-oncall, checkout-dev)
Rules live in five skills, each with fixed `##` sections: Personal (`~/.claude/CLAUDE.md`: how the user wants things shown and
done), writing (anything posted in their name), pages (any artifact page or UI change to their tools), checkout-oncall,
checkout-dev. Read all five, then:
- Each rule sits in the skill and section that owns it; move the ones that don't (a writing rule in a task skill, a page
  rule in CLAUDE.md), merge duplicates, settle contradictions (the later or better-evidenced one), and fix the pointers.
- A new skill made since the last pass (`ls -lt ~/.claude/skills`): a whole new kind of task, or really a section of one of
  the five? Fold it in if it is a section (rename = keep the old name as a link for one pass, then remove the link).
- A rule that is really a fact (what is true, not how to work) moves to the brain (step 3) and leaves the skill.
- Then follow "Holistic pass" in `~/.claude/skills/checkout-oncall/maintenance.md` for the team skills: stale cases checked
  against git log, SKILL.md within its length budget, safety rules never dropped. The team skills are a local git repo:
  commit there; `~/.claude` is not versioned, so copy a file to the scratchpad before rewriting it.

## 3. Facts (the brain) and topics
On Atlas, read every fact as a newcomer would. Keep only what is true about systems, services, merchant setups, migration
states, ownership and where data lives, each with a checkable source and a date when it is a state. Retire progress notes
("batch 15 done"), procedures (they are skill lines) and anything the code or data now contradicts; rewrite vague ones
(`brain_write` with `replaces`). Then ask what a new session would still have to rediscover (22 Dec: the Ellora read/write
rollout state and the token-migration architecture were missing) and add those, checked in code, config or data.
Topics: one per lasting subject with facts or sessions (`data/atlas-topics.json`); merge overlapping ones, give each its
skill section when one is about it.

## 4. Personal layer (`~/.claude/CLAUDE.md`)
The user's preferences about how things are shown and done must load in every session. Lessons left in task skills and
per-folder memories are never read by other sessions (6 Dec: "visual, not text" and "shorter" repeated for weeks).
- `node --import tsx scripts/corrections.ts <date of the last pass>` lists their own corrections across all sessions. For
  each one about presentation or way of working: is it in `~/.claude/CLAUDE.md`? If not, add or sharpen one line there.
  Writing ones belong in the writing skill, page ones in pages, task-specific ones in their skill — check they are there.
- Feedback memories in `~/.claude/projects/*/memory/` that apply everywhere: move the rule into `~/.claude/CLAUDE.md` and
  delete the folder copy. Keep that file short (one line per rule, no history).

## 5. KwikScout sweep
- `list_investigations status recorded` (team checkout): every one the user created or recorded (their sessions often record into a teammate's open investigation) that is still ungraded. Grade each
  against what really happened (the Jira ticket, the Slack thread, the data), L1 only, with a note that says it was graded
  in a maintenance pass and from what. The ones with no outcome yet: grade on the evidence and say so.
- `status in_progress` ones of theirs with no record: leave them, list them in the summary.
- Jira issues the console worked with no investigation at all: list them. If a pattern shows (a path that skips
  `record_investigation`), fix it in the console.

## 6. Finish
`npm test`, `npm run build`, `scripts/restart.sh` (after the commits), a hard reload in the UI. Then
`scripts/maintenance.sh done`: it records the pass and starts the walkthrough (a look-only session walks every page and
hands its findings to you; build them as they arrive). Then a short summary for the user: the feedback fixed, per area what
was removed, line deltas, commits, what you kept despite doubt, and anything that needs them.
