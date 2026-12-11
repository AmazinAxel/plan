# AGENTS — operating manual

## Stack
- Bun server (`server.ts`, `Bun.serve`) over one SQLite file (`bun:sqlite`, `<dataDir>/plan.db`: data blob, entry images, backups); serves static build from `dist/`.
- No framework, no runtime deps (Bun built-ins only); `bun install` = typechecking only.
- `build.ts` (Nix build + `bun run dev`) copies `public/` → `dist/`, minifies `app.js`/`styles.css`, strips HTML comments, writes `.br` (q11) + `.gz` (l9) beside every text asset >1 KB (server never compresses statics) (sources stay heavily commented free). Edit `public/`, never `dist/` (gitignored).
- `public/index.html` imports `public/app.js` as module; vendored `public/Sortable.min.js` loaded `async` (drag attaches on arrival, never delays first paint).
- Listens `127.0.0.1:8787`; only setting `PLAN_DATA_DIR` (default `./data`). Blob cached in memory after first read (sole writer) → stop service before hand-editing `plan.db`. `bun run typecheck` after server changes.

Deployment:
- `flake.nix`: no inputs, one output `overlays.default` → `pkgs.plan` on host nixpkgs: `dist/` from `build.ts` + server bundled by `bun build --minify` into one `server.js`.
- `server.js` listens on import; homelab's existing bun webserver does `await import(process.env.PLAN_SERVER)` (saves a runtime). Shared process, separate sockets (webserver `:80`, plan `127.0.0.1:8787`); crash in either kills both.
- Page shell rewritten once at startup and split; serving `/` = string concat.
- HTTPS + tailnet-only via `tailscale serve`, run once by hand (`sudo tailscale serve --bg 8787`); persisted by tailscaled. HTTPS required anyway (`crypto.randomUUID`, clipboard need secure context).
- No auth; tailnet membership is auth. Never bind public.

## Data model
```ts
type Entry = {
  id: string;
  text: string;
  todo?: boolean;
  image?: string;
  imageSize?: [number, number];
  due?: string; // "YYYY-MM-DD" (all-day) | "YYYY-MM-DDTHH:MM" (local)
};
type List = { id: string; name: string; entries: Entry[] };
type Plan = { id: string; name: string; lists: List[]; background?: string };
type Data = { activePlanId: string; plans: Plan[]; version: number };
```
Single JSON blob, one row of table `data`. Only `src/plan-store.ts` touches it. Plan named exactly `Plan` is special: `putData` enforces it exists; client refuses delete. Other plans auto-deleted when last list goes (`dropIfEmpty`).

## Images (`src/images.ts`)
- One optional image per entry. `Entry.image` = uuid; bytes in table `images` (`id, ct, at, bytes`), same DB. Never in blob (blob re-PUT in full every save). `isImageId` gates every id by uuid regex.
- Client stale-read guards (`objectUrls`, strictly-newer checks) rarely fire (SQLite reads fresh) but are cheap, correct, and cover refresh racing save.

No orphans, ever. Enforced server-side (client can't be trusted to report undo, lost 409, closed tab mid-upload):
1. `reconcile` on every `PUT /api/data`: deletes `refs(current) \ refs(next)`. Every unreference (detach, entry/list/plan delete, undo, overwrite) is blob replacing blob → set diff catches all. Same transaction as write (`saveData` in `server.ts`).
2. `sweep` event-driven (once at startup, then one timer firing when newest upload's 24 h grace ends; re-armed from startup for pre-restart uploads; idle server runs no timers): backstop for ids never reaching a blob (upload ok, then tab closed / save lost 409). Skips rows with `at` < 24 h. Grace generous on purpose: unreferenced from upload until save lands, indefinitely if client offline with pending write. Late collection costs nothing; collecting in-transit ref is unrecoverable.

No "id exists?" check before committing a reference: client sets refs only after 201; `healBrokenImage` handles truly missing.

Client keeps refs honest, never acts on stale read:
- `scrubHistory()` (from `save`/`saveNow`) strips from undo snapshots any image id live data no longer refs; prunes `imgCache`/`objectUrls` same pass. Else Ctrl+Z after delete restores ref to destroyed bytes. Consequence: image removal not undoable (undo restores entry without picture).
- `flushSave()` keeps entries with an image when stripping blank ones (else server diff deletes on-screen image).
- `objectUrls`: blob URL per image uploaded this session; `imgSrc()` prefers it (skips round-trip).
- `healBrokenImage()` drops ref only on confirmed 404 (HEAD), never for id in `objectUrls` (our upload → 404 = stale read). `error` also fires on dropped connection; discarding live image is irreversible.
- `refresh()` and `flushSave()` 409 branch adopt remote blob only if version strictly newer. Stale read would roll back own edits, and lost image ref gets bytes deleted by next diff. 409 vs stale read isn't real conflict → write stays pending, retries.
- Upload finishing after its entry was deleted `DELETE`s own image. Route refuses ids the live blob refs AND ids older than 1 h (stale blob can't trick it into deleting established image).
- `imgCache` reuses one `<img>` per id across renders (no flash on full repaint). Responses `immutable` (id bytes never change).

- Paste re-encodes via canvas to max 1600px WebP (`encodeImage`), keeps smaller of original/re-encode; GIFs pass through (animation). Server cap 10 MB; webp/png/jpeg/gif/avif.
- `Entry.imageSize` = natural `[w, h]` at upload (backfilled on first load for old images). `.entry img.sized` reserves box → no layout shift, first-paint reveal doesn't wait. Cleared with `image` everywhere.
- Image without text is legal (clearing text keeps picture). Deleting image from text-less entry removes entry.

## Backups
Write deleting a plan or list (`isDestructive`) first snapshots replaced blob into `backups` (`at` = ms), pruned after 7 days. Restore by hand, service stopped (blob cached), bump version so open clients 409 and adopt instead of looping:

```sh
sudo systemctl stop plan
sqlite3 plan.db "SELECT at, datetime(at/1000,'unixepoch','localtime') FROM backups"
sqlite3 plan.db "UPDATE data SET json = json_set((SELECT json FROM backups WHERE at = <at>), '\$.version', json_extract(json, '\$.version') + 1)"
sudo systemctl start plan
```

⚠️ Backups ref images `reconcile` deleted on that same write; restored entries lose images; `healBrokenImage` clears refs on first paint. Cost of zero-orphans requirement.

## Security
- No auth; tailnet = access control.
- `harden()` in `server.ts`, every response: page CSP (scripts self only, `frame-ancestors 'none'`), `nosniff`, `Referrer-Policy: no-referrer`, HSTS. `/api/` responses without own `Cache-Control` get `no-store`. New third-party script/frame → add to `CSP`.
- Static files resolved under `dist/`; escape refused.

## API
| Method | Path | Behavior |
|---|---|---|
| GET | `/api/data` | full blob (seeds on first read if missing); 304 if `X-Plan-Version` is current |
| PUT | `/api/data` | replace blob (409 + current if `X-Plan-Version` stale); enforces `Plan`; deletes newly-unreferenced images same transaction |
| POST | `/api/img` | store image (≤10 MB, image types) → `{ id }` |
| GET/HEAD | `/api/img/<id>` | fetch, immutable (HEAD = existence probe) |
| DELETE | `/api/img/<id>` | drop; 409 if live blob refs it |
| GET/HEAD | `/api/cal.ics` | read-only iCalendar of dated entries (`src/calendar.ts`), cached per version; VEVENT + VALARM (timed = at due, all-day = 9:00). Reminders = subscribed calendar app; server runs no scheduler |

`GET /` (`servePage`, Bun `HTMLRewriter`):
- Blob inlined as `<script id="boot" type="application/json">` (absent if read failed → client fetches `/api/data`, retry 3s).
- `styles.css`/`app.js` linked `?v=<content hash>`, served `immutable`; shell + hashes computed once at startup → repeat loads download nothing, reuse compiled-code cache.
- Preloads unsized images of active plan + background (fonts preloaded by `index.html`).
- Response `no-store` (private data). Built + compressed (br q5 / gzip) once per data version (`pageCache`); `/api/data` GET same (`dataCache`). Bodies ≤1 KB sent raw.
- Client keeps `body` children `visibility: hidden` until `reveal()` (render done, fonts loaded, unsized images decoded, cap 1.5s) → first frame = final layout.
- Rest = files from `dist/` (`serveAsset`). `cacheControl()` marks fonts + `Sortable.min.js` `immutable` 1 year: rename file when replacing. Precompressed `.br`/`.gz` served by `Accept-Encoding` (`Vary`).

## Client (`public/app.js`)
Four concerns, in file order:
1. State + persistence: `state.data` mirrors server. `save()` throttles one PUT per `SAVE_INTERVAL` (5s); `saveNow()` immediate for destructive (deletes, undo, images, background).
2. Render: one `render()` reconciles `<main>` by list/entry id (`listEls`/`entryEls` maps; `_k`/`_f`/`_sel`/`_items` node caches) and touches only what changed; Sortables kept per element. Servo pays per DOM call + per reflow (full rebuild ≈ 10× slower there). Code that hollows out a node (editors) resets its `_k`. Servo keeps a stale `scrollHeight` when a non-last child of a scroller shrinks (blank strip below last entry): `relayout(ul)` flips a no-op style after entry content changes (render + live typing). Measure before writes, write after (`scrollSelectionIntoView`): one forced layout per action. Servo lays out + paints on every scroll write → never write `scrollTop`/`scrollLeft` while DOM half-mutated: `render()` queues restores (`tops`), writes last (after `park`, `showBackground`), skips zero/no-op ones; plan switch lands board at `scrollLeft` 0. Editor keystroke = one layout: grows from `scrollHeight`, `height: auto` only when value got shorter or separator style flipped; `follow` + `relayout` only on line-count change. `setDragEnabled` no-ops when unchanged. Plan switch parks old plan's list sections + entry rows + Sortables (`parked`/`parkedEntries`, scroll kept), reused on return; pruned to live ids each park. Single view: desktop hides inactive lists `display: none` (Servo: stacked hidden lists swallow wheel/key scroll); touch stacks every list in one grid cell, inactive `visibility: hidden` (switch = paint only; never toggle `position`/`display` on lists: Gecko rebuilds boxes; skipped via `content-visibility: hidden` before `body.warm` and while `body.cold` = keyboard up (no switch possible) or just after a plan switch (`render()`); re-warmed in idle), not `display: none` → list switch = no rebuild, scroll kept. `imgFor` decodes on creation (no blank frame when shown). Memory traded for instant everywhere.
3. Modes: `body.dataset.mode` = `"normal" | "insert" | "palette" | "confirm" | "image"` (background dialog reuses `palette`). Desktop key handler no-op outside `normal`.
   - Undo: `pushHistory()` deep-clones `state.data` + `selection` onto 5-deep stack before each mutation; `undo()` (Ctrl+Z, normal only) restores, pushing current onto `future`; `redo()` (Ctrl+Shift+Z) reverses. `pushHistory()` clears `future`. Restored snapshots keep live `state.data.version` (no 409). Abandoned creations pop their snapshot (no no-op undo). `applyRemote()` clears stack.
4. Drag: SortableJS, groups `"lists"` (horizontal), `"entries"`. Cross-list in single view: drag flips to multi view for duration (`onStart` in `attachSortables`), back on drop. Own edge auto-scroll replaces Sortable's. Disabled while editing (text selection). Desktop single view cycles lists on 80px+ horizontal mouse drag over empty board.

### Desktop keys (normal mode)
Opening a plan (load, palette pick, drop to `Plan`) selects first list's first entry (`startSelection`), header if empty; touch starts on header.
| Key | Action |
|---|---|
| ↑/↓ (`k`/`j`) | Move in list. Up off first → list header (`entryIndex = -1`); down off last wraps to first. Header: ↓ first entry, ↑ last |
| ←/→ (`h`/`l`) | Adjacent list; wraps, both views |
| Shift+↑/↓ | Reorder entry in list (wraps) |
| Shift+←/→ | Entry selected: move to adjacent list. List selected: swap with neighbour. Both wrap |
| Enter | New entry below (top if header), insert mode. While editing new entry: first Enter commits + stops; following Enters in same burst open next entry (`chainArmed`) |
| Tab | Toggle entry as list's todo (one per list) |
| Delete/Backspace | Delete entry, or list if header selected; no confirm if list empty |
| `n` | New list (empty name; Esc removes empty list) |
| `e` | Edit list name (or selected entry) |
| `b` | Set/clear plan background URL |
| `d` | Due date dialog (`openDue`): free text (`parseDue`: today, tom, fri, next wed, +3d, in 2w, dec 12, 12/25, 25, 9am, 14:00…), live preview + flurry month grid below (`renderCal`, `#due-cal`; grid + clock nodes built once and listeners wired once in `setupDue`, open state in `due`, `renderCal` skips unchanged month/selection; desktop = preview, click works; touch = no keyboard, no Confirm: `data-step` "day" (calendar alone, ←/→ months; backdrop tap = clear date) → press day (pointerdown, instant) → "time" (header = day, clock face `#clock-face`: tap/release on hour (outer ring 00-11, inner 12-23; read on release only, no live tracking, no hand) → quarters :00/:15/:30/:45 (header shows :00, backdrop = stores :00), release = stored; `No time` or backdrop on hour stage = all-day)); empty = clear. Times 24h everywhere. Tapping `.due` tag reopens dialog (both platforms). Setting sorts list (`sortByDue`: dated first, soonest top). Row tag `.due` above text: Today / Tomorrow / weekday / Dec 12, `Nd late` (`--red`); `armDueTimer` re-renders at midnight + timed due. Touch: floating `#due-btn` (`--dark2` fill) bottom-right while editing entry with keyboard up (`body.kb.ed-entry`); dialog bottom pinned to `--fullh` (keyboard-down height) so it opens at final spot while keyboard closes. Preview one line (`fit()` shrinks font on overflow); empty = blank |
| `Space` | Plan palette = flurry launcher: plans starting with query (any case, shortest first, max 5; empty = all, in order); lone match switches without Enter; Enter / Ctrl+1-9 switches to highlighted / numbered row. Up/Down, Ctrl+J/K wrap. Shift+↑/↓ (Shift+J/K) with empty query reorders plans (`Plan` fixed). Ctrl+N inside: name field, keeps typed text |
| Ctrl+N | New plan: palette opens on name field (60 max); Enter creates it, opens first list name for edit (abandoning that name drops the plan). Touch: `[New plan]` row instead |
| `v` | Toggle multi/single view (desktop) |
| `o` | Open entry image full-screen |
| Ctrl+V | Attach clipboard image (replaces). Works while editing (mobile long-press paste) |
| Ctrl+Shift+V | Remove entry image. Normal only (don't shadow paste-plain). Not undoable |
| Ctrl+Z | Undo create/delete/edit/reorder/move/todo/bg, 5 deep |
| Ctrl+Shift+Z | Redo last undo, 5 deep |
| Ctrl+C | Copy entry text |
| Esc | Deselect entry, keep list (modals own close) |

### Mobile
Detected via `matchMedia("(hover: none) and (pointer: coarse)")` OR mobile UA regex; mirrored to `body.touch` (survives Firefox/Zen UA spoofing).
- Default single view (also any window < 600px).
- `#topbar` visible. Desktop: passive header with plan name, `#actions` hidden, `#m-palette` no handler. Mobile: bar at page bottom, hidden while keyboard up (`body.kb`); name left (opens palette), `#actions` icons right-aligned inside it; `#m-view` hidden ≤600px wide.
- Board keeps 96px bottom padding (swipe area, only with dots: `body[data-dots]` set by `renderDots`, no `:has()`) except while keyboard up; then only `--l`, dots hidden (less distraction while typing).
- Swipe-to-switch lists only in single view, only starting off entries; multi view scrolls naturally (no latching).
- Entry swipe (normal mode): left deletes, right toggles todo, past 30% width. Selection unchanged: target passed to `deleteEntry`/`toggleTodo` explicitly (no select round-trip). Entry follows finger over `--blue2` strip (`[data-swiping]` `::before`/`::after` on own layer; per move = transform only, width read at latch). Latches on first move if horizontal; long-press drag aborts it.
- `#actions` starts with undo / redo icons (= Ctrl+Z / Ctrl+Shift+Z; commit open field first); `#m-redo` `disabled` (greyed) while `future` empty, synced in `render()`. Then new list, `#m-view` (two offset boxes).
- No rounding anywhere (no `border-radius`, square line caps). Icons = inline `<svg class="ico" viewBox="0 0 16 16"><path>` (index.html; `ICON_*` in app.js), path copied from `https://amazinaxel.com/media/icons/NAME.svg` (source of truth `~/Projects/polar/static/media/icons`, flurry `ui/ICONS.md` spec), `fill: currentColor`. Not a CSS mask: engines without unprefixed `mask` drew filled squares. New icon: draw to spec there, paste its path inline. Icons drawn 16px (spec size). Every chrome button `--btn` (16 + 2 `--m` + 2 `--b` = 38px) square; `--gap` (= `--m` + `--b`, room for a selected frame) between bar buttons, around them (`--bar` = `--btn` + 2 `--gap`), and from list inner edges for `.list-add`/`.list-del`. `#m-palette` stretches over rest of bar (whole strip = tap target), text `--gap` from left.
- Dialogs mirror flurry (via cabin): header = `.scene` (reduced from flurry height here only: `--l` + `--m` padding) with active plan background (`setScene`; bg dialog previews typed URL), typing straight into it (cabin `.scene > input`, 24px; header text 32px). Blur + tint identical to flurry (`backgroundSection.rs`; cabin `--tint` = `style.rs` `tint()`, 60%). Palette = launcher (`searchDialog.rs`, same matching + keys): 500 wide, rows = cabin controls `--b` apart, cursor = `--blue2` outline offset 0 (list padded `--b` so never clipped), Ctrl+J/K too. Naming a plan, background, confirm = Focus menu (cabin `dialog.entry`, 400 wide, header only + touch Confirm button); naming = 60 chars max. Mobile hides search input (`body.touch #palette-input { display: none }`), header shows `#palette-title` (= active plan name) instead; full tappable list, never scrolls (card grows to fit), no row highlighted (keyboard cursor is desktop-only). Board rows are `li.entry` in CSS: bare `.entry` would hit `dialog.entry` (pre-wrap whitespace = blank lines).
- Confirm dialogs render `Confirm` button; hidden desktop (Enter → `form.requestSubmit()`).
- Selection invisible on touch except in `insert` (CSS only; state still drives swipe/delete-list fallback).
- Tap empty space → deselect (single: entry only; multi: both).
- Touch while editing (`insert`): inside active field = caret/selection. Elsewhere commits; then: tap on entry/header in same list opens it at tapped spot (re-resolved by id via `editEntryById`/`editListById`, board re-rendered); tap elsewhere commits + deselects; touch that scrolled commits + deselects, opens nothing.
  - Can't decide at press (could be scroll start): `pointerdown` only arms (records point + same-list target while node live); `touchend`/`touchcancel` decides by travel (>10px = scroll). Committing on press re-renders mid-scroll (detached `<ul>`, list freezes, entry under finger opens). End listeners on `document` bubble phase → `board` swipe handler runs first, still sees `insert` (sideways-drifting scroll mustn't switch lists).
  - Soft keyboard (`setupTouch`, `visualViewport` resize, fires before paint): `body.kb` (keyboard up, not insert mode) drives keyboard layout, so open/commit change nothing until keyboard moves = one jump per transition. Same handler runs `editFollow` (entry editor scroll, touch = nearest + `EDGE_PAD`, not centered; matches `.entries` scroll-padding so browser focus-scroll agrees). `--fullh` = keyboard-down height; entry images + `.bg` size from it, not vh (`resizes-content` shrinks vh). Keyboard hidden (Android down key, no blur) = tap outside: first growth ≥ 150px over keyboard-up low while `insert` → commit + deselect same frame.
  - Tap `swallowNextClick()`s (trailing click vs detached node); scroll doesn't (no click; would eat next tap). Non-touch pointers fire no `touchend` → decide on press.
- Nothing selected (`listIndex < 0`): delete-list removes last active list, toggle-view lands on it, via `resolvedListIndex()` (falls back to first). `state.lastListIndex` updated in `render()` when real list selected.
- Tap entry: select + edit, caret at tap. Soft-keyboard Enter follows desktop Enter rule (first commits + stops, burst chains); Enter on blank commits nothing, stops. `chainable` flag through `newEntryBelow`/`editEntry` marks new-list flow (always chains, both platforms). New list name starts chain only if committed with Enter (`chainOnCommit` in `editList`); tap away just creates list. Chain ends on non-Enter blur (tap outside) → normal mode. Touch outside live field commits on lift (recovers to normal if `insert` with no focused field).
- Tap `.list-name`: select list (`entryIndex = -1`), edit name.
- `#actions`: `undo`, `redo`, `new-list`, `view`. Todo toggle = entry swipe right only. New plans via palette `[New plan]` (always shown on mobile; tap → search field returns as name field, focused; Enter creates).
- Per list (built in `render()`, hidden while editing): `.list-add` bottom-right = new entry at top; `.list-del` trash top-right over header, only while list empty (`data-empty`). Deleting last list drops plan (not `Plan`).
- Tap entry image → preview: non-modal `#img-view` (`show()` + focus), `--frost` dim over board; touch: ends above bottom bar, bar keeps height, `#m-palette` `visibility: hidden`, `#actions` swaps to `.img-act` (copy = view icon, delete = trash) by `data-mode="image"`. Copy fires on `click` (touch pointerdown ≠ user activation; Firefox clipboard needs it). Tap outside picture closes; own close handler, not `attachBackdropClose` (letterboxing hits `<img>`). Desktop: `Delete`/`Backspace`, `n` (new tab), `c` (copy as PNG), `Esc`.
- All modals close on backdrop tap. Anything dismissing on `pointerdown` (backdrop, palette rows via `fastTap`, `.confirm-btn`) calls `swallowNextClick()`.

## Styling (`public/styles.css`)
- Base look from `https://amazinaxel.com/css/cabin.css`, linked `crossorigin` (shares font preload's connection). CSP `style-src`/`font-src` allow amazinaxel.com. Headers = Sora 700.
- Rules (keep consistent with amazinaxel.com):
  - Colors = cabin tokens only (`--dark1..4`, `--light1`/`--light3`, `--blue1..3`, `--red`/`--yellow`/`--green`/`--purple`, `--frost`, `--edge`). `styles.css` adds only `--btn` (38px), `--gap` (`--m` + `--b`), `--bar` (`--btn` + 2 `--gap`). No aliases, no hex/rgba literals; alpha via `color-mix(in srgb, var(--x) N%, transparent)`.
  - No placeholders, ever (fields named by `aria-label` only).
  - Spacing = `--s` 4 / `--m` 8 / `--l` 16 only. Borders = `var(--b) solid`. No `border-radius`, square line caps.
  - Tones: page `--dark1`; surface (lists, bars) `--dark2`; borders/dividers + selected fill `--dark3`; editing fill `--dark4`; focus/selection outline (incl. palette cursor), accent text `--blue2`; active/primary (todo, confirm) `--blue3` (cabin `.active`).
  - Controls keep cabin defaults (glass fill, `--dark4` border, `--m` padding, 500-weight buttons, 0.5 disabled). Edit fields inside rows (`.list-name input`, `.entry textarea`) are invisible (no border/padding/background): row fill shows edit, text never moves.
  - Dialogs = cabin card, same as `~/Projects/site` modals (`--dark1`, `--blue3` border, 500px, top-anchored; content `form.body` = cabin `--l` padding, `--m` gap); dimmed by `--frost` box-shadow (Servo lacks `::backdrop`/modal UA styles). Touch: bottom-centered via cabin thumb-reach rule (`(hover: none) and (pointer: coarse)` or `.touch` ancestor; `#img-view` outranks with own margin). Tap highlight off in cabin `:root`. Generic pieces (thumb reach, `.scene > input` incl. its white-70% entry text = flurry `entry_text()`, `dialog.entry`) live in cabin, not here.
  - Focus: all from cabin. Fields `:focus { outline: none }` (`:focus`, not `:focus-visible`: WebKit/Servo draw a black ring otherwise); buttons keep the keyboard ring; hover ring only under `(hover: hover)`, so taps never leave it on.
  - Overrides of cabin only where the board needs them: html/body background split (hid `.bg`), 1.5 line-height, glyph bloom on `.entries` (paint cost).
- No desktop buttons: `#actions`, `.list-add`/`.list-del`, `.confirm-btn` `display: none` unless `body.touch`. Top bar = exception (shown, inert on desktop). Adding a desktop button = wrong; bind a key.

## Invariants
- `Plan` plan always exists (server + client).
- First paint renders only what's visible; `prewarm()` (idle slices after reveal) adds `body.warm` (lays out hidden lists), parks every other plan's lists + decodes their images, then preloads backgrounds. Touch-only nodes/listeners (list buttons, swipe, keyboard) never created on desktop; mouse drag-scroll never registered on touch.
- One render path. Single view = CSS state, not code fork.
- Routine saves ≤ one per `SAVE_INTERVAL` (5s); `saveNow()` (deletes, undo, images, background) immediate. `beforeunload` shows native prompt while write/upload pending.
- No image row the blob doesn't ref. Server `reconcile` every write + event-driven `sweep`; client never trusted to report deletions.

## Dev
`bun run dev` → `http://127.0.0.1:8787`, data `./data/plan.db` (localhost = secure context).
