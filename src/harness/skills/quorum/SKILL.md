---
name: quorum
description: Deliberation among models the user picked, one per seat. The question is sharpened into a self-contained brief and confirmed with the user first. Proponents answer on their own, a critic or skeptic and a fact checker review the anonymous answers, each proponent rebuts once, and a chair writes a synthesis that keeps disagreements visible. Read-only.
whenToUse: When the user runs /quorum <question> and assigns the seats in its setup panel.
argumentHint: <question>
userInvocable: true
modelInvocable: false
context: inline
---

The user ran `/quorum` and assigned every seat in its setup panel. The
`<command-args>` block above holds the result: a JSON object with the question
(`prompt`), the quorum size, and the provider and model for each seat.

## Sharpen the question

The seats see only the question, never this conversation. Before launching,
rewrite it into the brief they will answer:

- Keep the user's intent, scope and language. Do not answer it, lean it toward
  an answer, or add a position of your own.
- Make it precise: what exactly is being asked or decided, and what a complete
  answer has to cover.
- Fold in what this conversation already establishes and the seats would
  otherwise lack: context, constraints, options already on the table, facts the
  user stated. Use only what is already here; do not research, run tools or
  read files to build it.
- Keep it as short as that allows. A question that is already clear and
  self-contained stays as it is.

## Confirm

Ask once with `AskUserQuestion`, a single-select question, "Run this quorum?",
in the language of the question:

- **Run it (Recommended)**: its preview shows the rewritten question, then one
  line per seat with its role and provider/model.
- **Use my original question**: its preview shows the question as typed.

The user may answer with their own text instead. A complete question is used
exactly as written; a change ("also cover cost", "shorter") is applied to the
rewrite and confirmed again the same way. If the user declines or asks to
cancel, say the quorum was cancelled and stop.

## Launch

Call the `Workflow` tool exactly once with the setup object as `args`, its
`prompt` replaced by the approved question. Pass it as a JSON object value, not
wrapped in quotes as a string, and change nothing else: not the size, not the
order of the seats, not a model:

```
Workflow({ name: "quorum", args: { "prompt": "…", "size": 3, "seats": [ … ] } })
```

Say nothing besides the confirmation. Do not answer the question yourself: the
seats do that work, and an answer of yours would sit beside theirs as a voice
nobody assigned.

## When it returns

The result is the quorum's work, already weighed. Present it; do not judge it
again or add your own position.

For a quorum of 3 to 5 seats, render the chair's `report`:

1. **Recommendation** — as written, followed by its confidence level and why.
2. **Consensus** — the points the answers share.
3. **Disagreements** — each point, what each side holds and its argument, and
   the chair's assessment. Never drop or soften one.
4. **Unique points**, **refuted claims**, and **open questions**, when present.
5. **Seats** — a short table mapping each seat to its provider/model, and each
   answer label (Answer A, B) to the proponent that wrote it, so the user sees
   who said what only after reading the synthesis.

For a quorum of 2 there is no chair: present the proponent's `final` answer,
then what changed and why, what it held against the critic and why, the
objections left unresolved, and the critic's verdict; then the seats table.

If the result carries an `error`, say plainly which step failed and present
whatever the quorum did produce. Write in the language of the question.
