export const SPLIT_PROMPT = `The user pressed "Run in parallel": split the current task across parallel agents.

1. List what is left of the task and find the parts that are independent: none needs another's result, and no two edit the same file.
2. If a skill for parallel agents is available, such as parallel-agents-coord, or CLAUDE.md names one, follow it. Otherwise give each agent one part, a complete brief and the files it owns, and keep the files that several parts need for yourself.
3. Tell the user in a line or two which parts you are starting, then start them all in one message.
4. When they are back, check the parts together before you report.

If no task is open, or fewer than two parts are independent, say so in one sentence and start no agents. Whatever the user ruled out or wants to approve first still holds.`
