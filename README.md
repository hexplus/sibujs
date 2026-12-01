# SibuJS

A function-based frontend framework with fine-grained reactivity, direct DOM rendering, and zero compilation. **No Virtual DOM. No magic.**

[NPM](https://www.npmjs.com/package/sibujs) · [License](https://github.com/hexplus/sibujs/blob/main/LICENSE)

## Why SibuJS?

- **Zero VDOM:** No Virtual DOM and no component-tree reconciliation. Reactive bindings update their exact DOM targets directly; keyed collections reconcile only their own DOM range.
- **Function-Based:** Components are plain functions returning nodes. No classes, no hooks rules, no compiler-only syntax.
- **Fine-Grained Reactivity:** `signal`, `derived`, and `effect` track dependencies automatically and update at the value level.
- **No Build Step Required:** Runs natively in the browser (or via a `<script>` tag), with an optional Vite plugin for template compilation and other build-time optimizations.
- **Modular & Lean:** The core stays small; every advanced capability ships as a tree-shakeable subpath import, so you pay only for what you use.
- **Full-Featured:** When you need more, it's already there — router, i18n, SSR with streaming and hydration, islands & progressive enhancement, data fetching, state machines, and reactive wrappers for dozens of browser APIs.
- **TypeScript-First:** Written in TypeScript with typed props for common elements and full type inference across signals and components.

## Requirements

- **Node.js ≥ 22.3.0** for SSR and tooling. Node 18 and 20 are not supported —
  both are end-of-life, and SSR request isolation depends on
  `process.getBuiltinModule`, added in 22.3.
- **Browsers:** Chrome/Edge ≥ 93, Firefox ≥ 92, Safari ≥ 15.4. The floor is what
  the source actually requires (`Object.hasOwn`, `ParentNode.replaceChildren`
  and `new Error(msg, { cause })`), enforced by a build gate rather than only
  documented.

## Quick Start

```bash
npm install sibujs
```

```javascript
import { div, h1, button, signal, mount } from "sibujs";

function Counter() {
  const [count, setCount] = signal(0);

  return div("counter", [
    h1(() => `Count: ${count()}`),
    button(
      { on: { click: () => setCount(count() + 1) } },
      "Increment",
    ),
  ]);
}

mount(Counter, document.getElementById("app"));
```

### Authoring Style

Every tag factory accepts children as an optional second positional
argument. This is **the canonical authoring style** — no `nodes:` key
at any level of the tree. The first argument can be a className string,
a props object, or the children themselves.

> **Lone string = text child.** A string is treated as a className only when
> children follow it (`div("card", [...])`). A *lone* string is a text child —
> `div("Hello")` renders the text "Hello". For a childless styled element use
> `div({ class: "..." })`. Dev builds warn when a lone string looks like a class
> list (e.g. `div("space-y-6")`) so the class names don't silently render as text.

```javascript
import { div, h1, label, input, button } from "sibujs";

// Positional className + children — the default form for styled wrappers
div("page", [
  h1("title", "Welcome"),
  div("row", [
    label({ for: "email" }, "Email"),
    input({ id: "email", type: "email" }),
    button(
      { class: "primary", type: "submit", on: { click: handleSubmit } },
      "Submit",
    ),
  ]),
]);

// Children-only — bare containers
div([h1("Hello"), p("World")]);

// Text-only
h1("Hello, world!");

// Reactive children
div(() => `Count: ${count()}`);
```

Legacy forms — the `{ class, nodes }` prop object and the `html` tagged
template — remain supported by the runtime so existing code keeps
working, but they are no longer the recommended authoring style. When
both `props.nodes` and the positional second argument are present, the
positional wins.

## Learn More

For full documentation, guides, and advanced examples, visit our official website:

### 🌐 [sibujs.dev](https://sibujs.dev/)

---

## Core (`sibujs`)

The lean core: reactivity, rendering, and components. Everything below imports from the root.

### Reactivity
- **`signal`** — reactive value returned as a `[get, set]` tuple; reads inside effects auto-track.
- **`derived`** — memoized value computed from other signals.
- **`asyncDerived`** — derived value from an async computation, with loading/error state.
- **`effect`** — run a side effect whenever its tracked dependencies change.
- **`watch`** — observe specific sources and react to their new/old values.
- **`batch`** — group multiple updates into a single flush.
- **`untracked` / `retrack`** — read signals without subscribing, or re-enable tracking.
- **`reactiveArray`** — reactive array with fine-grained item tracking.
- **`writable`** — writable derived (two-way computed).
- **`ref`** — hold a DOM element or mutable value.
- **`nextTick`** — await the next reactive flush.

### Rendering & Control Flow
- **HTML/SVG tag factories** — `div`, `span`, `button`, … and SVG tags with the correct namespace.
- **`mount`** — render a component into a DOM node.
- **`html`** — tagged-template authoring (compiler-free, legacy-friendly).
- **`when`** — conditionally swap subtrees; **`show`** — toggle visibility without unmounting.
- **`each`** — efficient keyed list rendering (LIS-based diffing).
- **`match`** — pattern-matching over a value to pick a branch.
- **`Fragment`** — group children without a wrapper element.
- **`Portal`** — render a subtree elsewhere in the DOM.
- **`DynamicComponent`** — render a component chosen at runtime.
- **`lazy` / `Suspense`** — code-split async components with a fallback.
- **`slot` / `getSlot`** — named content slots.
- **Directives** — `clickOutside`, `longPress`, `copyOnClick`, `autoResize`, `trapFocus`.
- **`action`** — register reusable element behaviors.

### Components & Lifecycle
- **Functional components** — plain functions returning nodes.
- **Lifecycle** — `onMount`, `onUnmount`, `onCleanup`.
- **`context`** — dependency injection down the tree.
- **`ErrorBoundary`**: catch render-time errors and show a fallback (an unstyled `role="alert"` box with the message and Retry unless you pass your own).
- **`catchError` / `catchErrorAsync`** — scoped error handling helpers.

### Islands & Progressive Enhancement
- **`enhance` / `enhanceAll`** — attach fine-grained reactivity to existing server-rendered HTML with no build step (the third rendering mode alongside `mount` and `hydrate`).
- **`island` / `registerIsland` / `hydrateIslands`** — hydrate isolated interactive regions on demand.
- **`ctx.each`** — bind many elements the server already rendered (a board, a table, a keyboard) from one descriptor, with no new DOM.
- **`external`** — reactive integration with state SibuJS does not own: a domain engine, a canvas, an editor, a socket cache. `track()` where you read, `invalidate()` where you mutate.

Guides: [islands & progressive enhancement](docs/islands.md) · [external mutable state and update granularity](docs/architecture/external-state.md) · [running islands inside another framework's page](docs/interop.md). Reference application: [`examples/chess/`](examples/chess/).

---

## Subpath Modules

Upgrading from 4.x? Several exports moved in 5.0; see [the migration guide](docs/migration-4-to-5.md).

Import advanced features from focused entry points for optimal tree-shaking. `sibujs/extras` re-exports all of them for convenience.

### `sibujs/data` — Data fetching & realtime
`query` (cached async fetching), `mutation`, `infiniteQuery`, `resource`, `routeLoader`, `offlineStore`, `retry`, `debounce`, `throttle`, `previous`, plus `socket` and `stream` for realtime connections.

### `sibujs/browser` — Reactive browser APIs
Reactive wrappers for `media` queries, `resize`, `scroll`, `online`/`network`, `geo`, `battery`, `idle`, `permissions`, `clipboard`, `dragDrop`, `title`/`favicon`, `colorScheme`, `visibility`, `mouse`/`swipe`, `windowSize`, `urlState`, `broadcast`, `fullscreen`, `wakeLock`, `animationFrame`, `mutationObserver`, `bounds`, `keyboard`, `speech`, `gamepad`, `pointerLock`, `vibrate`, `textSelection`, `imageLoader`, and `format`. Also `intersection`, `timers`, accessibility helpers (`aria`, `focus`, `FocusTrap`, `hotkey`, `announce`), `embed` (allowlisted third-party players) and `defineElement` custom elements.

`media()` returns `{ matches, dispose }`, not a bare `() => boolean`. Its `matchMedia` listener stays attached until `dispose()` is called, so release it when the owner goes away:

```ts
import { media } from "sibujs/browser";

const { matches: small, dispose } = media("(max-width: 640px)");

small();   // reactive boolean
dispose(); // remove the matchMedia listener
```

### `sibujs/widgets`: headless widgets
`fileUpload` and `contentEditable`, plus `isWidgetKeyEvent` / `widgetKeyOwner` for keyboard ownership. Visual components (accordion, combobox, tabs, tooltip, select, popover, calendar, dialog, toast, pagination, forms) live in [sibujs-ui](https://github.com/hexplus/sibujs-ui), not in the framework.

### `sibujs/motion` — Transitions & animation
`transition`, `TransitionGroup`, `animationPresets`, `viewTransition`, `springSignal`, and `reducedMotion`.

### `sibujs/patterns` — State & component patterns
`machine` (finite state machines), `store`, `deepSignal` / `deepEqual`, `persist`, `optimistic`, `timeTravel`, `globalStore`, `eventBus`, `lazyEffect`; plus `hoc`, `composable`, `componentProps`, and `contracts`.

### `sibujs/plugins` — First-party plugins
**Router** — `createRouter`, `Route`/`Outlet`/`RouterLink`, nested routes, guards (`beforeEach`, `beforeResolve`, `afterEach`), programmatic navigation, `preloadRoute`, memory router, and per-route transitions. **i18n** — `setLocale`, `t`, `translated`, `Trans`, `registerTranslations`, live locale switching for text and attributes. Plus the plugin system (`modular`, `ecosystem`, `versioning`, `startup`).

### `sibujs/ssr` — Server rendering
`renderToStringAsync` / `renderToDocumentAsync` (one `await` until the page — data, lazy chunks, route loads — has settled), `renderRoute` (a URL through the router, with the HTTP status), a built-in server DOM (`sibujs/ssr/dom`, no happy-dom or jsdom needed), `hydrate` (replace, or opt-in `strategy: "adopt"` that binds to the server nodes), automatic data transfer, out-of-order streaming `Suspense`, component islands, `head` management, `renderToString`, static site generation, route actions/middleware, scroll restoration, service worker & web/wasm workers, and microfrontend helpers. Build-time pre-rendering for static backends is `sibuVitePlugin({ prerender })` in `sibujs/build`.

### `sibujs/performance` — Scheduling & optimization
Concurrent rendering (`startTransition`, `scheduleUpdate`), cooperative `scheduler`, `domRecycler`, `compiled` templates and their `bindAttrs` runtime, `chunkLoader`, `bundleOptimize`, `normalize`, `KeepAlive`, `VirtualList` and `infiniteScroll`.

### `sibujs/devtools` — Developer tools
`debug`, `debugValue`, `componentProfiler`, `signalGraph`, `introspect`, `devtoolsOverlay`, `strict` / `strictEffect`, HMR support, and source maps.

### `sibujs/build` — Build tooling
Bundler plugins (`vite`, `webpack`), template compilation, route splitting, static analysis, linting, `.d.ts` declaration generation, CDN helpers, and IDE integration.

### `sibujs/ecosystem` — Adapters
Adapters bridging third-party state managers (e.g. Redux, MobX) and UI component libraries.

### `sibujs/testing` — Test helpers
Utilities for testing components and reactivity.

### `sibujs/cdn` — Script-tag bundle
Self-registering IIFE build exposing `window.Sibu`, for use without a bundler.

There are two builds. Load **exactly one** — they both define `window.Sibu`, so
loading both leaves whichever came last in charge.

Development, with every diagnostic live:

```html
<script src="https://unpkg.com/sibujs@latest/dist/cdn.dev.global.js"></script>
```

Production, with diagnostics compiled out rather than merely disabled:

```html
<script src="https://unpkg.com/sibujs@latest/dist/cdn.global.js"></script>
```

Either way, the API is on `window.Sibu`:

```html
<script>
  const { signal, effect, div, mount } = window.Sibu;
</script>
```

Develop against `cdn.dev.global.js` and swap the one line to ship. The runtime
behaviour is identical; only the warnings differ.

### Patterns on the CDN

A `<script>` tag resolves no specifiers, so a no-build page cannot reach
`sibujs/patterns` — `machine` and its siblings were simply unavailable. They
ship in a second bundle, which is a superset of the one above:

```html
<script src="https://unpkg.com/sibujs@latest/dist/cdn.full.global.js"></script>
<script>
  const { signal, machine } = window.Sibu;   // Sibu.patterns is also there
</script>
```

It also carries the root exports 5.0 moved to subpaths (`KeepAlive`, `strict`,
`strictEffect`, `store`, `deepSignal`, `deepEqual`), so a script-tag page that
used them switches to this file and changes nothing else.

Load **one or the other**, never both. It is a separate file rather than a
merge so the default bundle keeps its byte budget: patterns costs ~13% gzip,
and most pages never call any of it. `cdn.full.dev.global.js` is the
development counterpart, and both are reachable as `sibujs/cdn-full` and
`sibujs/cdn-full-dev`.

A bundled app needs neither file — import from `"sibujs"` and let your
bundler define `__SIBU_DEV__` per build (the Vite and webpack plugins in
`sibujs/build` do this for you). The two CDN files exist because a `<script>`
tag has no bundler to make that choice.

---

## Ecosystem

- [SibuJS UI](https://github.com/hexplus/sibujs-ui) - Component library.

## License

MIT © [hexplus](https://github.com/hexplus)
