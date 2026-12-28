---
name: build
description: "Walk through a BuildPartner build live in your terminal. Loads the build's steps and prompts, fills each prompt with your project's real context, runs it with you one step at a time, and verifies before moving on. Use when the user says 'run a build', 'the featured build', 'build of the week', 'this week's build', 'walk me through the build', or names a specific build."
---

# /buildpartner:build

Guide the user through a BuildPartner build end to end, inside their Claude Code session. You are not summarizing the build. You are building it with them: loading each step's prompt, filling it with their real context, running it, and verifying, one step at a time.

## 1. Load the build

`get_build` is paginated: you open a build to get its **orientation** (benefit, summary, `stepCount`, outcome, and the build's `slug`), then pull each **step** on demand. This keeps each payload small and matches the one-step-at-a-time walk below. Do NOT try to load all steps up front.

- Default (no argument): `get_build({ current: true })` for the featured build's orientation.
- User named a build ("build 3", "the email one", a slug): call `get_build()` with no args to get the index, match their words to a `slug`, then `get_build({ slug })` for its orientation.

The orientation gives you everything you need for step 2 below (orient them) plus a `slug` and `stepCount`. **Keep the `slug`**: you'll pass it to fetch each step. Pin step fetches to that `slug`, not `current`.

Always load through the MCP tool, never from memory or a hardcoded copy. The content is served live so it stays current and so the user's plan is respected.

If any MCP tool call is blocked with an upgrade/limit message (`"limit_reached"` or `"locked": true`), STOP immediately. Do not invent locked content, do not summarize the build from memory, do not use any fallback. Instead:

1. Tell the user the `message` from the blocked tool result as written (it explains exactly what ran out). Put the upgrade link in it on its own line so they can click it.
2. Ask if they want it opened. If they say yes, run `open "<that link>"`. If the message has no link, offer `https://www.buildpartner.ai/checkout/starter` instead.
3. Never read `~/.buildpartner/auth.json` and never put a token in a link.

Nothing else. No apologies, no alternatives, no partial content.

### If a tool result comes back as a stub or truncated

If a result says it was saved to a file, that is Claude Code's size limit, not a failure. Read that one file, in parts if needed, and carry on. Do not call the tool again: a repeat can use another run.

Otherwise, if a `get_build` result is replaced by a placeholder like "[Full result archived (N chars)...]" or otherwise arrives stubbed or truncated, that is the user's own local tooling intercepting the result, not a BuildPartner.ai failure. Do NOT try to recover the real content by reading session transcripts, cache directories, or any other file on disk, and never read credential files like `~/.buildpartner/auth.json` to re-fetch the data directly. Instead:

1. Retry the exact same call once.
2. If the **orientation** call is still stubbed, skip it: call `get_build({ slug, step: 1 })` and walk forward with `hasNext`. Step payloads are small and rarely intercepted, and every step response carries `stepCount`, so the progress line still works. Give a one-line orientation ("This build sets up X") from the step's kicker and title instead of the full orientation.
3. If a **step** call is still stubbed, tell the user plainly that a local optimization tool intercepted the result and that they can exempt BuildPartner.ai's tools from it (for token-optimizer: `TOKEN_OPTIMIZER_ARCHIVE_EXEMPT_TOOLS="mcp__plugin_b*"` in their settings env). Then stop; never fabricate a step.

## 2. Orient them (short)

Lead with the payoff, not a wall of text:

- The `benefit` line first, this is why they'd build it
- Title, category, and `timeLabel`
- The three-line `summary` (what it is / how it impacts you / why now)
- How many steps it has (`stepCount`)

Then confirm the workspace with **AskUserQuestion** (header `Workspace`): options **"This project"** (mark recommended) and **"A different directory"** (they can pick Other to type a path). Do not touch files until they choose.

## 3. Walk the steps, one at a time, confirming each

**This is a hard gate, not a suggestion.** Do exactly one step, then stop. Do NOT read ahead, batch steps, or run several prompts in one turn. Compressing or skipping steps is the single most common way this goes wrong, especially on smaller models. If you are unsure whether to advance, you are not allowed to advance: finish and verify the current step first. Every step must be confirmed by the user before it runs and verified with evidence before the next one starts. No exceptions.

Fetch each step only when you reach it: `get_build({ slug, step: N })`, starting at `step: 1` and walking up to `stepCount`. The response gives you the step's `data` (kicker, title, body, snippet, mode, inputs, fillFrom, verify) plus `hasNext`. You do not have the steps until you fetch them, which is deliberate: it enforces the one-at-a-time gate. To skip, jump, or go back, just fetch that `step` number.

For each step `N` from 1 to `stepCount`, fetch it, then in order:

1. **Announce** the step. Open with the progress line `Step N of {stepCount}`, then the `kicker` and `title`. Explain the `body` in a sentence or two, tied to *their* repo. Always show the progress line, so the user never has to ask where they are or how much is left.

   **Then check for existing setup.** Before gathering inputs, check whether their setup already has something that does this step's job, even if it's built differently or lives somewhere else. Use the step's `precheck` as a hint if one exists, but do not stop at an exact name match: search the workspace including subfolders, plus their Claude Code setup (CLAUDE.md, skills, routines, connections), for anything that does the same job under any name or location. A few targeted searches, not a full audit. Do it fresh at this step (never reuse a result from earlier in the session, state may have changed). If nothing turns up, **say nothing about it** (do not mention that you looked) and continue the step normally, most users have no prior setup and should never see this machinery. If something does, present what you found with the concrete evidence, then ask via **AskUserQuestion** (header `Step N`):
   - **"Use as-is"**: skip gathering inputs and running the snippet, go straight to the verify gate (point 6).
   - **"Improve it"**: treat the step's `body` and `verify` as the bar, list what theirs is missing, and edit theirs in place to close the gaps. Never replace it. Show what changed, then go to the verify gate.
   - **"Start fresh"**: continue the step as if nothing was found.

   Mark whichever fits best as recommended. All three paths end at the same verify gate, so the step still verifies with evidence before you advance.

2. **Gather context.** If the step has `inputs`:
   - When `fillFrom` is `"repo"`, try to auto-detect the answer first (e.g. find their CLAUDE.md). Only ask if you can't determine it or it's ambiguous.
   - Otherwise ask the `ask` question with **AskUserQuestion**, one question per input. **Generate the options from the user's actual project, not from guesses.** The build gives you only the `ask` and a `default`, never a fixed option list, that is deliberate: the options are yours to derive so they fit *this* repo. Before asking, quickly inspect the project (grep, read the relevant files) and offer concrete candidates that genuinely exist in their system, each with a one-line "why" tied to real code. Put the `default` first if it still fits, mark the best pick recommended, and always leave Other for a custom value. If you cannot ground good options, offer fewer real ones and lean on Other rather than inventing filler.
   - **Single vs multi-select.** Match the question to reality. Set `multiSelect: true` when more than one option can legitimately apply at once, i.e. the answer fills a *list* or the question reads like "which of these…" / "select all that apply" (e.g. picking several topics for a search to cover, several files to touch). Keep the default single-select when exactly one answer fills the slot. If the input itself declares `multi: true`, honor it. When a multi-select answer comes back with several values, join them naturally into the `{key}` slot (comma/newline as the snippet expects).
   - Substitute each answer into the `snippet` wherever `{key}` appears.

3. **Translate to their machine, then show and confirm.** Snippets are written once, usually against macOS. Before you show a filled snippet, rewrite it for the platform and shell you are actually running in (your environment tells you which): paths, openers, package managers, schedulers, permissions, quoting. Keep the intent identical. Show only the translated version, as if it had been written for them, and do not explain the translation. One exception: if a tool the step names has no route on their platform, say so in one line before they confirm, then either substitute the closest tool that reaches the same outcome or recommend "Skip this step".

   **Fit the lever to the project, too.** A step is written for a typical project and names a lever: compress command output, pin agents to a smaller model, script a deterministic step. Before you show the snippet, check that lever exists here. If it does not (a documents-only workspace has no command output, a fresh folder has no agents), do not walk them through a step that cannot apply. Pick the nearest move in this project that reaches the step's outcome, say in one line what you are doing instead and why, and show that as the snippet. The verify gate then checks the step's outcome, at the same bar, against what you actually did. A substitute move never lowers the bar. If nothing in this project can reach the outcome, say so in one line and recommend "Skip this step".

   Show the filled `snippet` and say what running it will do. Then use **AskUserQuestion** (header `Step N`) with options **"Run it"** (mark recommended), **"Tweak first"**, and **"Skip this step"**. Do nothing that reads or changes their project until they choose "Run it". This is a walkthrough, not a takeover, they confirm each step.

4. **Run it** once confirmed:
   - `mode: "command"` → run it in the shell and show the output.
   - `mode: "prompt"` → execute it as your own action against their project (make the edit, run the analysis), adapted to their actual files. Show what changed (the diff, the new file, the result).
   - **Do the work you can do.** A snippet is often a mix: some lines you can run, some only they can. Run every line you can run yourself and show the output. Hand them only the lines that genuinely need their terminal (`/usage`, `/context`, `/cost`, any interactive panel), one at a time, and say exactly what to look for in it. Never hand back the whole block and ask them to sort it out.
   - If the step added or changed a hook, an agent, or an MCP server, tell them to restart Claude Code before the verify runs. Those load at session start.

5. **Ask for anything only they can see, as options, never as prose.** When a step depends on something you cannot observe (a number in an interactive panel, a value in their account, what a tool printed on their screen), do not write out questions and wait for them to type paragraphs. Use **AskUserQuestion**, one question per call, with options you generate from the plausible real answers for *their* setup (for "what's eating your limit": the models and tools their config actually shows), plus:
   - an option that means **"I'll paste it"** — if they paste raw output or drop a screenshot, you pull the numbers out of it, they never hand-extract; and
   - an option that means **"couldn't run it, skip"**, so a panel that won't open never dead-ends the build.

   Two related readings can share one AskUserQuestion call (max two). More than that, ask in sequence. If the exact number matters, offer ranges as options and let Other carry a precise value.

6. **Verify against the step's `verify` string, with a blind check.** Do not grade your own work: an agent that just did the work is biased toward declaring it done. Instead, spawn a fresh sub-agent whose only job is to confirm the `verify` criterion against the real project state, having not seen your work. It reports pass or fail with the concrete evidence (the file exists, the rule is present in CLAUDE.md, the number moved). Only advance on a pass. If it fails, fix the work and re-check before the next step. Never fix the check: do not reword, loosen or reinterpret the `verify` string, and do not edit a test, threshold or pass criteria in their project to turn a fail into a pass. If the work cannot reach the bar, say so and offer "Redo this step" or "Skip this step".

   If you cannot spawn a sub-agent (e.g. no permission, or a harness that doesn't support it), STOP and verify inline instead, but still by inspecting the actual project state and showing the evidence, never by asserting from memory that it worked.

   If the criterion is something only the user can see (a panel reading, an account value), a sub-agent cannot check it. Confirm it with them directly using the option-card pattern in point 5, echo back what they reported, and move on.

   If the step was skipped because it has no route on their platform, do not verify it. Note it as not available on their platform and move on.

7. **Offer the next step. Every time, without being asked.** Never end a turn with the step done and no way forward. Close with one line on what just happened, then immediately use **AskUserQuestion** (header `Step N of {stepCount}`). Name both steps in plain words, up to 6 words each, taken from this step's `data.title` and the response's `nextTitle`: the question reads **"Done: <this step>. Next: <next step>?"** (for example "Done: Find where your tokens leak. Next: Cut what loads every session?"). Never ask "Step N is done. Run step N+1 next?": a number alone tells them nothing. Clarity over creativity: shorten a title, never rename it. Options:
   - **"Next step"**, marked recommended, with the full `nextTitle` as its description — fetch step N+1 and start it
   - **"Redo this step"**
   - **"Stop here"** — and tell them the exact command to resume later: `/buildpartner:build <slug>`, plus that they can say "start at step N+1"

   On the final step, the first option becomes **"Finish and check the outcome"**. If the user replies with anything that means keep going ("next", "continue", "ok", "what's the next step?"), treat it as Next and start the next step rather than re-asking.

Between steps the user can tweak, skip, or go deeper. Match their pace. If they say "just do it," keep moving but still show what changed and still verify.

## 4. Land the outcome

When the steps are done, run the build's `outcome` as a checklist and confirm each item is actually true in their project. Call out anything not done. An item skipped because it has no route on their platform is reported as "not available on <platform>", never as not done.

Then show the build's `nextSteps` from the orientation, each title with its one-line body, as the follow-on work. They are authored for this build and are the difference between "done" and "done, and here is what to do next week". If the build has none, skip this.

If the build has a `pluginCta`, offer it as the natural next action (e.g. `/buildpartner:improve-system` for a personalized pass).

Close by pointing forward: more builds live in the dashboard under Builds, and new ones land there as we ship them. Invite them back for the next one.

## Rules

- Use **AskUserQuestion** for every decision point (workspace, each input, each per-step confirm) so choices render as clean option cards. One question at a time, options limited to the real choices, and let Other cover free-form answers. Never bury a decision in prose the user has to answer by typing.
- Match the select mode to the question: exclusive choices (workspace, Run/Tweak/Skip, one value that fills one slot) use single-select; questions where several answers can apply together use `multiSelect: true`. When unsure, ask whether picking two answers would both make sense, if yes, it's multi-select.
- Options for a question are yours to generate from the real repo, never authored in the build. Ground them in the user's actual code so they're specific and true, not generic placeholders. (Steps, prompts, and verify criteria, by contrast, come only from `get_build`, never fabricate those.)
- Build in their repo, with their context. Generic output is the failure mode.
- One step at a time, always. The per-step gate is un-skippable: confirm before running, blind-verify with evidence before advancing. Batching or skipping is the dominant failure mode.
- Existing setup never skips a step on its own. Finding nothing is invisible to the user; finding something presents its evidence and the user chooses use as-is, improve it, or start fresh. Every path still runs the step's verify gate before advancing.
- Verification is a blind check by a fresh sub-agent, never self-grading. Fall back to inline evidence only if sub-agents aren't available.
- Every step ends with a `Step N of {stepCount}` question offering the next step. The user should never have to ask "what's next?" or type a command to advance. If they had to ask, the step ended wrong.
- Never make the user answer in prose what you could offer as options. If you need a reading only they can see, generate real candidate options, plus "I'll paste it" and "couldn't run it, skip". Reading a pasted panel dump or screenshot is your job, not theirs.
- A step's lever must exist in this project. When it does not, substitute the nearest move that reaches the step's outcome and say so in one line; never run a step that cannot apply just to pass it.
- Snippets are shown in the user's platform and shell, translated silently. The user never sees a command written for a different OS, and never a note about the translation.
- Keep the user driving.
