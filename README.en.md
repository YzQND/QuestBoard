![QuestBoard](docs/questboard.svg)

<div align="center">

**A local game development board. Choose an agent per ticket and review what ships.**

**[Download](https://github.com/YzQND/QuestBoard/releases/latest)**　 ·　 [Quick start](#quick-start)　 ·　 [User guide](docs/guide.en.md)　 ·　 [简体中文](README.md)

</div>

Give player movement to Codex, ask Claude Code to tune the camera and review the level yourself. Each ticket keeps the reference art, work log, delivery screenshots and feedback from every revision together.

[![Isles Above the Clouds sample board, from open tickets to completed work](docs/board-en.png)](docs/board-en.png)

## Quick start

**Windows**　Install [Node.js 24+](https://nodejs.org/en/download) with npm. Download `QuestBoard-*.zip` from [Releases](https://github.com/YzQND/QuestBoard/releases/latest), extract it and double-click **`Start-QuestBoard.cmd`**. The first launch downloads dependencies and opens the [local board](http://127.0.0.1:4317/).

<details>
<summary>Run from source</summary>

```sh
git clone https://github.com/YzQND/QuestBoard.git
cd QuestBoard
npm ci --omit=dev
npm start
```

For subsequent launches, run `npm start` in the project folder. Press `Ctrl+C` to stop.

</details>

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
