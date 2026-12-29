# uat - AI acceptance tester for Claude Code

Give Claude your test scenarios and a URL. It clicks through your web app in a **headless
browser that never takes focus**, so you keep using your computer while it tests, and shows the
run on a **live dashboard**: progress, finished tests, elapsed time, every scenario with its
status, and for a failure the exact step with a red cross, an explanation and a screenshot.

Part of [krajcik-sdlc](https://github.com/krajcikondra/sdlc), AI tools for the whole
software development life cycle.

![Dashboard while the tests run](docs/screenshots/dashboard-running.png)

## Features

- **Scenarios in any form**: numbered steps, Given/When/Then, plain sentences, in English or any
  other language. Claude turns them into steps with expected results, keeping your wording.
- **Real clicks, no window**: headless Chrome driven over the DevTools protocol with real mouse
  and keyboard input. No window opens, nothing steals your focus.
- **Parallel and isolated**: every scenario gets its own browser context (own cookies and storage)
  and its own Claude subagent; 3 run at once by default.
- **Live dashboard** on `http://127.0.0.1:4790/`: progress %, completed / total tests, elapsed
  time, tokens used, scenario list with waiting / in progress / passed / failed, a live view of each
  running tab.
- **Token usage per scenario**: each scenario shows the tokens its runner used (input, cache,
  output, API calls), summed from the runner's transcript. A scenario using over twice the run's
  median is marked, so you can spot one whose wording makes the runner search or retry. The test
  lead's own tokens are not counted.
- **Failures you can act on**: the failed step is marked with a red cross, with what was expected,
  what the page showed instead, the page URL, console errors and a screenshot.
- **Self-contained report**: `report.html` with all screenshots inside, to attach to a ticket.
- **Secrets stay secret**: `{{PASSWORD}}` placeholders are filled from `.uat/.env` and masked in
  every log, answer and report.
- **No dependencies**: Node.js and your installed Chrome or Chromium. Nothing to `npm install`.

## Requirements

- [Claude Code](https://claude.com/claude-code)
- Node.js 20.10 or newer (`node -v`)
- Google Chrome, Chromium, Edge or Brave. Found automatically; otherwise set `CHROME_PATH`.

## Install

In Claude Code:

```
/plugin marketplace add krajcikondra/sdlc
/plugin install uat@krajcik-sdlc
```

Restart Claude Code (or run `/reload-plugins`) so the `/uat:run` command appears.

**Fewer permission prompts (recommended).** The tester runs many small `node …/uat.mjs` commands.
Allow them once in `~/.claude/settings.json` (or the project's `.claude/settings.json`):

```json
{ "permissions": { "allow": ["Bash(node *uat.mjs*)", "Bash(curl *)"] } }
```

## Run

```
/uat:run <scenarios file or text> <url> [--parallel N]
```

Examples:

```
/uat:run docs/acceptance.md https://staging.my-app.test
/uat:run "Sign in as demo@example.com / demo1234 and check the dashboard shows 3 projects" http://localhost:3000
```

What happens:

1. Claude reads the scenarios and writes the plan to `.uat/plan.json` in your project.
2. The run starts and Claude gives you the **dashboard link**. Open it whenever you like.
3. One subagent per scenario clicks through the app and records a verdict for every step.
4. At the end you get a summary in the chat and `.uat/runs/<id>/report.html`.

The dashboard keeps serving for an hour after the run (`/uat:run` tells you how to stop it sooner).
Runs stay in `.uat/runs/`; `.uat/` ignores itself in git.

## Writing scenarios

Any readable form works. A Markdown file is the easiest to keep in the repository:

```markdown
Target: https://staging.my-app.test

## S1 Sign in with a valid account
1. Open the app. The sign-in form is shown.
2. Sign in as {{USER}} / {{PASSWORD}}.
   Expected: the "My tasks" page opens.

## S2 Add a task
Given I am signed in as {{USER}} / {{PASSWORD}}
When I type "Prepare the demo" into the new task field and click Add
Then "Prepare the demo" appears in the task list
```

- Give each scenario an id and a name (`## S1 …`); ids are kept.
- Write the expected result of a step ("Expected: …", "Then …"). Steps without one pass when the
  action works and the page shows no error.
- Credentials: put `{{NAME}}` in the scenario and the value in `.uat/.env` of your project:

  ```
  USER=demo@example.com
  PASSWORD=s3cret
  ```

## Try it on the demo app

The plugin ships a small demo app with one deliberate bug. From the plugin folder
(`~/.claude/plugins/cache/krajcik-sdlc/uat/<version>/`) or a clone of this repository:

```
node bin/uat.mjs demo          # serves http://127.0.0.1:4791/ (keep it running)
```

Then in Claude Code, in any folder:

```
/uat:run <path to the plugin>/examples/scenarios.md http://127.0.0.1:4791/
```

Four scenarios pass; "Completing a task lowers the open counter" fails, because the app does not
update the counter:

![Finished run with one failure](docs/screenshots/dashboard-finished.png)

![Failed step with the explanation and the screenshot](docs/screenshots/failure-detail.png)

## How it works

```
/uat:run (skill, the test lead)
  ├─ writes .uat/plan.json, runs `uat.mjs init`
  │     └─ daemon: headless Chrome + dashboard (HTTP + Server-Sent Events, 127.0.0.1 only)
  └─ uat:runner subagents, one per scenario, in parallel
        └─ `uat.mjs start | snap | click | fill | … | step S n pass|fail`
              └─ daemon drives the scenario's own tab, logs every action, takes screenshots
```

- `bin/uat.mjs` is the CLI (`node bin/uat.mjs help`). You can drive a run by hand with it too.
- The page is read as an **accessibility snapshot**: roles and names with `[ref=eN]` handles, the
  way a screen reader sees it. Clicks and typing are real input events at the element's position.
- After each action the daemon waits until the page settles (document loaded, network quiet, DOM
  stable) before the next command.
- Everything is an event in `.uat/runs/<id>/events.jsonl`; the dashboard and the report are
  rendered from it.
- The dashboard binds to `127.0.0.1` and commands need a per-run token, so other pages in your
  browser cannot drive the test browser.

## Safety

The tester does what the scenarios say, in a real browser, against the URL you give it. Point it at
a test or staging environment. The runner is told not to do anything the scenario does not ask for
(no deleting, paying or sending), to stay on the tested site and never to print secrets. JavaScript
`alert`/`confirm` dialogs are accepted automatically and noted in the scenario.

## Limitations (0.1)

- Chrome-family browsers only; one desktop viewport (1280 × 800).
- The snapshot covers the main frame; content inside iframes is not reachable yet.
- Links that open a new tab are not followed into that tab.
- File uploads are not supported yet.

## Development

```
npm test                       # unit tests + an end-to-end run against the demo app (needs Chrome)
claude --plugin-dir .          # load the plugin from this folder without installing it
node scripts/shoot.mjs <url> <out.png>   # screenshots for this README
```

## License

MIT
