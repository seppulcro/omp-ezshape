# omp-ezshape

An [omp](https://omp.sh) plugin for building composer shapes from a JSON config instead of code, with a
debug overlay that shows the whole layout as nested boxes and every option you can place, with previews.

![An ezshape status line: working step, model and tok/s on the left, cost and context on the right](docs/status-line.png)

## Install

```sh
omp plugin install github:seppulcro/omp-ezshape
```

Create `~/.omp/agent/ezshape.json` (example below), restart omp, then pick the shape in
`/settings → Appearance → Composer Shape`.

## Config

Each entry under `shapes` becomes a composer shape. The keys follow omp's own names:

```json
{
	"shapes": {
		"ez-main": {
			"label": "EZ Main",
			"description": "Status line row above the prompt",
			"gutter": "❯ ",
			"statusLine": {
				"leftSegments": ["workingMessage", "model", "token_rate", "session_name"],
				"rightSegments": ["cost", "context_pct"]
			},
			"bottom": { "left": ["pinnedAgents"], "right": [] }
		}
	}
}
```

| Key | Where it draws |
|---|---|
| `statusLine.leftSegments` / `rightSegments` | One status line row above the prompt (`statusAttachment: "top-band"`), left and right |
| `bottom.left` / `bottom.right` | The rule under the prompt |
| `gutter` | Text before the first prompt row |

**Values:**

- **Status line segments**: any of omp's segment ids, e.g. `model`, `path`, `git`, `token_rate`, `cost`,
  `context_pct`, `session_name`, `usage`. The debug overlay lists all of them with a preview.
- **Items**, usable in the status line lists and in `bottom`:
  - `workingMessage`: spinner, the current step's intent and elapsed time while the main agent works
  - `pinnedAgents`: number and names of running subagents (turns off omp's own pinned-agents list)
  - `text:<anything>`: fixed text

Edits to `ezshape.json` apply live. A new shape id needs an omp restart.

## Debug overlay

![Debug overlay: the layout as nested boxes, then every item and segment with a preview](docs/debug-overlay.png)

Press **Ctrl+Alt+W** with an ezshape shape selected. The overlay draws over the transcript, so nothing underneath
moves. It shows:

- The whole layout top to bottom as nested boxes: transcript, `setWidget · aboveEditor`, omp's working row,
  pinned agents, `top()` with both status line lists, `row()` (gutter, editor text, composer hint), `bottom()`
  and `setWidget · belowEditor`. Regions omp draws itself are labelled with the setting or API that changes them.
- Every item and status line segment with a preview (segment previews are omp's own samples).

↑/↓, j/k, PgUp/PgDn and Space scroll. Esc or q closes it.

## Settings

Shown in `/extensions` and with `omp plugin config list omp-ezshape`:

| Key | Default | Description |
|---|---|---|
| `debugShortcut` | `ctrl+alt+w` | Opens the debug overlay |

Change it with `omp plugin config set omp-ezshape debugShortcut <chord>`, then restart omp.

## How it changes your settings

omp's status line reads only saved settings and ignores runtime overrides, so while an ezshape shape is selected
it writes these to your global `config.yml` through omp's settings API:

- `statusLine.preset` (set to `custom`)
- `statusLine.leftSegments` and `statusLine.rightSegments`
- `display.pinnedAgents` (set to `off` when the shape uses `pinnedAgents`)

Your previous values are saved in `~/.omp/agent/ezshape-state.json` and restored when you pick any other shape.

## Limits

- omp's working row (the line above the prompt while the agent works) is drawn by omp itself. Extensions can only
  change its text (`ctx.ui.setWorkingMessage`), not move or hide it.
- Segment previews use omp's internal gallery samples (`cli/gallery-fixtures/segments`), which aren't part of
  the documented API. If an omp update moves them, the overlay lists segment ids without previews.
