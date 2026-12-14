# Renderer controls outside the UI kit

The [native control baseline](../../apps/desktop/src/renderer/src/raw-controls-baseline.json)
identifies each occurrence by file, component, element, input type and role.
This is the migration inventory for #5440. Counts refer to JSX sites, so a
menu item rendered for many rows counts once. The inventory includes menu
roots. It excludes the kit and tests.

The initial syntax-tree scan found 423 sites. The first migration left 293.
The second left 166. After migrating the menu surfaces and rows, composer,
header actions and segmented controls, 88 sites remain across 33 files.
The following groups account for every entry in the baseline.
The counts describe this review and grant no permission to add new sites.

| Group | Sites | Reason for retaining the current implementation and migration checks |
| --- | ---: | --- |
| Menus and their triggers | 2 | Project and environment triggers display a variable path or branch and anchor their menus. Check truncation, placement and focus restoration with long paths. |
| Navigation | 19 | Sidebar rows, breadcrumbs, settings tabs and back links, dock tabs and Git tree controls depend on selected state, row geometry or keyboard traversal. Test narrow widths and long labels, including hover actions. |
| Disclosures and linked rows | 18 | Tool calls, diffs, tasks and problem details combine expandable content or a jump target with a summary. Preserve accessible names, expanded state and nested targets. |
| Option surfaces | 14 | Swatches, provider and preset cards, engine choices and suggestions render distinct selected content. Preserve radio or pressed semantics and keyboard selection. |
| Draft and session editor | 3 | The usage meter anchors context details, the paste pill expands a block in place and the missing-project hint opens project selection. Check focus and send button position across these states. |
| Import and edit dialogs | 8 | MCP, skills, roles, subagents, plugins and rollout forms own validation and cancellation. Check nested prompts, dirty form dismissal and focus return before changing the dialog shell. |
| Viewer and minimap | 6 | The media surface, viewer actions and timeline ticks have image-relative or scroll-relative hit targets. Preserve zoom, navigation and active position. |
| Context details | 4 | Expandable usage and cost rows line up numerical columns. Keep the meter stable as detail rows change. |
| Window controls | 3 | Platform-specific titlebar hit areas must remain outside draggable regions. Verify native window behavior. |
| Command palette | 2 | The dialog and combobox share an active option and keyboard handler. Test selection, filtering and dismissal as a single widget. |
| File pickers | 2 | Hidden file inputs are the native bridge to file selection in both editors. Check repeated selection of the same file. |
| Connection drawers | 2 | Connection and context settings use scrollable editors. Check nested dialogs, focus and unsaved changes. |
| Shortcut badges | 2 | Editing captures keys and removing a binding changes focus order. Check conflicts and keyboard-only removal. |
| Markdown task item | 1 | The read-only checkbox represents document content. The author controls its value. |
| Permission dialog | 1 | Its host owns queue changes, expiry and confirmation shortcuts. The kit supplies the form controls and actions. Preserve initial focus on denial. |
| Settings shell | 1 | The full-window dialog owns pane navigation and unsaved changes. Check nested Escape behavior separately. |

For a new variant, follow [the UI development guide](ui.md). Reduce the
baseline in the same patch that migrates the corresponding sites.
