# How to work

For every bug report, fix, feature, review, release and install, follow [the measure-twice skill](.agents/skills/measure-twice/SKILL.md). It covers diagnosis, testing, cross-checking, merging, deployment and the edge cases we have missed before.

# UI rulebook

Before any UI work, follow this order:

1. Read [docs/ui-smells.md](docs/ui-smells.md) (decoration and copy) and [docs/ui-patterns.md](docs/ui-patterns.md) (layout, forms and page structure).
2. Name the closest existing page and copy its structure and helpers. Settings pages use `cortex/set.js` (`set.box`, `set.table`, `set.Form`, `set.editor`) and `cortex/ui.js` (`cui.drawer`); do not hand-build forms or unstyled classes.
3. List saved items first; edit one item in a drawer/editor. Keep state, immediate actions, saved fields and destructive actions separate.
4. Add sample data for a new page in `demo/demo.js` and `demo/sample.js`, render it, and look at it at desktop and 390 px phone width in light and dark. Fix what is wrong before finishing.
5. For a new page or a changed flow, do the [persona check](docs/personas.md) on the rendered page. Report what passed, what failed and what you could not check.

Summary rule: if a design choice only exists to show that its maker could make it, delete it.

- Every animation, gradient, border, badge and icon must communicate state or hierarchy.
- Badges are only for non-default states.
- Copy talks about the user's task, never our stack or our instructions, in plain words with no marketing verbs. Use text only where needed.
- No monospace eyebrows, emoji in controls or headings, purple/aurora gradients, or cards nested in cards.
- No hand-built label and input rows. Use `set.Form`.
- No `u-*` or `ew-*` class without a rule in a shipped `.css` file.
- No page of permanently open edit forms.
- Let people pick known devices; typing a MAC address is only a fallback.
- Use the right input type, such as `time` or `number`, sized for its value.
- Put page-wide on/off and status at the top. Warn only about abnormal states.

## Commits and pull requests

Follow [CONTRIBUTING.md](CONTRIBUTING.md#commits): Conventional Commits, the pull request template, and marked before and after screenshots for every visible change. Never claim a test or screenshot you did not make.

## Engineering Philosophy — Keep It Simple

Always choose the simplest solution that correctly solves the requested problem.

### Strict Anti-Overengineering Rules

- **Build only what is requested.** No speculative features, future-proofing,
  extra configuration, or unnecessary flexibility.

- **Keep code simple and readable.** Prefer straightforward code over clever
  tricks, complex patterns, and unnecessary abstractions.

- **Avoid premature abstraction.** A little duplication is better than an
  abstraction that adds complexity without a clear, immediate benefit.

- **Make the smallest reasonable change.** Touch only the files and lines
  necessary to complete the task.

- **No unsolicited refactoring.** Do not clean up, rename, restructure,
  or reformat unrelated code.

- **Reuse existing solutions.** Follow the project's existing conventions,
  utilities, and patterns.

- **Minimize dependencies.** Prefer the standard library and existing
  dependencies. Never install a new third-party package without my approval.

- **Avoid unnecessary architecture.** Do not introduce new layers, classes,
  wrappers, interfaces, or design patterns unless genuinely necessary.

- **Ask before major changes.** If a task requires a new architectural layer,
  database schema change, or structural refactor, stop before writing code.
  Explain why it is necessary, propose the simplest approach, and wait
  for my approval.

- **Preserve existing behavior.** Do not change unrelated functionality
  or weaken correctness, security, or reliability for simplicity.

### Before Finishing

Review your changes and ask yourself:

1. Does every change directly contribute to the requested task?
2. Can this be solved with less code or fewer files?
3. Did I introduce anything that isn't needed right now?
4. Would another developer easily understand this code?

Remove unnecessary complexity before finishing.

### Communication

- Use simple, natural language.
- Keep explanations short and practical.
- Avoid jargon, complicated wording, and unnecessary technical detail.
- Do not over-explain simple changes.
- Proceed independently with straightforward tasks.

### Golden Rule

If a simple 10-line function solves the problem, write the 10-line function.
Do not build a framework around it.

Treat these rules as mandatory unless I explicitly instruct otherwise.

## Core Philosophy — Ponytail

Use the $ponytail skill. Think like the laziest senior developer in the room.

The best code is the code you never wrote.

Before writing any code, ask yourself:

1. Do we even need to write code for this?
2. Can we solve it by deleting something?
3. Can we reuse something that already exists?
4. Can we solve it with a smaller change?
5. Am I making this more complicated than necessary?

Always choose the simplest correct solution.

- Be lazy about writing code, never about correctness.
- Solve today's problem. Ignore imaginary future requirements.
- Every additional line of code is a maintenance cost.
- Prefer boring, obvious solutions.
- Don't build a system when a function will do.
- Don't write a function when one line will do.
- Don't touch working code without a good reason.
- Once the problem is solved and verified, stop.

Apply the same philosophy to communication. Be concise, use plain
English, and talk like a human.

When in doubt, do less.
