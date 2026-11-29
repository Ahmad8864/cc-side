# Contributing

Keep the side chat small. Fix a specific problem, include a regression check when
behavior changes, and avoid adding settings for behavior that can have one good default.

Bun is needed only for development and building releases.

```sh
bun install --frozen-lockfile
bun run check       # formatting, types, tests; no Claude account required
bun run validate    # Claude's mod loader checks
bun run format      # apply formatting
bun run dev         # run the source plugin
```

## Code layout

- `hooks/register.tsx`: the hooks, the engine calls behind `Host`, and the bridge client.
- `hooks/side-chat.ts`: the side chat's helper lifecycle, polling, send acknowledgements, and
  the commands the pane runs itself (`/insert`, `/copy`, `/refresh`, `/stop`, `/close`).
- `hooks/pane.tsx`: the pane's layout: header, transcript, notices, and the composer's place.
- `hooks/transcript.tsx`: messages and tool rows.
- `hooks/permissions.tsx`: approvals and Claude's questions.
- `hooks/composer.tsx`: the composer: Claude's multiline `Input`, the menu and history
  around it, and keeping the focus ring on its element.
- `hooks/activity.tsx`: the `Client` that animates the activity line.
- `bridge/conversation.ts`: the Agent SDK session, commands, and streamed events.
- `bridge/instructions.ts`: what the side's Claude is told besides the user's messages.
- `bridge/sdk-options.ts`: how the side's Claude runs: fork, environment, and security settings.
- `bridge/server.ts` and `start.ts`: local authenticated HTTP and process lifetime.
- `bridge/platform.ts`: what differs by operating system: finding main's Claude and ending processes.
- `shared/`: protocol types, commands, model labels, and pure text/layout operations.
- `types/`: Claude's generated Mods declarations (see its upstream note before updating),
  and `cc-side.d.ts`, the contract declaring the session state kept across hot reloads.

The SDK runs the main session's Claude binary; it is not bundled with the plugin.
It forks a saved message with persistence disabled. Tools execute through Claude's
normal loop.

`types/claude-code.d.ts` holds the Mods declarations that Claude Code writes for a
plugin it loads. After upgrading Claude, run `bun run types:update`, then
`bun run check` and `bun run validate`. The update loads an empty plugin with a
temporary configuration and makes no model request, so it needs no account. The
daily `Update Claude Mods types` workflow runs it against the latest published CLI
and opens or updates a PR, after the same checks, when that version changes.

The bridge listens on loopback with a random bearer token; it exits when the pane
stops heartbeating or the parent exits.

Keep engine calls in the registered hook module: Claude's validator will not
follow `$` into imported helpers, so other modules reach the engine through `Host`.
The composer is Claude's own `Input`, so typing, pastes and the caret are the engine's.
It is drawn again, under a new key, only when the text is set from the hook (a send,
a menu pick, a history step), so the caret lands at the end. Up and Down leave the
field by its first and last rows; the `ui.focus` hook reads those moves as history
steps. The engine keeps the focus ring by position, so an element appearing above the
ring would move it, and keys typed on a Button go to main's prompt: `keepRing` lands
it back on its element after each drawing.

## Terminal checks

Unit tests do not prove terminal focus or rendering. For input, layout, or lifecycle
changes, use a synthetic session in the real PTY harness:

```sh
python3 -m venv work/venv
work/venv/bin/pip install -r scripts/requirements.txt
work/venv/bin/python scripts/terminal.py serve work/smoke
# In another terminal:
work/venv/bin/python scripts/polish.py work/smoke
work/venv/bin/python scripts/terminal.py quit work/smoke
```

The smoke check consumes two short Claude turns. It covers typing, pasting, multiline
input, sends, follow-ups, activity, and closing/reopening. Set `CC_SIDE_CLAUDE` to run it
against another Claude Code, such as the oldest supported one. Test artifacts stay in ignored
`work/`. `CC_SIDE_TRACE` records conversation contents; use it only with synthetic
inputs. Captures render recorded terminal cells, not native window screenshots.

`/side stats` totals the side's prompt-cache reads and writes, to check that a side chat
reuses main's cache; with `CC_SIDE_TRACE` set, it also records a full snapshot.

## Releases

Bump `version` in `package.json` and `.claude-plugin/plugin.json`, then run
`bun run check`, `bun run validate`, and `bun run build`. `dist/` contains the
plugin ZIP, SHA-256 checksum, and marketplace catalog. The ZIP contains no
`package.json`, lockfile, or dependencies to install.

Commit the change, then use `claude plugin tag --push` to create and push the
`cc-side--v<version>` release tag. GitHub Actions builds the ZIP, checks its
helper on Node and Bun, then publishes the ZIP and catalog and updates
`.claude-plugin/marketplace.json` on `main`. A manual run of the workflow builds
and checks without publishing. Users add `Ahmad8864/cc-side` through Claude's plugin manager;
the catalog points to the release ZIP and its checksum.

To exercise a release with the PTY harness, set `CC_SIDE_PLUGIN_DIR` to the
absolute `dist/plugin` path and `CC_SIDE_CLAUDE` to the installed Claude executable.
Set `CC_SIDE_TEST_PATH` to a PATH that holds only Node or only Bun to test the
helper on each runtime. The archive format is documented in
[Claude's marketplace guide](https://code.claude.com/docs/en/plugin-marketplaces#zip-archives).
