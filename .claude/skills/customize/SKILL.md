---
name: customize
description: Reshape Buli around the way the user works. Use when they describe their workflow, say what annoys them, or want to make Buli theirs without naming a precise change.
argument-hint: "[what you would like to change]"
---

# Make Buli theirs

What they asked: $ARGUMENTS

1. **Understand how they work.** Unless the request is already precise, ask two or three questions
   about their day, not about the code: how a task starts, what they check before shipping, what
   they never use. One round is enough.
2. **Propose a short list of changes**, at most five, the most useful first. For each: what they will
   see, and whether it removes, changes or adds something. Prefer removing. Let them pick.
3. **Find the right place** with the table in `AGENTS.md`:
   - a new feature with its own screen: the `new-module` skill;
   - a feature they do not want: the `remove-module` skill;
   - the steps of a session: the `change-phases` skill;
   - anything else: the core, directly.
4. **Make one change at a time.** Show it running with the `try-it` skill before starting the next.
5. **Run the checks** with the `check` skill. When a test describes the old behaviour, update it.
6. **Write down what lasts.** A preference that should guide later work ("no pull requests, I merge
   locally") goes to `AGENTS.md` in one line.

Do not add options to please everyone. This copy has one user.
