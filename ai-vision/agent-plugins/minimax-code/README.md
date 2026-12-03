# Ant AI Vision for MiniMax Code (Beta)

Connect local MiniMax Code terminal and desktop sessions to an Ant AI Vision space. The Agent Market entry offers a terminal installer and a desktop ZIP. Both install the same native tool hooks. The desktop ZIP also includes a Mini App for authorizing collection without installing either CLI.

## Source deployment

From the repository root, build the Beta plugin into the deployment's plugin directory.

```sh
python3 ai-vision/agent-plugins/scripts/build_plugins.py \
  --agent minimax-code --output "${AIVISION_PLUGIN_ARTIFACTS_DIR:-ai-vision/agent-plugins/dist}"
```

Run `manage.py configure_third_party_agents --endpoint <SigNoz URL>` in the backend environment. In the target space's Agent Market, open **MiniMax Code**, marked with the **Beta** badge. The existing one-use installation grant is exchanged for a credential scoped to that space and Agent.

![MiniMax Code market card with its app icon and Beta badge](docs/market-card.png)

For an existing deployment, rebuild the plugin artifacts and run the same configuration command to refresh the Agent Market label. Existing space bindings and Agent product identities are reused.

## Terminal

Use the installation command in Agent Market with MiniMax Code CLI v0.7.2 and a configured model. In a new session, check that **Ant AI Vision Observer Hooks (Beta)** is enabled under `/plugins`. The native plugin observes ordinary interactive and bare `mcode exec` turns in the bound profile.

Legacy SpaceKey installations collect through the managed launcher only. Native terminal hooks and the desktop observer require an Agent credential scoped to the profile's space and Agent. To upgrade, open **Agent Market → MiniMax Code → Terminal** and run its installation command for the same profile.

For interactive sessions and bare `mcode exec`, choose the profile's collection mode with `aiv connect minimax-code --collection-mode privacy` or `--collection-mode full`. MiniMax Code v0.7.2 filters shell environment variables before invoking hooks. The managed launcher accepts `AIVISION_COLLECTION_MODE` for an individual run on a CLI-installed binding. Rebinding the profile stops delivery of unfinished tasks from the previous binding.

The terminal installer also prints a launcher for headless work. It uses the host's structured stream, model phase diagnostics and committed responses. For example:

```sh
~/.minimax/aivision/minimax-code/run --cwd /path/to/project "Read README.md and count its lines."
~/.minimax/aivision/minimax-code/run --cwd /path/to/project --session SESSION_ID "Read a second file."
```

On Windows x64, use the `node.exe` command printed by the installer. It works in PowerShell with the default Restricted execution policy. For the default profile, run:

```powershell
node.exe "$env:USERPROFILE\.minimax\aivision\minimax-code\run.mjs" --cwd "C:\path\to\project" "Read README.md."
```

Use Ctrl-C for headless tasks and the host's **Esc stop** control in the interactive terminal. Native hooks and the launcher coordinate delivery when both observe a turn.

## Desktop

For a new Desktop authorization on a remote deployment, configure HTTPS for both the Agent Market address (`AIVISION_PUBLIC_BASE_URL`) and the telemetry destination (`AIVISION_OTLP_INGEST_ENDPOINT`). The Mini App also accepts HTTP on a loopback address for a local deployment. The Desktop tab identifies which setting needs attention. The ZIP and setup instructions remain available so a profile already connected through an Agent Market terminal installation can reuse its scoped credential.

1. In Agent Market, open **MiniMax Code** and choose **Desktop app**. Download the plugin ZIP and check its SHA-256. Extract **both** folders, `aivision-minimax` and `aivision-minimax-desktop`, into the active MiniMax profile's `plugins/` directory (normally `~/.minimax/plugins/` or `%USERPROFILE%\.minimax\plugins\`).
2. Restart MiniMax Code Desktop and enable both plugins. Open **Mini App → Installed**, then select **Ant AI Vision for MiniMax Code (Beta)** and choose **Use**. The desktop observer uses the host's `session.read` permission, available in Desktop 3.1.6 and later. The hooks require a `node` executable with the built-in `node:sqlite` module on the desktop application's PATH (Node.js 22.13+).
3. If the same profile already has an Agent Market terminal binding, select **Start desktop observer** in the Mini App. For a new binding, select **Generate installation authorization** on the market's **Desktop app** tab, then **Copy installation authorization**. Paste the JSON in the Mini App, select **Review destination**, check the space, ingest endpoint and collection mode, then select **Enable collection**.
4. Run a local conversation in MiniMax Code. In Ant AI Vision, open **MiniMax Code** and select **Agent traces**. To see a desktop cancellation, keep the Mini App running and use the client's **Stop** control.

A binding created in the Mini App resumes its desktop observer when you reopen the panel. With a binding created by the CLI, select **Start desktop observer** each time you open the Mini App to receive live Stop events. If an active observer stops, select **Restart desktop observer**. The native hooks continue to work with the Mini App closed.

The [authorization screen](docs/desktop-authorization.png) and [connected screen](docs/desktop-connected.png) show the packaged Mini App in Chromium with a local test grant and a simulated MiniMax observer.

MiniMax CLI v0.7.2 skips an entire plugin when its Mini App declares `session.read`. Keeping the desktop panel in a companion folder lets a CLI and a desktop client share the same profile and collector. The Beta ZIP is available from deployments that build the plugin explicitly. Install both folders from that one download. The terminal-only installer installs just the hooks.

## Distribution

The public [MiniMax Plugin Marketplace submission guide](https://agent.minimax.io/docs/code/agents/plugin-submission) accepts Skills, MCP servers and Connector Apps, and explicitly excludes hook manifests and hook JSON. This Beta is distributed through the Ant AI Vision Agent Market. A collector with hooks needs an agreed intake path with MiniMax before it can be listed. The [desktop Mini App community](https://github.com/MiniMax-AI/MiniMax-Code-MiniApps/blob/main/CONTRIBUTING.md) separately accepts self-contained packages by pull request. Its review calls for explicit disclosure of session access and network destinations. A community contribution and an official Marketplace listing have separate review paths.

## Data & access

The Mini App requests read-only session observation. It records IDs and turn lifecycle events. It exchanges the one-use grant with the selected Ant AI Vision base URL and shows the resulting ingest destination. Desktop-created bindings start in Privacy mode. Privacy redacts prompt, reply and tool content. A terminal installation configured for Full collection also exports that content. Disable the native hooks in MiniMax to stop hook collection. Removing a desktop-created binding disconnects every observer sharing it.

For turns seen by a hook or the Mini App, the collector checks the host's committed outcome in the profile's local runtime database and reads the matching session's committed responses for per-request model and cache Tokens. These host data formats are version-specific. The collector keeps binding-scoped delivery state and tool IDs, names and timing under `aivision/minimax-code/native/`; credentials stay outside the plugin folders. The gateway authenticates the scoped ingest token and assigns the authoritative resource identity. The observer does not start model requests.

Generation and tool spans are siblings under the turn. Native hooks do not expose a provider request-start event. When a user stops streaming before the host commits an assistant record, native observation can establish a cancelled turn only. The managed launcher can additionally close the observed model phase with missing usage. An interrupted tool retains the previously committed model calls and their actual Tokens.

Desktop 3.1.19 can persist an aborted assistant response during streaming. Ant AI Vision then shows a cancelled model span and marks unreported usage as missing. In the real desktop Stop tests, MiniMax omitted the request duration from one model record per interrupted turn. The collector leaves that duration unavailable. Using the desktop row's update time would include tool execution or the delay before cancellation. Those two spans trigger Weaver Guard's `llm_missing_duration` rule.

## Tested environment

MiniMax Code Desktop 3.1.19 on macOS was tested with the native Mini App and tool hooks. The read-only session permission requires MiniMax Code 3.1.6 or later. On Windows x64 the signed 3.1.19 client was tested through startup; binding in an authenticated native session is still pending. The terminal qualification uses the official CLI v0.7.2.

## Verification

`aiv agent status minimax-code` checks the managed collector against the downloaded package and verifies the launcher and registered native plugin files. Older receipts without managed package checksums show **Installation files: unverified**. Run the installation command again to verify those files.

For an initialized profile, status queries MiniMax Code's local plugin list. Disabling `aivision-minimax@local` changes **Native hook** to **disabled** and the managed launcher can still collect its own runs. If a plugin ZIP has been extracted into an unused profile or the host cannot report its state, the native hook shows **unverified**. JSON output exposes this value as `native_hook_status`.

Status reports the credential for native collection separately in `native_collection_authorization`. A SpaceKey profile reports `requires_agent_grant` even if the host enabled the hook. The Mini App shows the [launcher-only setup](docs/desktop-spacekey.png) and directs the user to the Agent Market terminal installation to authorize native collection.

Run `npm test` in this directory. The candidate workflow builds both artifacts, verifies their common collector files, and exercises a packaged CLI against a loopback provider. The deployed acceptance harness supports `--native-hooks` for direct `mcode exec` and performs a scoped Ant AI Vision readback after two tool turns and two interruption scenarios. On native Windows, `npm run build` and `python tests/test_windows_minimax_console.py` exercise console cancellation with a synthetic host. Desktop Mini App contract tests emulate the host. See [PR #61](https://github.com/antgroup/ai-vision/pull/61) for separate real-client and real-model results.

The hosted Windows Desktop job verifies the signed vendor executable and its native startup screen. Its receipt records Mini App binding as blocked when the host asks for sign-in. On a Windows test machine with an authorized MiniMax account, run `../tests/native_agent_e2e/minimax_windows_desktop.py` with `--wait-for-sign-in 180` to exercise the embedded Mini App with a loopback Ant AI Vision grant. Use `--help` for inputs and sign in through the isolated Desktop window.
