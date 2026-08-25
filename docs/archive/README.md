# Archive

## `plan.md`

The original build specification: §1–§55, the six-phase build plan, and Appendices A–F
recording what each phase actually found. It is kept **byte-identical** and should stay
that way, because roughly 430 comments across the codebase cite it by section _and by
line number_ — `plan.md §11`, `plan.md line 455`. Editing this file, even to add a
header, silently invalidates every line citation.

**It is history, not instruction.** It describes a system that was being built; that
system now exists. Where the two disagree, the code and
[`docs/decisions.md`](../decisions.md) are right and this file is a record of what was
intended at the time.

Read it when you want the full reasoning behind a decision that
[`docs/decisions.md`](../decisions.md) summarises — the appendices are unusually detailed
about _why_, which is the part that does not survive summarising well. Do not read it to
find out how the platform works today; start with [`docs/architecture.md`](../architecture.md).
