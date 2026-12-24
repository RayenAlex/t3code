# Antigravity

T3 Code runs Google's official Antigravity ACP agent on your selected environment, with a T3-managed CLI installation and sign-in separate from your terminal or IDE.

## Set up Antigravity

Click **Set up** next to Antigravity on the Welcome page. It turns Antigravity on, installs Google's Antigravity CLI, then starts Google sign-in. If Google's installer fails or your platform has none, T3 Code downloads its managed runtime instead.

To set it up from Settings:

1. Open **Settings → Providers** (web or desktop), choose your environment, and enable **Antigravity**.
2. If you do not already have a compatible `agy` on `PATH`, install the managed runtime (requires 1.25+ GiB free disk space; supports macOS Apple Silicon/Intel, Linux x64/ARM64 glibc/musl, and Windows x64/ARM64). Skip this step when a compatible `PATH` runtime is active.
3. Click **Sign in** and complete browser sign-in. Wait for T3 Code to confirm access and load models. (Once installed, you can also sign in from mobile.)

- **Remote sign-in**: Paste the temporary code (or full URL) from Google's completion page into T3 Code's code field.
- **Manual binary**: T3 Code prefers a compatible `agy` on `PATH` and falls back to the managed runtime. To pin a specific executable, install [Antigravity CLI](https://antigravity.google/docs/getting-started) and set **Binary path**.
- **Updates**: Outdated standalone `PATH` installs (writable native `~/.local/bin/agy` or `%LOCALAPPDATA%\agy\bin\agy.exe`, updated via `agy update`) and managed runtimes update with your other providers from the sidebar **Update** button (see [Updating](updating.md)) or provider settings; package-managed, wrapped, read-only, or custom-path installs must be updated manually. T3 Code requires Antigravity **1.5.1+** (1.5.22+ recommended); running managed threads finish on their original runtime.

### Sign-in methods

Choose **Sign-in method** in the Antigravity instance settings:

| Method                         | Credentials                                                             |
| ------------------------------ | ----------------------------------------------------------------------- |
| **Google account**             | Personal Google browser sign-in                                         |
| **Gemini Enterprise**          | Browser sign-in, GCP project, and GCP location                          |
| **Gemini API key**             | API key (no browser required)                                           |
| **Agent Platform / Vertex AI** | API key, or GCP project + location with Application Default Credentials |

API keys are stored outside `settings.json`, and ambient `GEMINI_API_KEY` / Google env vars do not override the instance's configured method.

## Models, planning, and goals

- Models (including Claude and GPT when included in your plan) and thinking levels come from your Antigravity account.
- Use `/plan` for planning, `/compact` to summarize (if supported by your runtime), or `/clear` for a fresh session.
- **Edit from here** starts a fresh Antigravity session with the kept conversation history.
- **Native goals**: Send `/goal <objective>` when supported by your runtime. Use **Stop** to interrupt, then tell Antigravity to stop pursuing it before starting new work (`pause`/`resume`/`clear` are not supported).
- **Subagents**: Batched subagent activity is inspectable read-only via **Subagent work** (**Work** on mobile).
- Antigravity creates empty `.gemini/skills` and `.agents/skills` directories in workspaces on start (untracked by Git).

### Skills and attachments

- **Project skills**: Loaded in priority order from `.gemini/skills`, `.agents/skills`, then `.agent/skills`.
- **Global skills**: Loaded from `~/.gemini/config/skills` or `~/.gemini/antigravity-cli/skills` (list `~/.agents/skills` in `~/.gemini/config/skills.json` or `.agents/skills.json` to include it).
- **Global rules**: `~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md` and the rule files in `~/.gemini/config/rules` apply to every Antigravity thread.
- **Global MCP servers**: Servers in `~/.gemini/config/mcp_config.json` are available in Antigravity threads. A new session gives its profile MCP servers up to 10 seconds to finish starting before the first turn. While that file lists servers, Antigravity does not write titles or commit messages, so T3 Code uses another provider for them when one is ready.
- **Attachments**: Images go directly to the model; PDFs and text files load as documents; videos and other files pass a saved file path (supported videos go natively to Gemini models). Audio goes directly when your Antigravity version accepts audio input and the file is AAC, FLAC, MP3, M4A or MP4 audio, OGG, WAV, or WebM. Each audio file can be up to 20 MiB, and images, audio, and documents in one message share a 50 MiB limit. Audio that does not meet these limits passes a saved file path.

## Multiple accounts and removal

Add a separate Antigravity instance in **Settings → Providers** for each Google account (runtimes are shared on disk).

| Action                              | Effect                                                                  |
| ----------------------------------- | ----------------------------------------------------------------------- |
| **Disable**                         | Stops sessions; keeps saved login and history.                          |
| **Sign out** (or `/logout` in chat) | Stops sessions and removes saved login; keeps history.                  |
| **Remove downloaded runtime**       | Deletes shared runtime after instances are disabled; keeps credentials. |

## Usage and troubleshooting

- With a Google sign-in, Antigravity 1.5.22+, and [usage access](./usage.md) allowed, **Usage → Limits** shows your Gemini and Claude/GPT allowances, read with `agy usage` from the instance's sign-in. **Usage** shows tokens and cost from Antigravity's local history.
- Use **Refresh provider status** (web/desktop) or **Refresh models** (mobile) to reload models and access.
- For `SUBSCRIPTION_REQUIRED` or account restriction errors, see [Google's account plans](https://antigravity.google/docs/plans).

## Experimental Orchestrator relay

Use a separate Antigravity instance with the T3-managed runtime and **Google account** sign-in. In web or desktop, open the instance's **Runtime** settings and choose an **Orchestrator relay** mode. Relay and direct mode have separate sign-in and native conversation storage. Do not switch modes on an instance with active work; use a new thread for the relay.

Relay mode always runs on the **T3-managed Antigravity runtime**, unlike normal mode which prefers a compatible `agy` on `PATH`. Leave **Binary path** empty when relay is on: a custom path prevents the instance from starting, and a `PATH` `agy` is never used as a fallback. If only a `PATH` `agy` is installed, click **Install** in the instance's setup section in web or desktop first; installing from settings runs T3's managed download rather than Google's `PATH` installer.

- **Off** (default): T3 does not start the relay; the instance uses the official runtime as before.
- **External only**: Set a model ID, OpenAI-compatible API base URL, API format, and any required API key for each role, or set **Executor source** to **Connected T3 agent** to reuse a non-Google provider already configured in T3 Code. Google sign-in and model catalogue lookups still go to Google; model generation goes to the configured non-Google models.
- **Google + external (advanced)**: Pick **Google account catalog** for a role and choose a standalone Google model (or enter its exact model ID if no Google catalog is loaded yet), and use an external API or **Connected T3 agent** (Claude with API key or custom endpoint, Codex, another direct Antigravity instance, Grok with `XAI_API_KEY`, or a T3 model API) for the executor. Both providers can receive conversation text and handoff summaries. Cross-provider tool calls, results, attachments, and private reasoning are removed, but a plan or summary can still include sensitive text. Use only with an account and data you are authorized to share with both services.

After saving both roles, sign in to the separate relay profile and refresh models. In a new thread, choose **Orchestrator (custom)**. The API base URL must use HTTPS, except for HTTP on loopback. This preview supports text and function tools over Chat Completions or Responses; it does not import AGY Lab account or model settings. The native protocol is version-specific, and an unrecognized operation fails instead of falling back to another provider. The relay restricts the runtime’s proxy traffic; it is not a network sandbox for commands or tools.
