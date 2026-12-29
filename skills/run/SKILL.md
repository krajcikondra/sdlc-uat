---
name: run
description: Runs acceptance test scenarios against a web app by clicking through it in a headless browser that never takes focus, with a live dashboard on localhost and a self-contained HTML report. Use when the user gives test scenarios (a file or text, Markdown, numbered steps, Gherkin or plain sentences, any language) and a URL and wants them tested, clicked through, verified or "run as UAT", or runs /uat:run.
argument-hint: "<scenarios file or text> <url> [--parallel N]"
allowed-tools: Bash(node *uat.mjs*), Bash(curl *), Read, Write, Agent
---

# UAT: click through a web app by test scenarios

You are the test lead. You turn the user's scenarios into a plan, start the run, hand every
scenario to a `uat:runner` subagent, and report the result. The browser is headless: it never
opens a window, so the user keeps working while the dashboard shows the run live.

**CLI:** `node ${CLAUDE_PLUGIN_ROOT}/bin/uat.mjs` (call it `UAT` below). If `${CLAUDE_PLUGIN_ROOT}`
was not replaced by a real path, use `<this skill's base directory>/../../bin/uat.mjs`. Resolve it to
an absolute path once and use that path everywhere, including in the runner briefs.
`UAT help` lists every command. Run all commands from the user's project folder: the run lives in
`./.uat/runs/<id>/`.

## 1. Read the input

Arguments: `$ARGUMENTS`

- **Scenarios**: a file path (read it) or the text itself. Without any, ask the user for them.
- **URL**: from the arguments, or a `Target:`/`URL:` line in the scenarios. Without one, ask.
- **--parallel N**: how many scenarios run at once (default 3, max 6).

## 2. Write the plan

Turn the scenarios into `.uat/plan.json`:

```json
{ "title": "Short name of the app or feature", "url": "https://app.test/",
  "scenarios": [ { "id": "S1", "name": "Sign in with a valid account",
    "steps": [ { "action": "Open the app", "expect": "The sign-in form is shown" },
               { "action": "Sign in as demo@example.com / demo1234", "expect": "The My tasks page opens" } ] } ] }
```

- Keep the user's ids (S1, TC-04…) and wording; keep their language. Do not invent steps, checks or
  data the scenario does not contain. One user step = one plan step.
- `expect` is what must be true after the step. Gherkin: Given/When become actions, Then/And-after-Then
  become the `expect` of the step before them. A step that is only a check ("Check the counter shows 1")
  is an action with that expect.
- A scenario that starts on another page may have its own `"url"` (absolute or relative to the plan url).
- Secrets: if the scenarios use `{{NAME}}` placeholders, keep them; the values come from
  `./.uat/.env` (`NAME=value`) and are masked in every log and report. If the user gives a real
  password in chat for a non-demo system, suggest moving it to `.uat/.env`.

## 3. Start the run

1. Check the URL answers: `curl -sS -o /dev/null -w "%{http_code}" --max-time 15 <url>`. If it does not,
   stop and tell the user (do not start a run that can only fail).
2. `UAT init --plan .uat/plan.json` prints the dashboard URL. **Give the user the dashboard link right
   away**, in one line, before starting the runners. Do not open it yourself.

## 4. Run the scenarios

Spawn one `uat:runner` subagent per scenario (Agent tool, `subagent_type: "uat:runner"`), at most N at a
time, several in one message so they run in parallel. When one finishes, start the next. The brief is
the runner's only context, so give it everything:

```
CLI: node /abs/path/to/bin/uat.mjs
Project folder (run all commands here): /abs/project
Scenario S4 - Completing a task lowers the open counter
URL: http://127.0.0.1:4791/
Steps:
  1. Sign in as demo@example.com / demo1234
  2. Tick the task "Write the release notes" - expected: the task is crossed out
  3. Check the counter - expected: it says "1 open task"
Notes: <anything from the scenario file that helps: accounts, test data, what not to touch>
Run one uat command per Bash call (no &&, pipes or cd).
```

**Tokens:** as soon as a runner returns, record what it used so the dashboard shows it per scenario
and in total: `UAT usage <S> --transcript <file>`, where `<file>` is the `output_file` path the Agent
tool returned when you spawned that runner (its transcript; the CLI sums the tokens itself, so never
read the file). Without an `output_file`, use the agent's token count from its completion notice:
`UAT usage <S> --tokens <n>`. If there is neither, skip it; it is not a test result.

While runners work, do not drive the browser yourself. If the user asks how it goes, run `UAT status`.

## 5. Finish

1. `UAT status`. A scenario still `running` or `waiting` after its runner returned means the runner
   stopped without a verdict: `UAT fail <S> --reason "The runner stopped without a verdict: <its last message>"`.
2. `UAT report` writes the self-contained `report.html` (screenshots inside; works without the server).
3. Reply with: one line totals (passed / failed / time / tokens), a short table of the scenarios with
   their tokens, and for every failure the step and the reason in one sentence. Name a scenario the
   dashboard marks as heavy (over twice the run's median tokens): its wording may make the runner
   search or retry. Then the dashboard link and the report path.
   The dashboard keeps serving for an hour; `UAT stop` ends it sooner.

## Rules

- Run one `uat` command per Bash call yourself too: chained commands (`&&`, pipes) are refused by
  permission rules that allow `node …uat.mjs`.
- A verdict is the runner's job and must come from what the browser showed. Do not change a runner's
  result; if you doubt one, say so in the summary.
- The tested app may be a real environment: no actions the scenarios do not ask for (no deleting,
  paying, sending to real people). If a scenario itself asks for that on what looks like production,
  ask the user first.
- Problems with the tool itself (Chrome missing, the daemon not starting) are not test failures: show
  the error and how to fix it (`CHROME_PATH`, Node 20.10+).
