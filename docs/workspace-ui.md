# Workspace UI

Use `DashboardShell` and start each workspace screen with `PageHeader`. The shell sets the left edge and available width. Keep page-level wrappers full width. Constrain individual forms and prose where a shorter line improves readability. Tables and service panels can fill the workspace.

| Role | Standard |
| --- | --- |
| Workspace gutters | 16 px at mobile widths, 24 px at `sm`, 32 px at `xl` |
| Page heading | Inter, 24 px, semibold |
| Section and card title | Inter, 16 px, semibold |
| Control labels | Inter, 14 px. Editable text fields use 16 px |
| Compact, default, and large control heights | 32, 40, and 48 px |
| Control and panel radii | 8 and 12 px |
| Section spacing | 24 px between sections, 16 px between related groups, 8 px between closely related elements |

Use sections with `workspace-sections` when a page has multiple views. Keep their controls at the same left edge as the page header. Use Radix tabs for tab panels and ordinary links or buttons for navigation.

Use semantic background, foreground, and border colors. Pair each action surface with its matching foreground, such as `bg-primary` and `text-primary-foreground`. Reserve saturated color for status and data, and pair it with text or an icon. Review both themes when introducing a new state.

Prefer the shared Button, Input, Select, and Card primitives. Use `loading` on a Button during an asynchronous action and pair each field with an associated label. Keep errors associated with their fields and mark invalid fields with `aria-invalid`. Check keyboard focus and reduced-motion behavior alongside the mobile and desktop layouts.
