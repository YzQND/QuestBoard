<div align="center">

<img src="public/mark.svg" width="64" height="64" alt="">

# QuestBoard

**A local game development board for you and your coding agents.**

[简体中文](README.md) · **English**

[![Download](https://img.shields.io/github/v/release/YzQND/QuestBoard?label=Download&color=6355e9&style=flat-square)](https://github.com/YzQND/QuestBoard/releases/latest)
[![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-398459?style=flat-square)](https://nodejs.org/en/download)
[![MIT](https://img.shields.io/badge/License-MIT-53637d?style=flat-square)](LICENSE)

[Quick start](#quick-start)　·　[User guide](docs/guide.en.md)　·　[Agent setup](docs/RUNNERS.md#english)　·　[Report an issue](https://github.com/YzQND/QuestBoard/issues)

</div>

![QuestBoard sample project showing tickets at each stage of development](docs/board-en.png)

## Quick start

1. Install [Node.js 24 or later](https://nodejs.org/en/download) with npm on PATH.
2. [Get the latest release](https://github.com/YzQND/QuestBoard/releases/latest) and extract the attached `QuestBoard-*.zip` into a writable folder.
3. On Windows, double-click **`Start-QuestBoard.cmd`**. The first launch downloads dependencies and opens the [local board](http://127.0.0.1:4317/).

Explore the sample project without installing Git, a game engine or an agent. Keep the terminal open while you work. Press `Ctrl+C` to stop.

<details>
<summary>Run from source</summary>

Run these commands in the repository root. On subsequent launches, just run `npm start`.

```sh
npm ci --omit=dev
npm start
```

</details>

## From brief to review

> **Adjust the follow camera near cliffs**<br>
> Pull back as the player approaches an edge so the next landing spot comes into view. Restore the original distance when they step away. Attach before and after screenshots from the same position.

| Step | What to do |
| --- | --- |
| **Connect a project** | Click the project name → New project. Choose an existing folder or enter a name, engine and genre to generate a setup ticket. |
| **Assign the ticket** | Add references and acceptance criteria. Claim it yourself or select Codex, Claude Code, Google Antigravity or another provider. Review permissions and enable scheduling. |
| **Review the result** | Compare the landing spot and camera distance in both images. Request changes on the original ticket to keep each round of feedback together. |

Choose an engine per project and an agent per ticket. Data stays on your machine until shared. Only link trusted projects. Dispatch can modify files and consume account credits.

## Explore

- [Unreal Engine, Unity and Godot](docs/guide.en.md#game-engines-and-agent-providers) · [Project setup](docs/guide.en.md#add-a-project)
- [Agents and ACP](docs/RUNNERS.md#english) · [External MCP clients](docs/MCP.md#english) · [Agent handbook](QuestBoardForAgent.md)
- [Parallel development](docs/guide.en.md#parallel-development-and-review) · [Data and preview mode](docs/guide.en.md#data-and-settings)
- [Development and tests](docs/guide.en.md#development-and-tests) · [Write an adapter](docs/ADAPTERS.md#english) · [MIT license](LICENSE)
