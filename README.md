<div align="center">

<img src="assets/banner.png" alt="otherside cli" width="720">

![status](https://img.shields.io/badge/status-1.3.0-EC4899?style=for-the-badge&labelColor=1a1a2e)
![typescript](https://img.shields.io/badge/typescript-5+-51158C?style=for-the-badge&logo=typescript&logoColor=white&labelColor=1a1a2e)
![license](https://img.shields.io/badge/license-MIT-51158C?style=for-the-badge&labelColor=1a1a2e)

<img src="assets/demo.gif" alt="otherside demo" width="720">

### _a shell for the reversed world._
Terminal coding agent for Anthropic, Codex, Antigravity, AWS Bedrock, Google Cloud, xAI, Kimi, DeepSeek, MiniMax, Z.AI, OpenCode Go, and self-hosted LLMs.

**Privacy. Control. Provider choice.**

<a href="https://apps.apple.com/app/id6769261609"><img src="assets/app-store.svg" alt="App Store" height="40"></a>
<a href="https://play.google.com/store/apps/details?id=dunamis.otherside"><img src="assets/google-play.svg" alt="Google Play" height="40"></a>

[**Overview**](#overview) · [**Multi-provider agents**](#multi-provider-agents) · [**Voice**](#voice) · [**Computer Use**](#computer-use) · [**Install**](#installation) · [**Operation**](#operation) · [**Providers**](#providers) · [**Contributing**](#contributing)

</div>

## Overview

Otherside is an open-source terminal coding agent built as a single-executable Bun binary. It runs interactive TUI sessions, non-interactive script runs, and multi-agent workflows across cloud and self-hosted LLMs. Its terminal renderer writes rows directly to keep live output separate from settled scrollback.

## Multi-provider agents

> **Multi-provider is off by default.** Turn it on in `/config` (Agents → Multi-provider).

While it is off, delegated Agent and Workflow tasks stay on the session's provider and may pick another of its models with `model`. While it is on, they may pin any available provider + model pair from the catalog (`provider` + `model`); an explicit pin is literal and fails rather than substituting another route.

- Candidates are checked against credentials and remaining quota on each launch; a task whose provider is out of quota stops with the quota message and its reset time.
- The same setting lets a fork run on another provider/model. The CLI asks you to approve the extra cost first.
- Manage concurrent and delegated work with `/parallel`, `/fork`, and `/workflows`.

## Voice

Run `/voice` to start or end a spoken conversation with the session's model. The conversation stays in the session, so the model can use it later.

- Works with an Anthropic, Codex, or Antigravity account sign-in, when the account has access to voice.
- Pick the microphone, speaker, voice, and turn-taking in `/config` (Voice).
- Calls are tested on macOS. The Linux and Windows builds include voice, but no call has been tested there yet.

## Computer Use

On macOS 14 or later, run `/computer-use` in a local terminal to let the agent work on your screen. It starts off, asks before sensitive actions, and needs the macOS permissions it shows you. `/computer-use stop` interrupts a task and `/computer-use off` turns it off.

## Installation

Install the prebuilt release binary. Bun or Node are not required.

### macOS & Linux

```bash
curl -fsSL https://othersidecli.com/install.sh | bash
```

- Supports macOS (Apple Silicon, Intel) and Linux (x64, arm64).
- Installs `otherside` to `~/.local/bin`, verifies the SHA-256 checksum when `shasum` or `sha256sum` is available, and adds the install directory to your shell profile `PATH`.

### Windows

```powershell
irm https://othersidecli.com/install.ps1 | iex
```

- Supports 64-bit Windows (x64).
- Installs `otherside.exe` to `%LOCALAPPDATA%\Programs\otherside` and adds it to your user `Path` (restart your terminal after install).

### Install options

Pin a release (`OTHERSIDE_VERSION`) or change the target directory (`OTHERSIDE_INSTALL_DIR`):

```bash
OTHERSIDE_VERSION=v1.3.0 OTHERSIDE_INSTALL_DIR=/usr/local/bin bash -c "$(curl -fsSL https://othersidecli.com/install.sh)"
```

```powershell
$env:OTHERSIDE_VERSION = "v1.3.0"
$env:OTHERSIDE_INSTALL_DIR = "$env:USERPROFILE\bin"
irm https://othersidecli.com/install.ps1 | iex
```

### Verify and launch

```bash
otherside --version
otherside
```

First run walks you through provider login.

## Operation

```bash
# Interactive TUI (default)
otherside

# Resume a saved session for the current project
otherside --resume <session-id>
otherside -c   # most recent session in this cwd

# One-shot run (scripts, CI, cron)
otherside -p "refactor the session loader to use the shared path helper"

# Pipe stdin
cat logs.txt | otherside -p "find the stack trace that caused the segfault"

# Skip permission prompts
otherside --yolo

# Work in a new git worktree
otherside --worktree

# Bring in Claude Code sessions, project by project
otherside import --help
```

Inside a session, `/remote` links the phone app and `/help` lists every command.

## Providers

```bash
otherside --provider deepseek
otherside --provider codex --model gpt-6.3-astra
otherside --provider openai --model <your-model>
```

| Provider | Slug | Auth | Default model | Models & notes |
|---|---|---|---|---|
| Anthropic | `anthropic` | OAuth, API key, or Amazon Bedrock | `claude-opus-5-6` | Opus 5.6/5.5/4.8/4.7/4.6, Sonnet 5.6/5.5, Haiku 5.5, Fable 5.2, Mythos 5.2 |
| Codex | `codex` | OAuth or API key | `gpt-6.3-astra` | GPT-6.3 Astra, GPT-6.2 Sol, GPT-6.2 Astra, GPT-6.1 Sol, GPT-6 Astra, GPT-6 Sol Daybreak, GPT-6.1 Terra, GPT-6 Luna |
| Antigravity | `antigravity` | OAuth | `gemini-4-hydrogen` | Gemini 4 Neon, Gemini 4 Carbon, Gemini Helium, Gemini 4 Hydrogen, Claude Opus 5.5, Claude Sonnet 5.5 |
| AWS Bedrock | `aws-bedrock` | IAM Identity Center, Bedrock API key, or AWS access key | `claude-opus-5-5` | Claude Opus 5.6/5.5/4.6, Sonnet 5.6/5.5, Fable 5.2, Haiku 5.5, GLM 5.4. Your AWS account must have access to the model. |
| Google Cloud | `google-cloud` | gcloud login or Gemini API key | `gemini-4-neon` | Gemini 4 Neon, Gemini 4 Carbon, Gemini 3.5 Flash, Claude, Muse Wonder 1.0, DeepSeek V4.1 Flash. What you can use depends on the sign-in and project. |
| xAI | `xai` | OAuth | `grok-4.7` | Grok 4.7, Grok 4.6, Grok Composer 2.5 Fast |
| Kimi | `kimi` | API key | `k3` | Kimi K3, K2.7 Code, K2.7 Code HighSpeed |
| DeepSeek | `deepseek` | API key | `deepseek-v4-pro` | DeepSeek V4.1 Flash, V4 Pro, V4 Flash |
| MiniMax | `minimax` | API key | `minimax-m3.1-flash` | MiniMax M3.1 Flash, M3, M2.7 (legacy) |
| Z.AI | `zai` | OAuth or API key | `glm-5.3` | GLM-5.4, GLM-5.3, GLM-5.3-Flash, GLM-5.2, GLM-5-Turbo |
| OpenCode Go | `opencode-go` | OAuth or API key | `kimi-k3.1-pro` | Models of the OpenCode Go plan, among them Kimi, DeepSeek, GLM, MiniMax, and Qwen |
| OpenAI Custom | `openai` | API key + base URL | (custom) | Any OpenAI-compatible endpoint (LM Studio, llama.cpp, vLLM, TGI) |

Sign in or out from the TUI:

```text
/login [provider]
/logout [provider]
```

Most providers can hold more than one sign-in, each with its own usage. Antigravity, AWS Bedrock, and Google Cloud hold one.

### Important: Antigravity

Using `antigravity` through a third-party client may violate Google's Terms of Service.

## Contributing

TypeScript + Bun (canary, the version CI uses). Before opening a PR, run `bun run typecheck`, `bun run lint`, and `bun run test`.

For security details and reporting, see our [**Security Policy**](https://github.com/daanielcruz/otherside-cli/security).
