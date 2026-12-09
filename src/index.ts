// ezshape: composer shapes built from a config file instead of code.
//
// Every entry of ~/.omp/agent/ezshape.json "shapes" becomes a composer shape (pick it in /settings ->
// Appearance -> Composer Shape). Config keys follow omp's names:
//
//   aboveEditor / belowEditor     where other extensions' ctx.ui.setWidget output renders (shown in debug view)
//   statusLine.leftSegments       segment ids or items; the status line row's left section
//   statusLine.rightSegments      segment ids or items; its right section
//                                 (top(): statusAttachment "top-band", one row above the prompt)
//   (row)                         row(): gutter + editor text + composerHint
//   bottom.left / bottom.right    items drawn by the shape's bottom() rule
//
// Rule items use omp's names: "workingMessage" (the working row: spinner + elapsed while the main agent runs,
// what ctx.ui.setWorkingMessage labels), "pinnedAgents" (live subagents, the display.pinnedAgents list),
// "text:<anything>". Segment ids are omp's own (statusLine.*Segments values, read from the settings
// registry). Items placed in a statusLine list are published with ctx.ui.setStatus and drawn by omp's `status`
// segment at that spot (once per list, together with other extensions' statuses).
// Placing "pinnedAgents" hides omp's own pinned-agents list while the shape is active.
//
// The debug view (debugShortcut, default Ctrl+Alt+W) is an overlay over the transcript: the whole layout as
// nested boxes (omp-owned regions included, labelled with the API that changes them), then every item and
// segment with a preview. Nothing under it moves. Change the chord with
// `omp plugin config set omp-ezshape debugShortcut <chord>`, then restart.
// Edits to ezshape.json apply live; a new shape id needs an omp restart (shapes register at startup).
import { existsSync, readFileSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
// omp's own per-segment previews (the samples its status-line gallery renders).
import { getSegmentGalleryEntries } from "@oh-my-pi/pi-coding-agent/cli/gallery-fixtures/segments";

const DIR = join(homedir(), ".omp", "agent");
const FILE = "ezshape.json";
// The status line settings an ezshape shape replaced, restored when another shape is picked.
const STATE = join(homedir(), ".omp", "agent", "ezshape-state.json");
const ITEMS = ["workingMessage", "pinnedAgents", "text:…"];
const isItem = (name: string): boolean => ITEMS.includes(name) || name.startsWith("text:");
/** A status line list as omp segment ids: ezshape items render through omp's `status` segment (once). */
function toSegments(list: string[]): string[] {
	const out: string[] = [];
	for (const name of list) {
		const id = isItem(name) ? "status" : name;
		if (id !== "status" || !out.includes("status")) out.push(id);
	}
	return out;
}

interface Slots {
	left: string[];
	right: string[];
}

interface Shape {
	label: string;
	description: string;
	gutter: string;
	bottom: Slots;
	leftSegments: string[];
	rightSegments: string[];
}

// Debug-view colours, one per slot.
const C = {
	above: "#ffb347",
	top: "#61afef",
	item: "#c678dd",
	segment: "#56b6c2",
	prompt: "#98c379",
	gutter: "#c678dd",
	pad: "#d19a66",
	bottom: "#e06c75",
	below: "#ff5f87",
	error: "#ff5f5f",
} as const;

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const rec = (v: unknown): Record<string, unknown> =>
	v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : {};
const slots = (v: unknown): Slots => ({ left: strs(rec(v).left), right: strs(rec(v).right) });

function parse(text: string): Map<string, Shape> {
	const out = new Map<string, Shape>();
	for (const [id, raw] of Object.entries(rec(rec(JSON.parse(text)).shapes))) {
		const s = rec(raw);
		out.set(id, {
			label: typeof s.label === "string" ? s.label : id,
			description: typeof s.description === "string" ? s.description : "ezshape layout",
			gutter: typeof s.gutter === "string" ? s.gutter : "❯ ",
			bottom: slots(s.bottom),
			leftSegments: strs(rec(s.statusLine).leftSegments),
			rightSegments: strs(rec(s.statusLine).rightSegments),
		});
	}
	return out;
}

// Process-wide state: extension factories run once per session (main and subagents), all share this.
let shapes = new Map<string, Shape>();
let configError: string | undefined;
let version = 0;
let busySince: number | undefined;
// The main agent's current step, as omp's working row shows it: the intent of the running tool call.
let step: string | undefined;
const subs = new Map<string, number>();
let repaint: () => void = () => {};

function load(): void {
	try {
		shapes = parse(readFileSync(join(DIR, FILE), "utf8"));
		configError = undefined;
	} catch (e) {
		configError = `${FILE}: ${e instanceof Error ? e.message : String(e)}`;
	}
	version++;
	repaint();
}
load();
try {
	// unref: the watcher must not keep short-lived omp processes (e.g. `omp usage`) from exiting.
	watch(DIR, (_event, name) => {
		if (name === FILE) load();
	}).unref();
} catch {
	// No live reload without fs.watch; edits apply on restart.
}

function paint(color: string, s: string): string {
	const [r, g, b] = [1, 3, 5].map(i => Number.parseInt(color.slice(i, i + 2), 16));
	return `\x1b[38;2;${r};${g};${b}m${s}\x1b[39m`;
}

/** Truncate or pad to exactly `w` cells. */
function fit(s: string, w: number): string {
	const t = truncate(s, Math.max(0, w));
	return t + " ".repeat(Math.max(0, w - visibleWidth(t)));
}

/** Words wrapped into lines of at most `w` cells. */
function wrap(words: string[], w: number, sep: string): string[] {
	const lines: string[] = [];
	let cur = "";
	for (const word of words) {
		const next = cur ? cur + sep + word : word;
		if (cur && visibleWidth(next) > w) {
			lines.push(cur);
			cur = word;
		} else cur = next;
	}
	if (cur) lines.push(cur);
	return lines;
}

/** A titled box `w` cells wide around `inner` lines. */
function frame(title: string, color: string, inner: string[], w: number): string[] {
	const c = (s: string) => paint(color, s);
	const head = `┌ ${title} `;
	return [
		c(fit(head + "─".repeat(Math.max(0, w - visibleWidth(head) - 1)), w - 1) + "┐"),
		...inner.map(l => c("│ ") + fit(l, w - 4) + c(" │")),
		c(`└${"─".repeat(Math.max(0, w - 2))}┘`),
	];
}

/** Boxes placed side by side; shorter ones are padded with blank rows. */
function hjoin(blocks: { lines: string[]; w: number }[]): string[] {
	const h = Math.max(...blocks.map(b => b.lines.length));
	return Array.from({ length: h }, (_, i) => blocks.map(b => fit(b.lines[i] ?? "", b.w)).join(" "));
}

/** One slot: a titled box holding the rows given, or "(empty)". */
function slot(title: string, color: string, rows: string[], w: number): string[] {
	return frame(title, color, rows.length ? rows : [currentTheme().fg("dim", "(empty)")], w);
}

/** Assigned names as chips, wrapped to `w`: items, segment ids and unknown names coloured apart. */
function chips(names: string[], w: number): string[] {
	const valid = new Set(segmentIds());
	const list = names.map(n => paint(isItem(n) ? C.item : valid.has(n) ? C.segment : C.error, `[${n}]`));
	return wrap(list, w, " ");
}

function clock(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** An ezshape item as styled text, or undefined when it has nothing to show right now. */
function item(name: string): string | undefined {
	const t = currentTheme();
	if (name === "workingMessage") {
		if (busySince === undefined) return undefined;
		const frames = t.symbols.spinnerFrames;
		const label = step ?? "working";
		return `${t.fg("accent", frames[Math.floor(Date.now() / 100) % frames.length])} ${t.fg("text", label)} ${t.fg("dim", clock(Date.now() - busySince))}`;
	}
	if (name === "pinnedAgents") {
		if (subs.size === 0) return undefined;
		return `${t.fg("statusLineSubagents", `${subs.size} agent${subs.size === 1 ? "" : "s"}`)} ${t.fg("dim", [...subs.keys()].join(", "))}`;
	}
	if (name.startsWith("text:")) return t.fg("muted", name.slice(5));
	return t.fg("error", `?${name}`);
}

/** An item's live output, or a sample of it while it has nothing to show (e.g. idle). */
function itemPreview(name: string): string {
	const live = item(name);
	if (live !== undefined) return live;
	const t = currentTheme();
	if (name === "workingMessage") return t.fg("dim", `${t.symbols.spinnerFrames[0]} Reading config 0:12  (sample: the current step's intent, while the agent runs)`);
	if (name === "pinnedAgents") return t.fg("dim", "2 agents  Scout, Fixer  (sample, shows while subagents run)");
	return t.fg("dim", "(nothing to show)");
}

const items = (list: string[]): string => {
	const t = currentTheme();
	return list
		.map(item)
		.filter((s): s is string => s !== undefined)
		.join(t.fg("dim", " · "));
};

/** [segment id, omp's own rendering of it] for every status line segment (first gallery sample). */
function segmentPreviews(width: number): [string, string][] {
	try {
		// First sample that actually draws something (some, like "stream", hide in their first sample).
		return getSegmentGalleryEntries().map(e => {
			for (const v of e.variants) {
				const line = v.render(width)[0] ?? "";
				if (/hidden for this sample/.test(line)) continue;
				if (visibleWidth(line.trim()) > 0) return [e.id, line.trim()];
			}
			return [e.id, currentTheme().fg("dim", "(omp has no visible sample; draws only while live)")];
		});
	} catch {
		return segmentIds().map(id => [id, ""]);
	}
}

function segmentIds(): string[] {
	try {
		const def = lookup("statusLine.leftSegments");
		if (!def || !("definition" in def)) return [];
		const d = def.definition;
		if (!d || typeof d !== "object" || !("items" in d)) return [];
		const it = d.items;
		if (!it || typeof it !== "object" || !("values" in it)) return [];
		return strs(it.values);
	} catch {
		return [];
	}
}

/** Every option a slot accepts, one per row with a preview. Segment previews are omp's own samples. */
function options(width: number): string[] {
	const t = currentTheme();
	const row = (name: string, preview: string) => `${paint(C.item, fit(name, 15))} ${preview}`;
	return slot(
		"options",
		"#7f848e",
		[
			t.fg("dim", "items · statusLine lists / bottom.left / bottom.right"),
			...ITEMS.map(n => row(n, n === "text:…" ? t.fg("muted", "your text") : itemPreview(n))),
			t.fg("dim", "statusLine.leftSegments / statusLine.rightSegments"),
			...segmentPreviews(width - 21).map(([id, preview]) => row(id, preview)),
			t.fg("dim", "aboveEditor / belowEditor · any extension's ctx.ui.setWidget output"),
		],
		width,
	);
}

/**
 * The whole interactive layout, top to bottom, as nested boxes: every region omp draws, which ones a shape
 * controls and what this shape puts in them. omp-owned regions are labelled with the API that changes them.
 */
function layout(s: Shape, pinned: string, width: number): string[] {
	const t = currentTheme();
	const dim = (text: string) => t.fg("dim", text);
	const inner = width - 4;
	const half = Math.floor((inner - 5) / 2);
	const pair = (leftTitle: string, left: string[], rightTitle: string, right: string[], color: string) =>
		hjoin([
			{ lines: slot(leftTitle, color, chips(left, half - 4), half), w: half },
			{ lines: slot(rightTitle, color, chips(right, inner - 5 - half - 4), inner - 5 - half), w: inner - 5 - half },
		]);
	const gutter = paint(C.gutter, "[gutter]");
	const text = paint(C.prompt, "[editor text]");
	const hint = paint(C.pad, "[composerHint]");
	const rowLine = `${gutter} ${text}${" ".repeat(Math.max(1, inner - 4 - visibleWidth(gutter) - visibleWidth(text) - 1 - visibleWidth(hint)))}${hint}`;
	return [
		...(configError ? [paint(C.error, fit(`✗ ${configError}`, width))] : []),
		...slot("transcript", "#7f848e", [dim("messages · thinking · tool and subagent cards (omp)")], width),
		...slot("setWidget · aboveEditor", C.above, [dim("ctx.ui.setWidget(key, factory, { placement: \"aboveEditor\" }) from any extension")], width),
		...slot("workingRow (omp) · text: ctx.ui.setWorkingMessage", C.above, [itemPreview("workingMessage")], width),
		...slot(`pinnedAgents (omp) · display.pinnedAgents: ${pinned}`, C.above, [dim("live subagent list while subagents run")], width),
		...frame(`${s.label} · top() · statusAttachment: top-band`, C.top, pair("statusLine.leftSegments", s.leftSegments, "statusLine.rightSegments", s.rightSegments, C.segment), width),
		...frame("row()", C.prompt, [rowLine], width),
		...frame("bottom()", C.bottom, pair("bottom.left", s.bottom.left, "bottom.right", s.bottom.right, C.item), width),
		...slot("setWidget · belowEditor", C.below, [dim("ctx.ui.setWidget(key, factory, { placement: \"belowEditor\" }) from any extension")], width),
	];
}

/**
 * This plugin's settings: the defaults declared in package.json "omp.settings", overlaid with what the user set
 * (`omp plugin config set omp-ezshape <key> <value>` or /extensions), which omp keeps in the plugins lockfile.
 */
function pluginConfig(name: string): Record<string, unknown> {
	const read = (path: string) => {
		try {
			return rec(JSON.parse(readFileSync(path, "utf8")));
		} catch {
			return {};
		}
	};
	const declared = rec(rec(read(join(import.meta.dir, "..", "package.json")).omp).settings);
	const defaults = Object.fromEntries(Object.entries(declared).map(([k, v]) => [k, rec(v).default]));
	const user = rec(rec(read(join(homedir(), ".omp", "plugins", "omp-plugins.lock.json")).settings)[name]);
	return { ...defaults, ...user };
}
const config = pluginConfig("omp-ezshape");

export default function (pi: ExtensionAPI) {
	const setting = (id: string): unknown => {
		try {
			return lookup(id)?.get(pi.pi.settings);
		} catch {
			return undefined;
		}
	};
	const activeId = (): string | undefined => {
		const id = setting("composer.shape");
		return typeof id === "string" && shapes.has(id) ? id : undefined;
	};
	const activeShape = (): Shape | undefined => {
		const id = activeId();
		return id ? shapes.get(id) : undefined;
	};

	// While an ezshape shape is selected it owns the status line's segment lists. omp's status line reads the
	// saved settings layers (a runtime override() changes get() but not the bar), so they are written with
	// set(): global layer, live update. The lists they replace are kept in ezshape-state.json and restored as
	// soon as any other shape is picked.
	const OWNED = ["statusLine.preset", "statusLine.leftSegments", "statusLine.rightSegments", "display.pinnedAgents"];
	const write = (id: string, value: unknown) => {
		const handle = lookup(id);
		if (handle && JSON.stringify(handle.get(pi.pi.settings)) !== JSON.stringify(value)) handle.set(pi.pi.settings, value);
	};
	let applied = "";
	const apply = () => {
		const id = activeId();
		const key = `${id ?? ""}#${version}`;
		if (key === applied) return;
		applied = key;
		const s = id ? shapes.get(id) : undefined;
		try {
			if (s) {
				if (!existsSync(STATE)) {
					const saved = Object.fromEntries(OWNED.map(k => [k, lookup(k)?.get(pi.pi.settings)]));
					writeFileSync(STATE, `${JSON.stringify(saved, null, "\t")}\n`);
				}
				write("statusLine.preset", "custom");
				write("statusLine.leftSegments", toSegments(s.leftSegments));
				write("statusLine.rightSegments", toSegments(s.rightSegments));
				const all = [...s.bottom.left, ...s.bottom.right, ...s.leftSegments, ...s.rightSegments];
				if (all.includes("pinnedAgents")) write("display.pinnedAgents", "off");
			} else if (existsSync(STATE)) {
				const saved = rec(JSON.parse(readFileSync(STATE, "utf8")));
				for (const k of OWNED) if (k in saved) write(k, saved[k]);
				unlinkSync(STATE);
			}
		} catch (e) {
			configError = e instanceof Error ? e.message : String(e);
		}
		repaint();
	};

	// A rule line with styled text docked left and right.
	const rule = (cx: { width: number; border: (s: string) => string; box: { horizontal: string } }, left: string, right: string) => {
		const l = left ? ` ${left} ` : "";
		const r = right ? ` ${right} ` : "";
		const fill = cx.width - visibleWidth(l) - visibleWidth(r) - 2;
		if (fill < 0) return truncate(cx.border("─") + l + r, cx.width);
		return cx.border("─") + l + cx.border(cx.box.horizontal.repeat(fill)) + r + cx.border("─");
	};

	for (const [id, initial] of shapes) {
		const shape = () => shapes.get(id) ?? initial;
		pi.registerComposerShape({
			id,
			label: initial.label,
			description: initial.description,
			// Read by omp on every render, so config edits apply live. The status line is one row above the prompt
			// (statusAttachment "top-band": leftSegments left, rightSegments right), drawn by top().
			get statusAttachment() {
				const s = shape();
				return s.leftSegments.length + s.rightSegments.length > 0 ? "top-band" : undefined;
			},
			bottomBar: "none",
			get gutter() {
				return shape().gutter;
			},
			sideBorders: false,
			paddingX: 0,
			sideWidth: () => 0,
			top: cx => {
				const st = cx.status;
				if (st && st.width > 0) return st.width > cx.width ? truncate(st.content, cx.width) : st.content;
				return rule(cx, "", "");
			},
			bottom: cx => {
				const s = shape();
				return rule(cx, items(s.bottom.left), items(s.bottom.right));
			},
			row: cx => [cx.gutter + cx.text + cx.pad],
		});
	}

	// The debug view is an overlay over the transcript (ctx.ui.custom): the composer, the status line and the
	// transcript underneath never change, so nothing moves. It shows the whole layout as nested boxes and every
	// option with a preview; ↑/↓ or j/k scroll, Esc or q closes. The shortcut is a plugin setting
	// (package.json "omp.settings"; omp plugin config set omp-ezshape debugShortcut <chord>).
	pi.registerShortcut(String(config.debugShortcut), {
		description: "ezshape: debug view of the current shape (layout and options)",
		handler: ctx => {
			const s = activeShape();
			if (!s) {
				ctx.ui.notify("ezshape: pick an ezshape shape in /settings → Appearance → Composer Shape first", "info");
				return;
			}
			let offset = 0;
			void ctx.ui.custom<undefined>(
				(ui, _theme, _keys, done) => {
					const page = () => Math.max(5, (ui.size()?.rows ?? 40) - 2);
					let total = 0;
					return {
						render: (width: number) => {
							const pinned = String(setting("display.pinnedAgents") ?? "collapsed");
							const all = [...layout(activeShape() ?? s, pinned, width), ...options(width)];
							total = all.length;
							offset = Math.min(offset, Math.max(0, total - page()));
							const footer = currentTheme().fg("dim", `ezshape debug · ${offset + 1}-${Math.min(total, offset + page())}/${total} · ↑↓ scroll · Esc close`);
							return [footer, ...all.slice(offset, offset + page())];
						},
						// Keys arrive raw, legacy or kitty-protocol encoded (Esc is "\x1b[27;…u" there).
						handleInput: (data: string) => {
							const max = Math.max(0, total - page());
							if (data === "\x1b" || data === "q" || /^\x1b\[27(;\d+)?u$/.test(data)) return done(undefined);
							if (data === "j" || /^\x1b\[(1;\d+)?B$/.test(data)) offset = Math.min(offset + 1, max);
							else if (data === "k" || /^\x1b\[(1;\d+)?A$/.test(data)) offset = Math.max(0, offset - 1);
							else if (data === " " || /^\x1b\[6(;\d+)?~$/.test(data)) offset = Math.min(offset + page(), max);
							else if (/^\x1b\[5(;\d+)?~$/.test(data)) offset = Math.max(0, offset - page());
							else return;
							ui.requestRender();
						},
					};
				},
				{ overlay: true },
			);
		},
	});

	// Working state for the "working" and "agents" items: every session reports its own run.
	pi.on("agent_start", (_event, ctx) => {
		if (ctx.agent.kind === "main") busySince = Date.now();
		else subs.set(ctx.agent.id, Date.now());
	});
	// The main agent's current step: the tool's stated intent (the `i` argument omp's tools take), else its name.
	pi.on("tool_execution_start", (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const args: unknown = event.args;
		const intent = args && typeof args === "object" && "i" in args && typeof args.i === "string" ? args.i : undefined;
		step = intent ?? event.toolName;
	});
	pi.on("agent_end", (_event, ctx) => {
		if (ctx.agent.kind === "main") {
			busySince = undefined;
			step = undefined;
		}
		else subs.delete(ctx.agent.id);
	});

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.sessionModes || ctx.agent.kind !== "main") return;
		// An empty widget: it draws nothing and gives ezshape a repaint handle for the rule items' spinners and
		// countdowns (the composer chrome repaints with the rest of the screen).
		ctx.ui.setWidget(
			"ezshape",
			ui => {
				repaint = () => ui.requestRender();
				return { render: () => [] };
			},
			{ placement: "belowEditor" },
		);

		// ezshape items placed in a status line list, published as this extension's `status` entry.
		let shownStatus: string | undefined;
		const publish = () => {
			const s = activeShape();
			const list = s ? [...s.leftSegments, ...s.rightSegments].filter(isItem) : [];
			const text = items(list) || undefined;
			if (text === shownStatus) return;
			shownStatus = text;
			ctx.ui.setStatus("ezshape", text);
		};
		ctx.setInterval(() => {
			if (ctx.isIdle()) {
				busySince = undefined;
				step = undefined;
			}
			apply();
			publish();
			if (busySince !== undefined || subs.size > 0) repaint();
		}, 100);
	});
}
