# SibuJS

A function-based frontend framework with fine-grained reactivity and no virtual DOM. Components are plain functions that return live DOM nodes, signals update only what depends on them, and nothing needs a compiler: it runs from a bundler or from a `<script>` tag.

[Documentation](https://sibujs.dev/) · [npm](https://www.npmjs.com/package/sibujs) · [Changelog](https://github.com/hexplus/sibujs/blob/main/CHANGELOG.md) · [License](https://github.com/hexplus/sibujs/blob/main/LICENSE)

**Contents:** [Install](#install) · [Quick start](#quick-start) · [Writing elements](#writing-elements) · [Lists and conditions](#lists-and-conditions) · [Data](#data) · [Router](#router) · [Server rendering](#server-rendering) · [Existing HTML](#existing-html) · [What is in the package](#what-is-in-the-package) · [Script tag](#script-tag) · [Requirements](#requirements) · [Guides](#guides) · [Development](#development)

## Why SibuJS

- **No virtual DOM.** A binding updates its own text, attribute or list range. A component runs once, not on every change.
- **Plain functions.** No classes, no rules about call order, no syntax that only a compiler understands.
- **Automatic dependencies.** `signal`, `derived` and `effect` track what they read.
- **Optional build step.** The Vite and webpack plugins optimize what you ship, but no application needs them.
- **Pay for what you import.** The core is small; the router, data fetching, server rendering and the rest are separate, tree-shakeable entry points.
- **TypeScript included.** Element props, signals and components are typed, with no extra package.

## Install

```bash
npm install sibujs
```

Without a bundler, use the [script tag](#script-tag).

## Quick start

```js
import { button, derived, div, h1, mount, p, signal } from "sibujs";

function Counter() {
  const [count, setCount] = signal(0);
  const double = derived(() => count() * 2);

  return div("counter", [
    h1(() => `Count: ${count()}`),
    p(() => `Twice that: ${double()}`),
    button({ on: { click: () => setCount((n) => n + 1) } }, "Increment"),
  ]);
}

mount(Counter, document.getElementById("app"));
```

`signal()` returns a getter and a setter. A function given as a child or as a prop (`() => count()`) is a binding: it runs again when a signal it read changes, and nothing else does.

## Writing elements

Every tag has a function. Children are the last argument; before them goes a class name or an object of props.

```js
import { button, div, h1, input, label, p, signal } from "sibujs";

const [email, setEmail] = signal("");

const form = div("page", [
  h1("title", "Welcome"),
  label({ for: "email" }, "Email"),
  input({ id: "email", type: "email", on: { input: (e) => setEmail(e.target.value) } }),
  button({ class: "primary", disabled: () => email() === "" }, "Continue"),
]);

const plain = div([h1("Only children"), p("No class, no props")]);
```

> **A single string is text, not a class.** `div("Hello")` shows "Hello". A string is a class name only when children follow it (`div("card", [...])`); for an element without children, write `div({ class: "card" })`. Development builds warn when a single string looks like a list of classes.

Two older forms still work: children in a `nodes` prop, and the `html` tagged template. New code should pass children as an argument.

## Lists and conditions

```js
import { button, div, each, input, li, mount, p, signal, ul, when } from "sibujs";

const [todos, setTodos] = signal([{ id: 1, text: "Read the README" }]);
let nextId = 2;

function Todos() {
  const field = input({ "aria-label": "New item" });
  const add = () => {
    setTodos((list) => [...list, { id: nextId++, text: field.value }]);
    field.value = "";
  };

  return div([
    field,
    button({ on: { click: add } }, "Add"),
    when(
      () => todos().length > 0,
      () => ul([each(todos, (todo) => li(() => todo().text), { key: (todo) => todo.id })]),
      () => p("Nothing to do"),
    ),
  ]);
}

mount(Todos, document.getElementById("app"));
```

`each()` keeps the DOM nodes of the rows whose key stays, and hands each row a getter for its current item.

## Data

```js
import { button, div, li, ul } from "sibujs";
import { query } from "sibujs/data";

function Users() {
  const users = query("users", async ({ signal }) => {
    const response = await fetch("/api/users", { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  });

  return div([
    () => (users.loading() ? "Loading" : users.error() ? "Could not load the users" : ""),
    () => ul((users.data() ?? []).map((user) => li(user.name))),
    button({ on: { click: () => users.refetch() } }, "Reload"),
  ]);
}
```

Results are cached by key and shared between components. The request is aborted when nothing needs it any more.

## Router

```js
import { div, h1, mount, nav } from "sibujs";
import { createRouter, lazy, Route, route, RouterLink } from "sibujs/plugins";

createRouter(
  [
    { path: "/", component: () => h1("Home") },
    { path: "/users/:id", component: () => h1(() => `User ${route().params.id}`) },
    { path: "/reports", component: lazy(() => import("./Reports.js")) },
    { path: "*", component: () => h1("Not found") },
  ],
  { preloadStrategy: "hover" },
);

function App() {
  return div([
    nav([
      RouterLink({ to: "/" }, "Home"),
      RouterLink({ to: "/users/7" }, "User 7"),
      RouterLink({ to: "/reports" }, "Reports"),
    ]),
    Route(),
  ]);
}

mount(App, document.getElementById("app"));
```

A lazy page is loaded when it is needed, or, with `preloadStrategy: "hover"`, when the reader points at its link. Meanwhile the page before stays on screen; after 200 ms a loading view is shown as well, which the `loading` option replaces or turns off. There are also nested layouts (`Outlet`), named routes, guards (`beforeEach`, `beforeResolve`, `beforeEnter`), scroll positions, a memory router for tests, and history and hash modes. [How the router works](https://github.com/hexplus/sibujs/blob/main/docs/architecture/router.md) has the details.

## Server rendering

`renderRoute()` takes the same table of routes as the browser. It waits for lazy pages, guards and data, and answers with the HTTP status:

```js
import { renderRoute } from "sibujs/ssr";
import { routes } from "./routes.js";

export async function handle(req, res) {
  const page = await renderRoute(routes, req.url, {
    document: { scripts: ["/assets/main.js"] },
  });
  if (page.location) return res.redirect(page.status, page.location);
  res.status(page.status).send(page.html);
}
```

The server DOM is built in: neither jsdom nor happy-dom is needed. The data that was loaded travels with the page, so the browser does not ask for it again. In the browser, `hydrate()` renders the page again in place of the server's, or, with `strategy: "adopt"` (and `hydration: "adopt"` on the server), binds to the elements the server sent. For a static host, `sibuVitePlugin({ prerender })` from `sibujs/build` writes every route as a file.

## Existing HTML

`enhance()` adds reactivity to elements that are in the page already, whatever wrote them:

```html
<div data-counter>
  <output data-ref="n">0</output>
  <button data-ref="inc">+1</button>
</div>
```

```js
import { enhance, signal } from "sibujs";

const [n, setN] = signal(0);

enhance("[data-counter]", (ctx) => {
  ctx.text("@n", () => n());
  ctx.on("@inc", "click", () => setN((v) => v + 1));
});
```

Islands do the same for one part of a page at a time, on load, when idle, when visible or on the first interaction: see the [guide to islands](https://github.com/hexplus/sibujs/blob/main/docs/islands.md) and the chess board in [`examples/chess`](https://github.com/hexplus/sibujs/tree/main/examples/chess).

## What is in the package

### `sibujs`, the core

| Area | Exports |
|---|---|
| State | `signal`, `derived`, `asyncDerived`, `writable`, `reactiveArray`, `ref`, `external` (state that SibuJS does not own) |
| Effects | `effect`, `watch`, `batch`, `untracked`, `retrack`, `nextTick`, `on` |
| Elements | a function for every HTML tag and common SVG tags, `tagFactory`, `html`, `Fragment`, `Portal`, `DynamicComponent` |
| Control flow | `when`, `match`, `show`, `each`, `lazy`, `Suspense` |
| Components | `mount`, `onMount`, `onUnmount`, `onCleanup`, `dispose`, `context`, `slot`, `getSlot` |
| Errors | `ErrorBoundary`, `catchError`, `catchErrorAsync`, `setGlobalErrorHandler` |
| Element behaviors | `action`, `registerAction`, `clickOutside`, `longPress`, `copyOnClick`, `autoResize`, `trapFocus` |
| Existing HTML | `enhance`, `enhanceAll`, `registerIsland`, `mountIslands`, `lazyIsland` |

### Entry points

| Import from | For | Some of the exports |
|---|---|---|
| `sibujs/data` | Data fetching, realtime | `query`, `mutation`, `infiniteQuery`, `resource`, `offlineStore`, `withRetry`, `debounce`, `throttle`, `previous`, `socket`, `stream` |
| `sibujs/browser` | Browser APIs as signals | `media`, `windowSize`, `resize`, `scroll`, `intersection`, `online`, `geo`, `clipboard`, `draggable`, `dropZone`, `urlState`, `title`, `hotkey`, `announce`, `FocusTrap`, `formatNumber`, `embed`, `defineElement` |
| `sibujs/patterns` | State and component patterns | `machine`, `store`, `globalStore`, `deepSignal`, `persisted`, `optimistic`, `timeline`, `eventBus`, `compose`, `withProps`, `defineComponent` |
| `sibujs/plugins` | Router | `createRouter`, `Route`, `Outlet`, `KeepAliveRoute`, `RouterLink`, `navigate`, `beforeEach`, `preloadRoute`, `createMemoryRouter` |
| | Translations | `setLocale`, `registerTranslations`, `t`, `translated`, `Trans` |
| | Plugin system | `createPlugin`, `plugin`, `inject`, `createModuleRegistry` |
| `sibujs/ssr` | Server rendering | `renderRoute`, `createRenderHandler`, `renderToStringAsync`, `renderToDocumentAsync`, `renderToSuspenseStream`, `hydrate`, `Head`, `componentIsland`, `generateStaticSite`, `createAction`, `scrollRestoration`, `serviceWorker`, `worker`, `wasm` |
| `sibujs/ssr/dom` | The server DOM alone | `createServerDocument`, `installServerDom` |
| `sibujs/motion` | Transitions, animation | `transition`, `TransitionGroup`, `viewTransition`, `springSignal`, `animate`, `reducedMotion` |
| `sibujs/widgets` | Widgets without styles | `fileUpload`, `contentEditable`, `isWidgetKeyEvent` |
| `sibujs/performance` | Large pages | `VirtualList`, `infiniteScroll`, `KeepAlive`, `startTransition`, `scheduleUpdate`, `normalizedStore`, `preloadModule` |
| `sibujs/devtools` | Debugging | `initDevTools`, `createDevtoolsOverlay`, `createProfiler`, `inspectSignal`, `captureSignalGraph`, `debugValue`, `strict`, `strictEffect` |
| `sibujs/build` | Build tools | `sibuVitePlugin`, `sibuWebpackPlugin`, `sibuRouteSplitting`, `lintSource` |
| `sibujs/testing` | Test helpers | `render`, `renderOnServer`, `fireEvent`, `waitFor`, `findByRole`, `checkA11y`, `mockRouter`, `mockStore` |
| `sibujs/ecosystem` | Adapters | `reduxAdapter`, `mobXAdapter`, `zustandAdapter`, `materialAdapter`, `chakraAdapter`, `antdAdapter` |

`sibujs/extras` has many of these under one name, without the router and the translations. Bundles are smaller with the entry points above.

What a function in `sibujs/browser` listens to is released by the `dispose()` it returns, so call that when the component goes:

```js
import { div, onUnmount } from "sibujs";
import { media } from "sibujs/browser";

function Layout() {
  const { matches: small, dispose } = media("(max-width: 640px)");
  const root = div(() => (small() ? "Small screen" : "Large screen"));
  onUnmount(dispose, root);
  return root;
}
```

Components with a design (dialog, tabs, select, calendar, toast) are in [sibujs-ui](https://github.com/hexplus/sibujs-ui), not in the framework.

## Script tag

The bundles put everything on `window.Sibu`:

```html
<div id="app"></div>
<script src="https://unpkg.com/sibujs@5/dist/cdn.dev.global.js"></script>
<script>
  const { signal, button, mount } = window.Sibu;
  const [count, setCount] = signal(0);
  mount(
    () => button({ on: { click: () => setCount((n) => n + 1) } }, () => `Clicked ${count()}`),
    document.getElementById("app"),
  );
</script>
```

| File | Contents |
|---|---|
| `dist/cdn.dev.global.js` | The core, with warnings: for development |
| `dist/cdn.global.js` | The core, without warnings: for production |
| `dist/cdn.full.dev.global.js` | The core and `sibujs/patterns` (`machine`, `store` and more), `KeepAlive`, `strict` and `strictEffect`: for development |
| `dist/cdn.full.global.js` | The same, for production |

Load exactly one of them: each defines `window.Sibu`, so the last one would win. In production, name a full version (`sibujs@x.y.z`) in the address, so that the file cannot change under your page.

## Requirements

- **Browsers:** Chrome and Edge 93, Firefox 92, Safari 15.4, or later. A test checks the source against these versions.
- **Node.js:** 22.3 or later, for server rendering and build tools. Server rendering keeps requests apart with `process.getBuiltinModule`, which older versions do not have.

## Guides

- [sibujs.dev](https://sibujs.dev/): documentation and API reference
- [Best practices](https://github.com/hexplus/sibujs/blob/main/docs/best-practices.md) and the [performance cookbook](https://github.com/hexplus/sibujs/blob/main/docs/performance-cookbook.md)
- [Islands and progressive enhancement](https://github.com/hexplus/sibujs/blob/main/docs/islands.md), and [islands inside another framework's page](https://github.com/hexplus/sibujs/blob/main/docs/interop.md)
- [State that SibuJS does not own](https://github.com/hexplus/sibujs/blob/main/docs/architecture/external-state.md)
- [Migrating from 4.x to 5](https://github.com/hexplus/sibujs/blob/main/docs/migration-4-to-5.md); the [changelog](https://github.com/hexplus/sibujs/blob/main/CHANGELOG.md) has upgrade notes for every release

## Development

```bash
npm install
npm run build         # dist/, which some of the tests read
npx vitest run        # unit tests
npm run test:browser  # Chromium, Firefox and WebKit; first: npm run test:browser:install
npm run lint
npm run typecheck
npm run size          # bundle sizes against their budgets
```

## License

MIT © [hexplus](https://github.com/hexplus)
