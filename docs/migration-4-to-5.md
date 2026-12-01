# Upgrading from 4.15.x to 5.0

SibuJS 5.0 is a size and scope release. The framework keeps reactivity,
rendering, routing, SSR and the headless building blocks. Visual UI components
(styled widgets, dialogs, toasts, forms, pagination) now live only in
[sibujs-ui](https://github.com/hexplus/sibujs-ui), which already ships improved
versions of all of them. A few rarely used root exports moved to the subpaths
they belong to.

Nothing about signals, effects, tag factories, `each`, `when`, `mount`,
`hydrate`, the router, SSR or islands changed. Most applications only update
some import paths.

What you get: the default CDN file (`cdn.global.js`) is about 5,490 B gzip
(13%) smaller, and a bundled app importing `signal`, `div` and `mount` is
about 1,230 B gzip smaller.

## Checklist

1. Replace imports of the [moved root exports](#moved-out-of-the-root-entry).
2. Replace every `sibujs/ui` import ([the subpath is gone](#the-sibujsui-subpath-is-gone)).
3. Replace the [removed widgets](#removed-widgets-use-sibujs-ui) with sibujs-ui
   components.
4. Check pages that relied on the [`ErrorBoundary` default look](#errorboundary-default-fallback).
5. Script-tag pages: switch to `cdn.full.global.js` if you use any moved
   export ([CDN](#script-tag-pages)).
6. If you call `strict()` / `strictEffect()`, note the [dev-mode change](#strict-and-stricteffect).

TypeScript reports every broken import, so `tsc --noEmit` after updating is
the fastest way to find them.

## Moved out of the root entry

| 4.x (`sibujs`) | 5.0 |
| --- | --- |
| `store` | `sibujs/patterns` |
| `deepSignal`, `deepEqual` | `sibujs/patterns` |
| `KeepAlive` | `sibujs/performance` |
| `strict`, `strictEffect` | `sibujs/devtools` |

```ts
// 4.x
import { signal, store, deepSignal, KeepAlive } from "sibujs";

// 5.0
import { signal } from "sibujs";
import { store, deepSignal } from "sibujs/patterns";
import { KeepAlive } from "sibujs/performance";
```

The functions themselves are unchanged.

## Removed from the root entry

| 4.x (`sibujs`) | 5.0 |
| --- | --- |
| `ErrorDisplay` | Removed. Pass your own `fallback` to `ErrorBoundary`, or use sibujs-ui's `Alert`. |
| `Loading` | Removed. Use sibujs-ui's `Spinner` or `Skeleton`, or any element of your own. |

```ts
// 4.x
Suspense({ nodes: () => Page(), fallback: () => Loading() });

// 5.0
Suspense({ nodes: () => Page(), fallback: () => p({ class: "loading" }, "Loading...") });
```

## The `sibujs/ui` subpath is gone

Its non-visual modules moved to the subpaths that match what they do. Its
visual and form modules were removed: sibujs-ui provides them.

| 4.x (`sibujs/ui`) | 5.0 |
| --- | --- |
| `VirtualList`, `infiniteScroll` | `sibujs/performance` |
| `bindAttrs`, `bindBoolAttr`, `bindData` | `sibujs/performance` |
| `intersection`, `lazyLoad` | `sibujs/browser` |
| `interval`, `timeout` | `sibujs/browser` |
| `embed`, `setEmbedPolicy`, `DEFAULT_EMBED_SANDBOX` | `sibujs/browser` |
| `aria`, `focus`, `FocusTrap`, `hotkey`, `announce` | `sibujs/browser` |
| `defineElement`, `svgElement` | `sibujs/browser` |
| `eventBus`, `lazyEffect` | `sibujs/patterns` |
| `hoc`, `composable`, `componentProps`, `contracts` helpers | `sibujs/patterns` (they were already there; `sibujs/ui` re-exported them) |
| `form`, `bindField`, `formAction`, validators (`required`, `minLength`, `maxLength`, `email`, `min`, `max`, `matchesPattern`, `custom`) | Removed. Use sibujs-ui's form components, or signals plus your own validation. |
| `dialog` | Removed. Use sibujs-ui's `Dialog`, `AlertDialog`, `Sheet` or `Drawer`. |
| `toast` | Removed. Use sibujs-ui's `Toaster` / `toast` (sonner). |
| `pagination` | Removed. Use sibujs-ui's `Pagination` with a page signal. |
| `hover` | Removed. Use sibujs-ui's `HoverCard`, or `mouseenter` / `mouseleave` listeners. |
| `scrollLock` | Removed. Set `overflow: hidden` on `document.body` while an overlay is open, and restore the previous value when it closes. |
| `createDialogAria`, `createFocusManager`, `createListbox` | Removed. sibujs-ui's components carry their own ARIA wiring; `FocusTrap` (`sibujs/browser`) still traps focus. |
| `inputMask` and its presets (`phoneMask`, `dateMask`, `creditCardMask`, `timeMask`, `ssnMask`, `zipMask`) | Removed. Use sibujs-ui's `InputOTP`, or format in an `input` listener. |
| `scopedStyle`, `withScopedStyle`, `removeScopedStyle` | Removed. Use a stylesheet, CSS modules, or Tailwind (as sibujs-ui does). |

```ts
// 4.x
import { VirtualList, intersection, eventBus } from "sibujs/ui";

// 5.0
import { VirtualList } from "sibujs/performance";
import { intersection } from "sibujs/browser";
import { eventBus } from "sibujs/patterns";
```

`sibujs/extras` still re-exports everything that remains.

### A form without `form()`

Validation was the main thing `form()` did, and it is a few lines with signals:

```ts
import { derived, signal } from "sibujs";

const [email, setEmail] = signal("");
const emailError = derived(() => (/^[^@\s]+@[^@\s]+$/.test(email()) ? null : "Invalid email address"));

input({ type: "email", value: email, on: { input: (e) => setEmail((e.target as HTMLInputElement).value) } });
p({ class: "error" }, () => emailError() ?? "");
```

For labelled fields, descriptions and error messages with consistent styling,
use sibujs-ui's `Field` and `Form*` components.

## Removed widgets: use sibujs-ui

`sibujs/widgets` keeps the headless pieces sibujs-ui has no counterpart for:
`fileUpload`, `contentEditable`, and `isWidgetKeyEvent` / `widgetKeyOwner`.
The rest were removed:

| 4.x (`sibujs/widgets`) | sibujs-ui |
| --- | --- |
| `accordion` | `Accordion` |
| `combobox` | `Combobox` |
| `tabs` | `Tabs` |
| `tooltip` | `Tooltip` |
| `select`, `selectMenu` | `Select`, `NativeSelect` |
| `popover` | `Popover` |
| `datePicker` | `Calendar` (with `Popover` for a picker) |

The 4.x widgets were headless state machines you wired to your own markup;
the sibujs-ui components render accessible, styled markup for you. Replace the
widget call and your hand-written markup with the component.

## `ErrorBoundary` default fallback

Without a `fallback` option, a boundary used to render `ErrorDisplay`: a dark,
styled panel with stack frames, a copy button and a Reload button. It now
renders a small unstyled box, and the framework injects no stylesheet:

```html
<div class="sibu-error-fallback" role="alert">
  <p class="sibu-error-message">…the error message…</p>
  <button class="sibu-error-retry" type="button">Retry</button>
</div>
```

The class names are stable, so you can style it from your own CSS. For a
richer display, pass `fallback`:

```ts
ErrorBoundary(
  { fallback: (error, retry) => div({ class: "my-error" }, [p(error.message), button({ on: { click: retry } }, "Try again")]) },
  () => RiskyPage(),
);
```

The boundary container keeps its `sibu-error-boundary` class but no longer
gets `position: relative` from an injected stylesheet. Add it in your CSS if a
fallback of yours positions itself absolutely.

## Script-tag pages

`cdn.global.js` no longer contains `store`, `deepSignal`, `deepEqual`,
`KeepAlive`, `strict` or `strictEffect`. `cdn.full.global.js` (core plus
`sibujs/patterns`) carries all of them, so a page that used any of them
switches the file and changes nothing else:

```html
<script src="https://unpkg.com/sibujs@5/dist/cdn.full.global.js"></script>
<script>
  const { signal, store, KeepAlive } = window.Sibu;
</script>
```

`ErrorDisplay` and `Loading` are in neither file.

## `strict()` and `strictEffect()`

They now compile out of production builds. With a `__SIBU_DEV__` define (the
Vite and webpack plugins, any bundler configured to define it, and the CDN
files) dev mode is fixed at build time: production builds, including
`cdn.global.js`, contain no double run at all, and setting the global later
changes nothing. Use `cdn.dev.global.js`, or a development build, to get it.
An unbundled load (no define) still reads a global `__SIBU_DEV__` on each
call.

## Bundler users: nothing else to do

The published package now emits its dev flag as a `const`, so your bundler's
`__SIBU_DEV__: false` define removes the library's dev-only code from
production builds. Previously part of it survived. You get the smaller bundle
without changing anything.
