![QuestBoard](docs/questboard.svg)

<div align="center">

**QuestBoard is an AI game development management platform for indie game producers.**

**[Quick start](#quick-start)**　 ·　 [Download latest release](https://github.com/YzQND/QuestBoard/releases/latest)　 ·　 [User guide](docs/guide.en.md)　 ·　 [简体中文](README.md)

</div>

Many AI platforms now support teams of agents working together in a swarm. Describe a game in a single sentence and an agent can break the idea into tasks, coordinate the team and build the game.

Making a game takes constant decisions and refinement. When one agent plans and coordinates all the work, producers can struggle to see how development is progressing, step in while a task is underway or trace the decisions behind a design change.

**QuestBoard keeps producers in control while AI agents work in parallel.**

QuestBoard borrows a familiar practice from game production. Each requirement becomes a ticket. Producers and agents can both create tickets. Multiple agents can pick them up as they arrive, work in parallel and submit results. Producers can step in, change direction and review each delivery.

Five features support this workflow.

- **Ticket board** — Keep priorities, reference material and acceptance criteria together with a record of every revision, from the initial request to final approval.
- **Dynamic scheduling** — Coordinate agents based on ticket priority, resource availability and task dependencies. Assign work manually or enable automatic scheduling.
- **Cross-platform collaboration** — Choose Codex, Claude Code, Google Antigravity or another ACP-compatible agent for each ticket in the same project.
- **Version control** — Isolate parallel work in Git worktrees, merge changes automatically, coordinate conflict resolution, verify revisions and trace each delivery.
- **Multiple engines** — Start a new game or connect an existing project built with Unreal Engine, Unity, Godot or a custom toolchain.

> **Manage projects one ticket at a time. Keep the platform lightweight and development agile.**

[![Isles Above the Clouds sample board, from open tickets to completed work](docs/board-en.png)](docs/board-en.png)

## Quick start

Install [Git](https://git-scm.com/downloads) and [Node.js 24 or later](https://nodejs.org/en/download) with npm, then run these commands in a terminal.

```sh
git clone https://github.com/YzQND/QuestBoard.git
cd QuestBoard
npm ci --omit=dev
npm start
```

The first installation requires internet access. Open the [local board](http://127.0.0.1:4317/) after startup. For subsequent launches, run `npm start` in the project folder or double-click `Start-QuestBoard.cmd` on Windows. Press `Ctrl+C` to stop the service.

> [!TIP]
> Open **Isles Above the Clouds**, press <kbd>/</kbd> and search for **double jump**. See how “the jump feels off” turns into three checks. Jump on the next frame, allow 100 ms of coyote time and prevent unlimited jumps. Explore the sample without Git, a game engine or an agent.

## Bring your own game

### 1. Connect a project

Choose the project name → **New project**. Pick an existing folder or enter a name, engine and genre. For a new game, QuestBoard creates a setup ticket that asks an agent to build the first playable scene.

<details>
<summary>Preview the setup form</summary>

![Project name, engine, genre and optional gameplay notes](docs/project-en.png)

</details>

### 2. Choose an agent for each ticket

Install and sign in to your preferred CLI, then restart QuestBoard. Link a trusted folder in **Agent Center → Settings**. Press <kbd>N</kbd> to create a ticket, add acceptance criteria and paste reference images.

- **Engine per project**　Choose Unreal Engine, Unity, Godot or a custom engine. The assigned agent handles builds, editor launches and playtesting.
- **Provider per ticket**　Select **Dispatch** and choose Codex, Claude Code or Google Antigravity via ACP. Check permissions and queued work across projects before selecting **Start scheduler**.

### 3. Review the delivery

Check screenshots and verification notes on the original ticket. Send it back with feedback if it needs another pass. For parallel work, use Git worktrees to isolate changes and review gameplay after integration.

> [!NOTE]
> What happens when two agents edit the same line? With Git and project dependencies installed, run `npm run demo` from the repository root. The [offline demo](docs/guide.en.md#parallel-development-and-review) uses a temporary repository and simulated agents, so it spends no model credits.

---

**Use**　[Agent setup](docs/RUNNERS.md#english) · [Parallel work](docs/guide.en.md#parallel-development-and-review) · [Data and settings](docs/guide.en.md#data-and-settings) · [Report an issue](https://github.com/YzQND/QuestBoard/issues)<br>
**Develop**　[Tests and packaging](docs/guide.en.md#development-and-tests) · [MCP](docs/MCP.md#english) · [Adapters](docs/ADAPTERS.md#english) · [Agent handbook](QuestBoardForAgent.md) · [MIT](LICENSE)
