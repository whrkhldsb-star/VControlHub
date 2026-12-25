# VControlHub UI System

VControlHub is an operations console: people scan state, act, and leave. The
interface is calm and dense — neutral graphite (dark) or paper (light)
surfaces, one indigo brand colour reserved for the primary command of a view,
and semantic colour (green, amber, red, blue) only where something has a
state. Every change must work in Chinese and English, dark and light themes,
and at 320, 768 and 1440 CSS pixels without horizontal page scrolling.

The system is built so that **changing the look is a one-file edit**: colours
and geometry are tokens, every recurring element is a component or a data
attribute styled in one place, and tests stop new code from pasting styles
back into pages.

## Where things live

| Concern | Source of truth |
| --- | --- |
| Colours, radii, control heights, shadows, fonts, z-index, brand gradient | `src/app/styles/tokens.css` |
| Element styles keyed by data attributes (buttons, surfaces, menus, dialogs, tables) | `src/app/globals.css` (`@layer components`) |
| Fields (inputs, selects, textareas) | the `.ui-control` rule in `globals.css`; `UI_INPUT` (= `"ui-control"`) and `UI_LABEL` in `src/lib/ui/classes.ts` |
| Buttons and button-styled links | `src/components/action-button.tsx` |
| Dialog chrome: widths, overlays, placements | `src/components/modal-shell.tsx` |
| Content dialog layout (header / body / footer) | `src/components/ui/dialog.tsx` |
| Menus and click-outside / Escape handling | `src/components/ui/menu.tsx` |
| Label / value lists | `src/components/ui/key-value.tsx` |
| Number fields bound to a number | `src/components/ui/number-input.tsx` |
| Folded sections | `src/components/ui/disclosure.tsx` |
| Page layout, cards, lists, metrics, empty states | `src/components/page-shell.tsx` |
| Badges, notices, fields, tabs, switches, progress | `src/components/ui-primitives.tsx`, `status-badge.tsx` |
| Icons: navigation set and general set | `src/components/nav-icons.tsx`, `src/components/icons.tsx` |
| Navigation catalogue (groups, icons, mobile tabs, breadcrumbs) | `src/components/nav-items.tsx` |
| Shell: sidebar, top bar, command palette, shortcuts | `app-sidebar.tsx`, `app-topbar.tsx`, `global-search.tsx`, `keyboard-shortcuts.tsx` |

## Changing the look

| To change… | Edit |
| --- | --- |
| Brand colour | `--color-action*` (commands) and `--accent*` (links, selection) in both theme blocks of `tokens.css`; `--brand-gradient` for the logo tile |
| Corner radius | `--radius-control` (8px), `--radius-card` (12px), `--radius-dialog` (14px) |
| Control height / touch targets | `--control-height`, `--control-height-sm`, `--control-height-xs`; the `(pointer: coarse)` block raises them to `--touch-target` (44px) |
| Every button of a variant | the `[data-action-button][data-variant="…"]` rule in `globals.css` |
| Every card / well / tile | `[data-card]`, `[data-inset]`, `[data-tile]` in `globals.css`; card depth from `--surface-sheen` and `--card-shadow` |
| Page backdrop | `--canvas-glow`, `--canvas-glow-2` (the brand glow at the top of every page, on `body`) |
| Page title icons | `[data-page-icon]` in `globals.css`; the glyph comes from the navigation catalogue |
| Every dialog | `DIALOG_WIDTH`, `DIALOG_OVERLAY`, `dialogPanelClass` in `modal-shell.tsx`; motion in the Overlays section of `globals.css` |
| Every menu or popover | `[data-popover]`, `[data-menu-item]` in `globals.css` |
| Fields | `.ui-control` in `globals.css` (borders, background, padding, focus, disabled, placeholder) |
| Tables inside pages | the Tables section of `globals.css` (applies to every `<table>` under `PageShell`) |

Contrast is part of the token contract: text/background pairs in both themes
meet WCAG AA (4.5:1). `src/__tests__/design-tokens-action-color.test.ts`
checks the token file; `npm run ui:check` runs axe on every component state.

## Components

### Commands

- **`ActionButton`** (alias `Button`) — `variant`: `primary` (one per view),
  `secondary` (default for everything else), `outline` (prominent secondary,
  also the "on" state of a toggle), `ghost` (toolbars, low emphasis),
  `success` / `warning` / `danger` (neutral at rest, semantic text),
  `success-solid` / `danger-solid` (confirmations). `size`: `xs` · `sm` · `md`
  (default) · `lg`. `icon` / `iconRight` take an SVG; `loading` swaps the icon
  for a spinner and disables the button; `square` makes an icon-only button
  (give it an `aria-label`); `block` stretches it. `className` is for layout
  only (`ml-auto`, `w-full`), never for size or colour.
  A button that cannot be used here for a standing reason takes
  `blockedReason`, not `disabled` with a `title`: it looks disabled, stays
  reachable, and a press tells the reason in a short toast, because a phone
  never shows a `title`. `disabled` is for a moment (busy, sending).
- **`ButtonLink`** — the same look on a link (`next/link`, or a plain `<a>`
  with `external`). Plain `<a download>` links to API routes may carry the
  data attributes directly: `data-action-button data-variant data-size`.
- **`SubmitButton`** — form submit with `useFormStatus` pending label.
- **`IconButton`** — borderless icon control with a required label.
- Create buttons carry a `Plus` icon; never put `+`, emoji or arrows into a
  translated label.

### Surfaces

- **`Card`** — the standard container (`[data-card]`). `title`,
  `description`, `actions` render the header row; `footer` renders a
  hairline-separated action strip; `padding`: `none` · `sm` · `md` · `lg`;
  `as` picks the element.
- **`data-inset`** — a well inside a card (grouped fields, previews,
  sub-items). **`data-tile`** — a raised tile (metric cells, options).
  Both are attributes so any element can be a surface; keep padding classes
  at the call site.
- **`ListPanel` / `ListRow`** — titled list with count, actions and hairline
  rows; pass `empty` for the empty state.
- **`CountBadge`** — how many things a list, section or group holds, beside
  its title. `ListPanel` (`count`) and `Disclosure` (`count`) draw it
  themselves; a tab's count is its `badge`. Never "工单（75）" or
  "Tickets (75)" written into the title (a convention test fails on a
  title entry ending in a bracketed `{count}`); a command may say how many
  things it acts on ("批量批准（3）").
- **`SurfacePanel`** — titled card for create forms and secondary blocks.
- **`MetricPanel`** — a group of related figures in one card;
  **`StatGrid` / `StatCard`** — headline numbers under a page header. A
  `StatCard` with `accent` + `accentColor` colours its figure and carries
  the tone as a corner glow (`data-stat-tone`, strength `--stat-glow`).
  Their labels wrap rather than end in "…" (English labels are long), and
  the cells of a `MetricPanel` and the cards of a `StatGrid` share their
  rows (CSS subgrid: label, value, detail), so a label on two lines moves
  its whole row's values down together.
- **`MarkdownText`** — Markdown written in the console (announcements):
  rendered by `renderMarkdown` (`src/lib/markdown/render-markdown.ts`),
  which escapes the source before adding its own tags, so it renders the
  same on the server. For line-clamped previews use `markdownExcerpt`,
  never the raw source.
- **`EmptyState`** — `simple` inside a panel, `boxed` on its own. `title` says
  what is empty in a few words ("No budgets"); `text` (or children) says what
  to do about it; `action` is the way out (clear the filter, show everything).
  Not two sentences joined by a dash, and no button that repeats the form
  right above it.
- **`Disclosure`** — a folded section (advanced settings, migration tools,
  raw commands): `variant="card"` for page-level blocks (its title is an
  `<h2>`), `variant="inset"` inside a card or row. Native `<details>`, so it
  works in server components; no "(click to expand)" in labels — the chevron
  says it.
  A small fold inside a text or a row may be a bare `<details>`: `globals.css`
  gives its summary the same chevron.

### Type scale

Headings never size themselves: `ui-title-page` (h1, via `PageHeader`),
`ui-title-section` (card and section titles), `ui-title-dialog`,
`ui-title-group` (sub-sections, list item titles), `ui-title-caption` (small
muted group labels), plus `ui-eyebrow`. Sizes are tokens in `tokens.css`.
Field labels use `UI_LABEL` (= `ui-label`).

### Choices

- **`Chip`** — filter pills, multi-select toggles, suggestions (`selected`,
  `tone`, `size`, `dashed`); `ToggleChip` is a control-height chip.
- **`SegmentedControl`** — one value out of a few (toggle-button group with
  the pills look; `block`, `compactLabels`, per-option `tone`): a view switch,
  an account type, a method. Chips are for filters and multi-select; do not
  wrap them in a `radiogroup`.
- **Selectable tiles** — `data-tile` (or `data-inset`) with `aria-pressed`,
  `aria-checked` or `data-selected`; `CheckboxField variant="tile"`.
- **Drop zones** — `data-dropzone` (+ `data-drag-over`).
- **Batch action bars** — `data-action-bar`; position it at the call site.

### Status and feedback

- **`StatusBadge`** — the state of a thing (online, failed, paused): pill
  with a dot. **`Badge`** — a label or tag (channel, category, count).
- **`StatusScreen`** — whole-area message (404, offline, error boundary,
  missing permission).
- **`Notice`** — inline message with `tone` (`info`, `success`, `warning`,
  `danger`, `neutral`), optional `title`, `action` and dismiss. Use it instead
  of tinted boxes; whole cards are never coloured by state — put a
  `StatusBadge` on a neutral card.
- **`useToast`** — transient confirmation after an action.
- **The dashboard's attention block** (`src/components/dashboard/dashboard-attention.tsx`) is
  the one card that carries its state: a bar on its leading edge and an icon
  beside the headline, in the worst tone found. Its headline answers whether
  anything needs the account ("一切正常", "2 件事需要处理") at the page
  title's size. It always shows the same rows, one per check the account can
  make; a check it cannot make (no permission) is left out, never shown as
  clear.
- **`Spinner`**, **`InlineLoading`**, **`ProgressBar`**, skeletons in `skeleton.tsx`.

### Dialogs

- **`Dialog`** — content dialog: `title`, `description`, scrollable body,
  `footer` for actions (submit a form in the body with `form={id}`),
  `eyebrow`, `headerActions`, `closeLabel`/`closeButtonRef`, `size`, `busy` (locks Escape/backdrop while a request
  runs), `placement="sheet"` for a bottom sheet on phones.
- **`ConfirmDialog`** — destructive or important confirmations. Pass `busy`
  while the request runs and `error` when it is refused: the dialog stays
  open and shows the reason inside; close it only on success. Its title
  names what goes ("删除备份计划", "Delete backup schedule"); its confirm
  button says the act: "确认删除" / "Delete", "确认撤销" / "Revoke", "重命名" /
  "Rename" — not a bare "确认" / "Confirm", and in English not "Confirm
  delete". A step that only leads to the next dialog says so ("下一步" /
  "Next"). An inline two-step button may say "Confirm revoke" in its second
  state, where the question is the button itself.
- **`ModalShell`** — the primitive underneath, for custom layouts:
  `size` `sm` (24rem) · `md` (28rem, default) · `lg` (32rem) · `xl` (42rem) ·
  `2xl` (48rem) · `full` (64rem); `placement` `center` · `top` (tall,
  scrolling content) · `sheet` · `drawer` (right-hand panel); `backdrop`
  `default` · `strong` (media, terminals); `padded={false}` when the content
  lays out its own sections; `className` for layout only. `overlayClassName`
  and `panelClassName` replace the chrome entirely and are reserved for the
  command palette and the inline diff review.

### Menus

- **`Menu`** + **`MenuItem`** (`href` or `onSelect`, `icon`, `description`,
  `hint`, `checked`, `danger`, `disabled`), **`MenuSeparator`**, **`MenuLabel`** — closes
  on outside click, Escape (focus returns to the trigger) and selection;
  arrow keys, Home and End move between items. An item that is one of several
  choices (a sort key, a direction) takes `checked`: it is announced as a
  radio item and shows a tick — never a "✓" in its label.
- **`useDismiss`** — the same outside-click / Escape behaviour for custom
  popovers (account menu, notifications, model switcher). Style their panel
  with `data-popover` and rows with `data-menu-item`. Dialogs and these panels share one
  stack (`src/lib/a11y/layers.ts`): Escape closes the one opened last, so a menu in a dialog closes before the
  dialog, and a press elsewhere in that dialog closes the menu only.
- **`RowActions`** (`row-actions-menu.tsx`) — the actions of a list row, the
  same on every list and every screen: at most one stands on the row
  (`primary`: what one most often wants — open the output, run now, mark as
  read), every other one is in the "⋯" menu at the row's end; `danger` items
  go last, behind a separator, in the danger tone (delete, disable, reset a
  credential), and are never the standing one. Leave out what the row does
  not offer (`false`), keep a disabled item with its reason (`note`), and
  mark a running request `busy`. The menu opens in a portal and above its
  button when the screen or the phone's tab bar leaves no room below; opened
  inside a dialog (a server's details), it stands above the dialog.
  `RowActionsMenu` is the "⋯" button alone.

### Forms and data

- **`FormField`** (label, hint, error, wiring of `aria-describedby`; `mark`
  beside the label, outside its name; `actions` at the end of the label row),
  **`FormGrid`**, **`CheckboxField`**, **`Switch`**, **`SegmentedTabs`**
  (`variant="underline"` for page tabs, `"pills"` for filters) and
  **`TabNav`**, the same tabs as links between pages; both share
  `tabItemClass`.
- Fields use `UI_INPUT`; selects get the chevron automatically. Because the
  field look is a components-layer rule, a width or size utility next to it
  always wins: `cn(UI_INPUT, "w-40")` is 10rem wide.
- **`NumberInput`** (`src/components/ui/number-input.tsx`) — a number field
  bound to a number (`value`, `onValueChange`, `min`, `max`, `integer`). It
  keeps what is being typed: an `<input type="number">` bound straight to
  numeric state (`setValue(Number(e.target.value) || 30)`) cannot be emptied —
  the field refills itself while the person is still typing. Forms that hold
  the text themselves and parse it on submit do not need it.
- Every field has a visible label (`FormField`), not a placeholder standing
  in for one: a placeholder is gone as soon as something is typed, and a
  field that starts with a value ("80") never showed it at all. A
  toolbar's own search box (icon and placeholder) and a filter whose
  first option names it ("All statuses") may keep their label for screen
  readers only; a filter inside a panel, beside other labelled fields, is
  labelled like them.
- A panel's commands and filters sit in the panel they act on (the scan
  history's filters in the history), and a refusal is said in the panel
  where it was asked for, not at the foot of the page.
- A settings form is a `Card` (the AI ops and status page settings, every
  section of `/settings`): its fields in a `FormGrid` without boxes; in a
  field's label row the reset, only when it would change something, and
  its risk as a small icon; a section's own on/off `Switch` in the card's
  `actions`, the card only its header while off; in the `footer` the last
  change at the left and Save at the right.
- **`KeyValueList`** — label/value pairs (`columns`, `layout="inline"`,
  `mono` for hosts and ids, `wide` for long values, an em dash when empty).
- Tables inside `PageShell` are styled globally; write plain `<table>` markup.

### Page layout

`PageShell` (one frame for every page; `width="narrow"` caps reading-width
pages but keeps them left-aligned) → `PageHeader` (title, description, page
actions; link to another page only when it is the next step of this page's
workflow — general navigation belongs to the sidebar and ⌘K; the title
carries the page's navigation glyph as an icon tile automatically, so pages
never add their own) →
`Toolbar` (filters and commands) → content. Inside the application shell the
breadcrumb names the area, so page eyebrows are hidden.

A page that fills the screen and scrolls only inside its own panes (the AI
workspace) marks its root `data-fills-screen`: the shell then gives it exactly
the height the top bar, any announcement banners and the phone's tab bar
leave. Never size a page as the viewport minus the chrome (`100dvh - …`): a
banner is not in that sum, and it pushes the page's foot off the screen.

## Application shell

- **Sidebar** — collapsible groups (state remembered per browser; the daily
  ones and the current page's group start open, and the platform's own upkeep
  comes last), a pinned section (star any page), quick-service links, a
  collapsed icon rail (`[` toggles; the choice is stored in the `vch-sidebar`
  cookie so the server renders the right width), and the account menu at the
  foot, captioned "Account & preferences" under the account name (security,
  password, preferences, shortcuts, theme, language, sign out).
- **Top bar** — breadcrumb from `findNavLocation`, search, notifications,
  theme and language; it also names the browser tab and records recent pages.
- **Command palette** (⌘K / Ctrl+K or `/`) — recent pages, actions (theme,
  language, sidebar, shortcuts), pages and resources. The hint in the top bar
  and in the shortcut list names the key this keyboard has
  (`useModifierKey`: ⌘ on Apple systems, Ctrl elsewhere).
- **Shortcuts** (`?` lists them) — `G` then a letter jumps to a page (D
  dashboard, S servers, F files, T tasks, M monitoring, A alerts, R requests,
  N notifications, I AI, `,` settings). Shortcuts never fire while typing in a
  field, editor or terminal.
- **Phones** — four tabs (dashboard, servers, tasks, files) and "More", which
  opens the full navigation drawer: pinned pages first, then every group by
  name with only the current page's group open.
- **Something folded that stays** (the terminal workbench's pill) waits under
  the top bar at the right on phones and tablets and in the top bar's empty
  middle on wide screens (`TERMINAL_PILL_DOCK`): never over the tab bar, the
  assistant's message box or the upload panel, which hold the foot of the screen.
- **Keys for a touch screen** (the terminal's key row) are `ui-kbd` key caps at
  touch size (`data-size="key"`, 44 px; `aria-pressed` for a latched modifier).
  They keep the focus where it was (the mouse-down default is prevented) and
  act on click, so sliding the row sideways presses nothing.

## Interaction rules

- Use icons with accessible names or tooltips for utilities, selects for
  option sets, switches for booleans and labelled inputs for values.
- Every tab controls a named panel and supports arrow / Home / End keys.
- Preserve unsaved settings while changing tabs; changing the URL must
  preserve framework history state. Permission checks also apply to bookmarks.
- Cancel obsolete requests and delayed UI actions on navigation or unmount.
  Validate probe response bodies before showing a successful state.
- Show actionable errors next to the affected operation. Distinguish a failed
  list refresh from partially synchronised remote files.
- Where a result is shown:
  - a form's result (refusal or success that needs reading) is a `Notice`
    next to its submit button, in view, not at the top of a long page;
  - a confirmation's failure is shown in the dialog that asked (`error`),
    which stays open;
  - a row action without a dialog (toggle, run now, copy) reports by toast,
    and so does a plain "saved";
  - a failed load is a `Notice` with a retry, with no "nothing here" under
    it — an empty state means the load succeeded and found nothing.
- A form with an action (`useActionState`) keeps what was typed when the
  action answers with an error: React resets uncontrolled fields after any answer,
  so wire `usePreservedActionForm` (`src/lib/forms/use-preserved-action-form.ts`)
  into the form. File inputs cannot be restored; say so near them. After a success the fields go back to
  their first values, and a `<select defaultValue>` that stays mounted does not follow a new one: give a form that
  stays open a `key` made of what was saved.
- What people make, they can change: an edit opens the form it was made
  with, filled in, titled with what is edited ("编辑定时任务：名称") and
  submitted with "保存修改". It sends only the fields that changed — re-sent
  fields trip checks the change itself does not need (a schedule computed
  again from a time already past, a setting that takes a permission to
  change) — and closes without a request when nothing did. A field the
  person may not change is disabled with the reason beside it, not refused
  after the submit. While a form is open, the list's edit buttons wait for
  it; cancelling a form with unsaved input asks first
  (`useUnsavedChangesGuard`).
- Sentences come from the dictionaries, in the language of the page. What
  the server refuses with is shown as its sentence (`getErrorMessage`,
  `describeFailure`, `readRefusal` in `src/lib/http/error-message.ts`), never
  as a status code, a JSON body or a framework placeholder.
- A code the platform writes is shown through its label, never as the code:
  an audit action through `audit.action.<action>` (a test lists every action
  written without one), a background job's type through `getJobTypeLabel`
  and its stored English title through `getJobTitleLabel` /
  `getOperationTaskTitle` (`src/lib/i18n/domain-labels.ts`; a test fails on a
  job title in a form it does not know).
- One primary button per view; destructive actions confirm in-app
  (`ConfirmDialog`), never with `window.confirm`. A list row shows at most
  one action; its others are in its "⋯" menu (`RowActions`), the dangerous
  ones last.
- A list joined in code takes the page language's separator:
  `t("common.listSeparator")` ("、" / ", ") between names,
  `t("common.sentenceSeparator")` ("；" / "; ") between sentences; a list cut
  short ends with "…" as its last item. The convention test fails on "、",
  "；", "; " or ", " joined in page code (the comma-separated text of a tags
  field is an input format, not a sentence).
- A page is called what its sidebar entry says: the title may add words to
  the entry ("Costs" opens "Cost tracking") but not use others ("Commands"
  opened "Command templates", "API 令牌" opened "个人 API Token"). A panel
  names its own contents ("Download tasks"), not the page again.
- An empty state says what is empty as its `title` ("No playbooks yet"), what
  to do about it as `text` or children, and offers its button as `action`.
- A list page's create command ("New ticket", "Create template") is a
  button in its `PageHeader`, not in a toolbar or a form left open above
  the list. It opens the form in a `SurfacePanel` right under the header
  and hides while the form is open; the empty list offers the same command.
  The form has Cancel (asking first when something was typed), says a
  refusal inside itself, and closes once the thing exists. A page whose one
  job is the form (a deployment launcher) or whose command is one row
  (a backup type and a note) keeps it open. A list's count is the
  `ListPanel` count beside its title, once; search and filters show when
  there is something to search.
- A sentence is one dictionary entry with placeholders (`{count}`, `{name}`),
  never pieces joined in code: word order and punctuation belong to the
  language. Where a link follows a sentence, end the sentence and put the
  link after it. After a translated label, write the language's colon
  (`t("common.colon")`), not `": "`. Chinese entries use Chinese punctuation.
- Icons come from `src/components/icons.tsx` and `nav-icons.tsx`. Emoji and
  symbol characters (⚠ ▶ ✓ ⬇ ⭐ × ↑) are not icons: they are drawn differently
  on each system and do not follow the theme. A direction beside a number
  (received / sent, input / output) is an `ArrowDown` / `ArrowUp` icon with
  the word for screen readers (`sr-only`) and as the title.
- A link to a page of the application is a `Link` or a `ButtonLink`. A plain
  `<a>` is for files, exports and streams under `/api`, for another site
  (`external`), and for a jump within the page.
- Text the server stores in English for its own records (a version's note, a
  sync job's result line) is said in the page's language where it is shown
  (`versionNoteLabel`, `syncResultLabel`); what is stored stays as it is.
- `t(key, vars)` fills every placeholder; do not wrap it. A hook or component
  that shows toasts takes a `ToastFn` (exported by `toast-provider.tsx`), not a
  type of its own. Sizes and rates go through `src/lib/format/bytes.ts`.

## Rules enforced by tests

`src/components/__tests__/ui-conventions.test.ts` fails when new code:

- sizes an `ActionButton` / `ButtonLink` with `!px-` / `!py-` / `!text-` /
  `!min-h-` / `!rounded` overrides instead of `size` / `square`;
- renders `<Link data-action-button>` instead of `<ButtonLink>`;
- passes `overlayClassName` / `panelClassName` to `ModalShell` outside the
  allowlist, or hand-rolls a `fixed inset-0` overlay;
- uses the legacy `data-primary` attribute;
- starts or ends a translated label with `+ ` or an arrow (`→`, `←`, `↑`,
  `↓`);
- draws an icon with a symbol character (`×`, `✕`, `✓`, `↑`, `↓`, `▶`, `⚠`…)
  instead of the icon set; keys shown as keys (`ui-kbd`) are the exception;
- calls `crypto.randomUUID` in browser code instead of `randomId()`
  (`src/lib/ui/random-id.ts`): the former exists only in a secure context, and
  an installation reached at `http://<IP>` is not one;
- sizes a heading without a `ui-title-*` class;
- draws fields, buttons, button-styled links or surfaces with pasted
  border + background + radius instead of `UI_INPUT`, the button components
  or `data-card` / `data-inset` / `data-tile` / `data-popover`;
- uses `ModalShell` directly for a content dialog, or `window.confirm`;
- binds an `<input type="number">` to numeric state by converting in
  `onChange` instead of using `NumberInput`;
- links to a page of the application with a plain `<a href="/…">`;
- sets text in capitals with `uppercase` (labels, eyebrows and table headers
  keep the case they are written in; an initial or an HTTP method is written
  in capitals by the code).
- gives a `ConfirmDialog` an `onConfirm` that throws its promise away
  (`() => void …`) without `busy`: the dialog waits only for a promise it gets;
- puts `data-action-button` on a raw `<button>` instead of using
  `ActionButton`, or sizes a `StatusBadge`, `Badge` or `Notice` with `!`
  overrides instead of its `size`;
- adds a read through `useResourcePolling` with `intervalSeconds: 0` (a read
  that never polls is `useApiResource`) or a refusal drawn as a red
  `<p role="alert">` (it is a `Notice`): two counts that may only go down.

Each of these rules is also run on a sample of what it forbids, so a rule that
stops matching fails rather than passing in silence.

`src/lib/i18n/__tests__/dictionary-text.test.ts` fails when a Chinese entry
puts half-width punctuation next to Chinese text, when an entry starts or
ends with a space or starts with a joining mark such as "，" (a piece of a
sentence joined in code; a label's `": "` and list separators are allowed),
or when an entry writes an ellipsis as three full stops (paths, links and
example values excepted), or when an English count is followed by a bare
plural noun. A count's noun takes its form from the number:
`"{count} {count|item|items}"` reads "1 item" and "3 items" (`interpolate`
picks the first word for 1, the second otherwise; a verb can go with it,
`{count|file is|files are}`). Chinese entries do not need it. A number and
its word are one entry (`"{count} 个待审批"`, `"{count} pending"`), never
`` `${count} ${t("…")}` `` in code. English labels are written in sentence case
("New playbook", "Alert rules"); names keep their capitals (products,
providers, acronyms, the built-in templates and the catalog's apps), and the
test fails on a label that capitalises every word, or any word inside a short
label that is not a name, an acronym, a key or a page of the application
(after a colon, a middle dot, a dash or a full stop a new phrase starts). A
count's plural is its form, never "file(s)". Both languages quote with curly
quotation marks (“名称”, “name”); Chinese does not use 「」, and an ASCII quote
stays only where it is a character of its own (the ones Windows forbids in
names). The test fails on either.
`src/app/manifest.test.ts` keeps the manifest's two colours equal to the
tokens'.

`src/components/__tests__/data-tone-vocabulary.test.ts` keeps `data-tone` to
the tone names (`Tone` in `src/lib/ui/classes.ts`) that `globals.css` defines.
Test helpers in `src/test/ui-assertions.ts` check touch targets and bottom
sheets through the data attributes rather than pixel classes.

## Tailwind 4 notes

- `cn()` joins classes; it does not resolve conflicts. Two utilities for the
  same property (`mb-4` and `mb-0`) both ship and CSS order decides — use a
  component prop (`size`, `padding`) instead of overriding.
- `space-y-*` is zero-specificity in Tailwind 4, so a child's own margin
  utility (`mb-0`) silently removes the gap. Prefer `flex flex-col gap-*` for
  page sections; `Toolbar` and `StatGrid` drop their default margin when you
  pass one.
- Arbitrary `bg-[var(--x)]` is a colour; gradients need `bg-[image:var(--x)]`.

## Verification

- `npm run ui:showcase -- <dir>` builds a standalone reference page with every
  shared component (no server or database needed); `npm run ui:check -- <dir>`
  checks it at 320/768/1440px in both themes for overflow, axe WCAG A/AA and
  runtime errors, and saves screenshots. Rebuild it after changing tokens or
  a component.
- `e2e/ui-upgrade.spec.ts` checks the servers, files and settings pages across
  themes, languages and widths with accessibility scans and screenshots.
  Server probes are stubbed only in this visual suite; fixture writes require a
  loopback audit/test database and an isolated account.
- `e2e/ui-site.spec.ts` discovers concrete pages from the route catalog. Set
  `UI_FULL_MATRIX=1` to inspect every page in both languages, both themes and
  all three widths (headings, document response, runtime errors, horizontal
  overflow, WCAG A/AA, full-page screenshot).

Route skeletons use `RouteLoading` to share the finished page's gutters.
Error, permission, empty and busy states remain distinct; the absence of
failures is not a red alert.
