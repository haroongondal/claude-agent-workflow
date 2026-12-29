# claude-agent-workflow

Tools for running several Claude Code sessions and subagents at once. A marketplace with four plugins.

## coord

Several Claude Code sessions on one machine take turns on the same file, folder, app or device, using one queue per resource in `~/.claude/coord/queues.json`. A `PreToolUse` hook claims each file a session edits and refuses the edit when another session holds it. A `Stop` hook frees the files when the turn ends, and a `SessionStart` hook injects the rules ([PROTOCOL.md](plugins/coord/PROTOCOL.md)). Devices, apps and folders are claimed with `coord claim`. Subagents of one session share the session's id, so coord cannot separate them; use the filelock helper below between subagents.

| Command | What it does |
| --- | --- |
| `coord claim KEY [note]` | Take KEY, or join its queue. Exit 0 means it is yours; exit 3 means you are queued. |
| `coord wait KEY` | Block until KEY is yours. Run it in the background. |
| `coord release KEY` | Leave KEY's queue and say who has it next. |
| `coord lend KEY [note]` | Let the next session borrow KEY while you wait on it. |
| `coord back KEY` | End the loan, then `coord wait KEY` until the borrower gives it back. |
| `coord yield KEY` | Give a borrowed KEY back and rejoin the end of the queue. |
| `coord status [KEY]` | Show the queues. |

KEY is a path, `device:<id>` or `app:<package>`. Limits: macOS and Linux only (`fcntl`), needs `python3`, reads Claude Code's internal `~/.claude/sessions/*.json` (if that format changes, coord stops refusing instead of blocking every edit), and does not check `adb` or `xcrun` commands.

## agent-workflow

- **`parallel-agents-coord` skill.** Running several subagents in one repo: the default per-task loop for a plan (ledger, briefs, review by commit), what coord cannot do between subagents, planning and the shared-file list, splitting shared files, the dispatch paragraph, fix waves, measured costs. Ships `scripts/filelock`, an atomic symlink lock (`acquire`, `release`, `break`, `status`).
- **`phased-orchestration` skill.** A build split into phases that each fill a context window: main session, phase agent, workers, a per-run task cap with PARTIAL and resume, and a phase-brief template.
- **`context-handoff` hook.** Warns at 85% of the context window, for the main session and for subagents (it reads the subagent's own transcript). It also holds an automatic compaction back and asks Claude to hand off first: the one after about an hour's pause (chats over 200K tokens) and the one at the compaction window (400K by default on a 1M model). In the middle of work it gives way after 20K more tokens, always at 95% of the window, and never blocks `/compact`. The first message after a pause then reads the whole chat again.

## agents-panel

A Claude Code mod: `/agents-panel` opens a panel beside the chat, and it opens by itself the first time two agents run at once.

- **Map.** Every agent and the subagents it started, with status, time, tokens and edited files. On the desktop app each card opens that agent's conversation; the terminal shows the same tree as text.
- **Run in parallel.** A button that asks Claude to split the current task across agents, following `parallel-agents-coord` when that skill is installed. With fewer than two independent parts it says so and starts none.
- **Claims and queues.** Who holds what in coord, and who waits. Without coord the section says nothing is claimed.
- **Two agents on one file.** A warning when an agent edits a file that another agent still at work has edited. It blocks nothing, and stays quiet when both took a `filelock` on the file. It sees Claude's edit tools, not changes made through shell commands.

## session-bar

A Claude Code mod: two slim lines above the prompt.

- Context in use against the point where the chat compacts, plus what past compactions dropped. At 85% a **Write handoff** button asks Claude for a handoff document.
- Cost from Claude Code's own `/cost` ledger, tokens, turns and time, and a warning when spend in a short window passes a limit (`thresholdUsd` and `windowMinutes`, 2 dollars in 5 minutes by default).
- An agents button that opens `agents-panel`, when that is installed.
- The level, reviews and board of [ponytail](https://github.com/DietrichGebert/ponytail), when that is installed. The bar then hides ponytail's own row.

Both mods were tested on Claude Code 2.1.358.

## Install

```bash
claude plugin marketplace add haroongondal/claude-agent-workflow
claude plugin install coord@claude-agent-workflow --scope user
claude plugin install agents-panel@claude-agent-workflow --scope user
claude plugin install session-bar@claude-agent-workflow --scope user
```

`agent-workflow@claude-agent-workflow` installs the skills and hook the same way. Do not install `agent-workflow` if the same skills and hook already come from another plugin: they would run twice.

The skills and hook are also published in the CD Engineering Tools plugin. After changing them here, run `scripts/sync-to-cd-engineering-tools.sh <that plugin's folder>`, bump its version and publish it.

## Tests

```bash
python3 plugins/coord/bin/coord_test.py
node --test plugins/agent-workflow/hooks/context-handoff.test.mjs
claude plugin test plugins/agents-panel
claude plugin test plugins/session-bar
```

## License

MIT
