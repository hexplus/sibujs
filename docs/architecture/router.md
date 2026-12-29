# Router Architecture

## Problem

Map a URL to a component tree, and keep browser history, route state, and the
DOM in agreement — while navigations can be superseded at any `await` by a user
clicking a different link, a `popstate`, or router teardown.

The hard part is not matching. It is **ownership**: deciding which of several
in-flight navigations is allowed to change anything.

## Where the code is

`src/plugins/router.ts` is the entry: it lists what is public and has no code of
its own. The parts are in `src/plugins/router/`:

| File | What is in it |
|---|---|
| `sibuRouter.ts` | the `SibuRouter` class: navigations, late pages, the route table, `destroy()` |
| `routerLocation.ts`, `routerHistory.ts`, `routerScroll.ts` | the layers it extends, in that order: addresses and routes; history entries and the way back from a refused one; the scroll of a navigation |
| `matcher.ts`, `normalizeRoutes.ts` | the route table (matching itself is in `../routePattern.ts`, shared with the server) |
| `guards.ts`, `navigation.ts`, `loader.ts` | guards and hooks; options, cancellation and failure of one navigation; loading components |
| `scroll.ts`, `historyEntry.ts`, `urls.ts`, `utils.ts` | functions without a router: stored positions, `history.state` keys, targets and queries |
| `route.ts`, `keepAliveRoute.ts`, `outlet.ts` | the three outlets |
| `scope.ts`, `gate.ts`, `attach.ts`, `bootstrap.ts`, `loading.ts`, `instanceKey.ts` | what they share: the scope of a page, paused branches, waiting for the document, empty outcomes, loading views, when a page is kept |
| `instance.ts`, `create.ts`, `api.ts` | the current router, its creation and end, the functions applications call on it |
| `routerLink.ts`, `suspense.ts`, `preload.ts`, `routerPlugin.ts`, `transition.ts`, `memory.ts` | one public feature each |

A layer may use what is above it in that list of three, never below: what it needs
from a later one is declared `abstract`. The files import each other without cycles.

## The navigation transaction model

Each navigation is a transaction owning an `AbortController`. Starting a new
navigation aborts the previous one, so at most one transaction is ever active.

```text
navigate("/b")
    │
    ▼
abort previous navigation
    │
    ▼
resolve target path ──► reject unsafe URI schemes
    │
    ▼
same route as current? ──yes──► fail: "duplicated"
    │ no
    ▼
run beforeEach guards (global)
    │
    ▼
match route
    │
    ▼
run beforeEnter guards (per matched route, outer → inner)
    │
    ▼
resolve redirects (bounded, depth ≤ 10)
    │
    ▼
run beforeResolve guards (global)
    │
    ▼
┌─────────────────────────────────┐
│  COMMIT BOUNDARY                │
│  is this navigation still       │
│  the active one?                │
└─────────────────────────────────┘
    │ no ──────────► fail: "aborted", change nothing
    │ yes
    ▼
update history (unless skipHistory)
    │
    ▼
set current route  ──► outlet re-renders reactively
    │                    (instances read their own route — see
    │                     "Route-instance scope")
    │
    ▼
run afterEach hooks
    │
    ▼
apply scroll behaviour
```

### The commit boundary

Everything above the boundary is preparation and may be discarded freely.
Everything below mutates shared state. This is the single place the governing
invariant is enforced:

> **Only the currently active navigation may commit router state.**

A superseded navigation looks like this:

```text
transaction A                     transaction B
     │
     ├─ await beforeEnter guard
     │                                 │
     │                            B starts, aborts A
     │                                 │
     │                            B commits ──► /fast
     │
  guard resolves
     │
     ▼
  commit boundary: A.signal.aborted?
     │
    yes
     │
     ▼
   STOP — no history write, no route change,
          no afterEach, no scroll
```

The check lives at the boundary rather than after each individual `await`
because the boundary is where every path converges, and redirect recursion
re-enters it on every hop. Two additional checks exist purely to stop stale work
early: after a route's `beforeEnter` answers, and before the loop in each global
guard runner, because an empty guard list would otherwise never reach the in-loop
check.

Waiting for a guard never outlives the navigation. `beforeEach`, `beforeEnter`
and `beforeResolve` guards all stop being waited for when the navigation is
replaced, when the router is destroyed, or when `guardTimeout` passes, so the
caller of `push()` always gets its result. The guard's own work cannot be stopped;
what it answers afterwards is ignored. An error it ends with after `guardTimeout`
is written to the console: the navigation had failed with "Guard timeout", which
does not tell why.

### Post-commit side effects cannot revoke a navigation

The boundary cuts the transaction in two, and the halves have opposite powers:

```text
resolve · guards · load
commit route + history
──────────────────────────── COMMIT BOUNDARY
afterEach hooks
scroll behaviour
```

```text
pre-commit work      CAN prevent the navigation
post-commit work     CANNOT revoke it
```

Once the route and history are committed they are authoritative. Anything below
the boundary is an optional, fallible side effect, and its failure is reported
rather than promoted into a navigation failure. The forbidden state is a
`NavigationResult` that disagrees with the router's own state:

```text
router.currentRoute.path === "/b"   and   location shows /b
                    but
await router.navigate("/b") → { success: false }
```

`scrollBehavior` is the concrete case. It is a **browser-only** hook, and it is
handled in this order:

```text
scrollBehavior configured?
        ↓ yes
scrolling primitives available?   (requestAnimationFrame AND window.scrollTo)
        ↓ no  → return without invoking the callback
        ↓ yes
new page in place of the outgoing one?
        ↓ no  → wait until it is; a newer navigation takes over
        ↓ yes
invoke scrollBehavior, isolated    → throws? report, keep the navigation
        ↓
position returned?
        ↓ no  → return
        ↓ yes
schedule the scroll, isolated      → throws? report, no uncaught async error
```

#### The scroll waits for the page

A navigation commits before a page that is not loaded yet is on screen, and the
outgoing page stays until then. Scrolling at the commit moved *that* page, and a
position restored on Back was cut to its height. So the commit only records the
scroll (`pendingScroll`), and `settleScroll()` carries it out:

- Each outlet tells the router when a pass starts (`outletBusy`) and when it
  reaches its outcome (`outletIdle`): the page, its error view, nothing to
  render, or teardown. The scroll waits for the outlets that **replace something**:
  busy at the commit, with the page of an earlier pass still on screen. That is
  `Route()` or, under a layout that stays, only its `Outlet()`. An outlet that
  shows nothing, is detached, or whose branch is paused by a leave, does not
  count.
- **An outlet inside the page they show is not waited for.** Otherwise a new
  layout would stand at the old page's position while its inner page loads, for
  good if that never arrives. The scroll is made for the layout, in the frame
  that first paints it, so an inner page whose code is already loaded is in place
  when the hook measures.
- **It is made again if the layout alone could not get it right**
  (`needsInnerPage()`): the element `to.hash` names was not there, or the
  document was too short for the saved position. The hook is called a second time
  when the inner page has arrived. A hash that names nothing (`#tab=settings`)
  cannot be told from a target still to come, so it gets the second call too, and
  the same answer.
- **A scroll by the reader or the application ends it.** Until the second
  position is applied, `watchReader()` looks for scrolls that lead away from where
  the router sent the page. Coming closer is not their doing, or does no harm: a
  smooth scroll on its way, the browser restoring the same position. Input events
  would miss a dragged scrollbar, assistive technology and the application's own
  scrolls.
  - The position is also **asked for** before the second call and before it is
    applied. The `scroll` event comes with the next frame, after a page that
    scrolls in its `connectedCallback` would have been overruled.
  - A position read right after the inner page went in may be the **browser's**
    doing: scroll anchoring moves the page along when content goes in above what
    is in view. What tells the two apart is an element in view (`findLandmark()`):
    anchoring leaves it where it is in the window, a scroll does not. Fixed and
    sticky elements are no use for that.
- **The first page scrolls at the commit, loaded or not.** It replaces nothing.
  What is on screen is the server's markup of that very page, which the reader
  may already be scrolling, or a reload whose position the browser is restoring.
  Until an outlet shows it, a navigation to another path treats that markup as
  the outgoing page (`openingPath`).
- **Until then outlets are empty.** The route a router starts with has the path
  `/`, but no guard has answered for it, so it matches no page (`matchShown()`),
  also after the first navigation was refused.
- **An outlet shows the records of the committed route**, whatever the table has by
  now: those are the ones the guards were asked about. Where a guard changes the
  table, `performNavigation()` starts over with the records that are there then.
  Where it has none, one may be added later (`addRoute()`), for the address or inside
  the layout. The router then navigates to the same address again (`askLate()`), which
  asks the guards and leaves the scroll and the history alone. A page that is on
  screen stays, whatever the table has. An outlet that is mounted after that, when no
  other one shows the page, does not start with one that the table has no more for the
  address (`isOutdated()`): it waits for the same navigation. Guards that refused a
  page are asked again by a navigation of the application, not by every change of the
  table (`wasAsked()`).
- With nothing to wait for, all of it happens at the commit, as it always did.
- **The hook is called at that point too, not at the commit.** It returns
  coordinates, and coordinates only mean something in the page they are for: a
  hook can look up the element `to.hash` names, which was impossible before. The
  cost is that it can no longer read the outgoing page.
- The position is applied in the next animation frame, which comes before the
  new page's first paint.
- **A page that is on screen gets its scroll before it is left**
  (`flushScroll()`). What a page looks like while the next one loads must not
  depend on whether its frame came before the next navigation; in a hidden tab
  that frame does not come at all. So a newer navigation only ever finds a scroll
  that waits for a page. One that is refused by a guard changes nothing: the page
  being loaded is still the one the reader will see.
- **The newer navigation takes over a scroll whose page never came**
  (`scrollRequest()`): the hook gets the `from` of the replaced navigation, the
  route still on screen. Without that, a page that adds a query to its own
  URL while it loads would be a navigation from itself to itself, and a hook that
  skips those would leave it at the outgoing page's position. If it does so with
  `replace`, the entry is the same one and keeps its saved position. Once a
  layout has had its scroll, this holds for the same path only, and only while
  the reader has not moved. Guards and `afterEach` always get the real `from`.
- `tests/router-scroll-matrix.test.ts` runs every state of a pending scroll
  against every navigation that can come next. A new state or a new kind of
  navigation gets its line there.

#### Which entry a position belongs to

`savedPosition` is recorded per history entry, under a key in `history.state`.
Three entries are mostly the same one, and must not be mistaken for each other:

| Field | The entry of | Moves |
|---|---|---|
| `scrollEntryKey` | the browser | with `popstate`, before the guards answer |
| `routeEntryKey` | the current route | at the commit |
| `shownEntryKey` | the page on screen | when the route's page has arrived (`missingPart()`) |

- **A position is always saved for the page on screen**, whatever the browser's
  entry is: the reader can scroll that page while another one loads, or press
  Back twice before a guard has answered.
- **The application pushes entries too** (`history.pushState()`, `urlState()`),
  and tells nobody. `recordScroll()` therefore keeps the position up to date with
  every `scroll` event: at `popstate` the window already shows where the reader
  left the unknown entry. That event is also where an entry without a key is
  noticed and given one (`adoptEntry()`); in hash mode only if the hash is the one
  last seen, because otherwise a `hashchange` may be on its way. Nothing is
  recorded until the browser is on a known entry again (`strayed`). A state of
  `null` is not touched.
- In hash mode, Back between two entries with one hash fires `popstate` alone, so
  the router listens to it as well, and ignores a `hashchange` that brings nothing
  new (`isSeenEntry()`).
- While a commit tells what follows the route (`committing`), the outgoing page is
  still the one on screen: an effect or an `afterEach` hook may push an entry.
- An entry has one page. A page whose entry was given to another route
  (`replace`, a redirect on the way back) has nowhere to save to. An entry given
  to another *path* loses the position it had.
- Once a layout is there without its inner page, the viewport is only as close as
  the layout allows. It is saved when the reader has moved; until then the entry
  keeps the position still to be reached.
- The loading view of `Route()` is in the flow above the outgoing page, and a
  browser that keeps the content in view in place moves the window by its height.
  `outgoingScroll()` takes that out again, by where the page itself is.
- **The browser must not restore positions too.** It does so right at `popstate`,
  to the page still on screen. The router holds `history.scrollRestoration` at
  `"manual"` through the shared lease of `documentResources.ts`. Not before a task
  after `pageshow`, because until then the browser may be restoring a reload
  (Chromium goes to the hash instead if it is switched off earlier); released
  at `pagehide`, so it can restore the next one. The mode belongs to each entry
  and outlives the document, so the key of an entry says that the router switched
  it off (`RESTORES_MARK`): otherwise a later document would take it for the
  application's choice, which is respected. An entry that cannot carry a key
  stays the browser's. A hook that returns nothing on
  Back / Forward relied on the browser, so the router applies the saved position
  for it.

- **The first hold comes in a task after the constructor**, or with a navigation
  before that. A mode of `"manual"` found then, on the entry the router started
  on, is the application's: the router restores nothing (`restoresScroll`). On
  another entry it is what an earlier document left, and set to `"auto"` first,
  because the lease gives back what it finds. Later than that the two cannot be
  told apart: both write the same value.
- **After a reload the browser takes the reader back**, also in a document that
  came by Back / Forward (`browserRestoresDocument()`). It gives that up when
  anything else scrolls, so what the hook returns for that page is ignored: the
  one at the path the document was opened with, for its first router only. A
  document that is still too short for the position, or has no element for the
  hash, is one the browser cannot scroll: the router then goes there itself when
  the page has come, unless the reader has scrolled (`watchRestoring()` tells the
  two apart from the start). Not while the document is loading
  (`browserRestoring`): the browser tries again each time the page grows, and any
  other scroll makes Firefox stop. And not because no outlet is busy: there may be
  none yet, or no route (`arrived`). Whatever is committed first uses this up; a push or
  Back / Forward before that drops it, because the entry is another one.
- **A link to a fragment is the browser's**, `popstate` included. Firefox and
  Safari have scrolled to it by then, so the position being left is saved at
  `currententrychange`. A link to the fragment the reader is at stays on its
  entry, which has no position to go back to then. An entry without a key is
  switched off in a later task: Safari restores its position after the event.
  Until the guards have answered, the window is at the fragment and not where the
  reader left the page (`jumped`): it is recorded for the fragment's entry, and a
  refusal takes the reader back (`undoJump()`).
- **An application may replace the state of an entry**, and the router's key with
  it. `currententrychange` tells at once, and the entry gets the same key back
  (`keepEntryKey()`). An entry pushed with a copy of the state gets a key of its
  own (`splitEntryKey()`). Without the Navigation API the next scroll finds out, by
  the missing key or, for a copy, by the address (`keyedHref`), and the entry starts
  over with a new key. In hash mode only if the hash leads to the same page: another
  one may have a `hashchange` on its way.
- **Firefox may restore the wrong entry.** Coming back to a document that had
  several entries, it applies the position of another one about every second time,
  without a router too. And a reload restores the position, then goes to the hash in
  the address, where the entry was switched off. `watchMisplacing()` recognizes
  exactly that: the window is at the stored position of another entry, or at the
  hash, not at its own, and there was no input. Not if that position is the top:
  an application may go there itself when it starts.
  It is corrected in the task that takes restoration over, when the browser is
  done; until then it does not count as the reader's.
- **On the page the document was opened with, a window that is scrolled already
  was scrolled by the reader** (the server's markup is there before the router),
  so it stays (`openedWith`). Not with a hash that names something: then it was
  the browser.
- **A destroyed router leaves entries that are switched off**, and the browser can
  only be switched on again on the entry it is at. `abandonedEntries` does that when
  the reader comes to one, and applies its position, until another router takes over.
- **Positions outlive the document** in `sessionStorage`, written at `pagehide`,
  since entries that are switched off do so too. Also when the router is
  destroyed, for the one that replaces it. A frame of the same origin
  shares that storage, so a router writes only what it has recorded itself, and
  reads the rest when it is asked for; an entry given to another page is `null`
  in memory, to be taken out of it.
- A pass that fails without an error view (`Outlet()`, `KeepAliveRoute()`) leaves
  the earlier page on screen. For the router the route's page is then still
  missing (`outletProgress().fail()`): the scroll stays pending until the next
  navigation takes it over, and the entries do not change.

Work a page does on its own after it is inserted (`Suspense`, a core `lazy()`
component, a request) is not waited for.

The environment guard deliberately runs **before** the callback. A
`scrollBehavior` implementation is browser code — it may read `window.scrollY`,
measure an element, inspect `document` — so invoking it where its result would
be discarded gains nothing and gives it a chance to throw on a global that does
not exist. The two primitives are probed separately because they can be missing
independently (a partial DOM shim; jsdom without `pretendToBeVisual`).

The scheduled scroll is isolated on its own, because it runs on a frame callback
outside the navigation promise entirely — an exception there has no catcher and
would surface as an uncaught async error.

### Why cancellation is enforced, not just signalled

The `AbortController` plumbing existed before this hardening pass. It was not
enough: a signal nothing consults is documentation, not cancellation. See R-001
in [router-findings.md](../hardening/router-findings.md).

## Route matching

Deterministic and side-effect free.

- Static full paths resolve through an exact-match map.
- Routes containing `:param` or `*` are kept in a specificity-ordered list,
  rebuilt lazily after mutation.
- Specificity per segment: **static (2) > param (1) > wildcard (0)**, compared
  segment by segment.
- The sort is **stable**, so equal-specificity routes keep registration order.

Consequently `/users/new` always beats `/users/:id`, regardless of declaration
order.

The SSR router (`resolveServerRoute`) selects with the same code
(`plugins/routePattern.ts`): it flattens the table with nested and alias
paths, tries an exact path first, then the same specificity order and the
same matcher, wildcards and `pathMatch` included, so a URL selects the same
route with the same params on the server and after hydration.

A route path is written as text (`/café`), while a browser and a request give it
percent-encoded (`/caf%C3%A9`). Both forms name one route: the exact map is keyed
by the encoded form (`encodeRoutePath()`), and a pattern that does not match a path
as it is written is compared again with both sides encoded. `route().path` has the
literal text as the route has it (`matchRoutePath()`), however the reader came: a
guard compares it with that. An alias or a redirect that only leads from one form to
the other does not take the place of the page (`isOtherSpelling()`). An escape of a
character that needs none (`/%61dmin`) names no route: a guard or a proxy may have
looked at the path as it is written. For the same reason `renderRoute()` answers a
request that leads to a page only by `..`, `\` or repeated slashes (`/x/../admin`,
`//admin`) with a redirect (308) to the page's own address. `resolveServerRoute()` has
no redirect to answer with: it takes `..` and `\` for text, and repeated slashes for one,
as it always has, so a caller that relies on a check of the raw path compares that with
`route.path`. `samePath()` is the same rule for two locations, and for two hashes:
duplicate detection, the `KeepAliveRoute` cache key, active links and `base` use
it.

Each entry of the pattern list keeps its compiled regex, built on first use, so
a pattern is compiled once per route table: a route mutation drops the list,
and its patterns are compiled again as lookups reach them. (A fixed 50-entry
cache used to hold them; with more than 50 pattern routes, a full scan evicted
the patterns it needed next and recompiled every one on each miss.)

| Operation | Complexity |
|---|---|
| static path match | O(1) map lookup |
| pattern match | O(p) over pattern routes, p = routes containing `:` or `*` |
| pattern order rebuild | O(p log p), amortised — only after route mutation |

### Query values

A route carries its query twice, both decoded the same way (`+` is a space,
`%XX` is decoded):

| Field | `?status=a&status=b&page=2` |
|---|---|
| `query` | `{ status: "b", page: "2" }` — a repeated key keeps its last value |
| `queryAll` | `{ status: ["a", "b"], page: ["2"] }` — every value, in URL order |

`queryAll` is the source of truth. The URL written to history is serialized
from it, so every value of a repeated key survives `navigate()` and the initial
resolution of a page. Rebuilding the URL from `query` used to drop all but the
last value.

A navigation object accepts an array value, which repeats the key once per
value, in order; an empty array emits nothing:

```ts
navigate({ path: "/queue", query: { status: ["a", "b"] } }); // /queue?status=a&status=b
```

**Query identity** — the one definition of "same query" behind duplicate
detection, `RouterLink` exact-active and the `KeepAliveRoute` cache key — is
built from `queryAll`: every value counts, in order, while the order of keys
does not.

```text
?b=2&a=1        vs  ?a=1&b=2        same query   (key order ignored)
?tag=a&tag=b    vs  ?tag=b          different    (every value counts)
?tag=a&tag=b    vs  ?tag=b&tag=a    different    (value order counts)
```

So adding a value to a multi-value filter (`?status=b` → `?status=a&status=b`)
is a real navigation, not a `duplicate`.

## Guard pipeline

Order, which is fixed and tested:

```text
beforeEach   (global, in registration order)
beforeEnter  (per matched route, outermost → innermost)
redirects
beforeResolve (global, in registration order)
── commit ──
afterEach    (global; errors are caught and logged, never fail the navigation)
```

A guard returns `true` (allow), `false` (block → `aborted`), or a path string
(redirect). Global guards run through a runner with a 5 s default timeout that
rejects on abort; `beforeEnter` is awaited directly and re-checked for
staleness afterwards.

## Redirects

Bounded at `MAX_REDIRECT_DEPTH = 10`. On overflow the navigation fails as
`aborted`, and development builds print the hop sequence so the cycle is
visible:

```text
[SibuJS] Router: redirect loop detected — navigation aborted after 10 hops.
  "/login" -> "/dashboard" -> "/login" -> ...
```

Every redirect target is a navigation target, and is validated by exactly the
same policy as `navigate()` — see
[Navigation target policy](#navigation-target-policy). Route `redirect`,
`beforeEach`, `beforeEnter` and `beforeResolve` redirects are not special-cased:
a target that one of them refuses is refused by all of them. A guard may answer with a
target object too, as `navigate()` takes it (`next({ name: "login" })`).

## Route tree ownership and the Outlet

`Route()` returns a comment anchor and manages its rendered content as
**siblings** of that anchor — the same anchored-range model as `each()` (see
[dom-ownership.md](./dom-ownership.md)).

It holds a monotonic `navSeq`. Every update claims the next number; after an
`await`, a resolution commits only if its token is still current.

```text
navigate /slow  ──► navSeq 7 ──► await lazy chunk
navigate /fast  ──► navSeq 8 ──► mounts immediately
lazy chunk resolves with token 7 ≠ 8 ──► dropped, never mounted
```

This is why a stale lazy route cannot mount UI even though
`performNavigation` does **not** await component loading — navigation commits
first, and the outlet resolves the component afterwards.

On replacement the outgoing subtree is `dispose()`d before detaching, so route
components are disposed exactly once per replacement.

### An outlet attached after creation

Because the content goes next to the anchor, an outlet can only commit while
its anchor has a parent. `div([Route()])` attaches it synchronously; an outlet
built ahead of time does not:

```ts
const page = Route();
when(() => ready(), () => page, () => Spinner());
```

A pass of `Route()`, `Outlet()` or `KeepAliveRoute()` that is still current but
finds its anchor detached waits for it to be attached and then runs again. The
wait checks once a microtask later — the common case of an anchor appended
right after creation — and otherwise through one shared `MutationObserver` on
the document that exists only while some anchor is waiting, so an anchor
attached inside a subtree that joins the document later is picked up too. The
re-run carries the owner scope the outlet was created in; teardown cancels the
wait.

A `Route()` pass that fails while detached holds its error and shows it — with
the Retry button — once the anchor is attached, instead of loading again; a
navigation that starts in the meantime wins over the held error.

Outlets also track a router revision that `createRouter()` bumps, so an outlet
created before the router renders once it exists, and an outlet built against
a router that has been replaced follows the new one.

### Instance identity

An outlet keeps its mounted instance only while **both** the matched record and
that record's *instance key* are unchanged. Anything else is a replacement. A
record is the same if it has the same path and component as one that is no longer
in the table: `updateRoutes()` may be called with a table that is written again, and
must not cost the reader what they have entered. The component of a `lazy` record is
the function given there, so a table that writes `() => import("./Page")` again has
another one; keep the function outside of the table for the page to stay.

| Outlet | Record it renders | Params in the default key |
|---|---|---|
| `Route()` | `matched[0]` (top level) | the params declared in `matched[0]`'s own path |
| `Outlet()` | the next record below the layout it is in | the params declared in the record it renders |

The matcher only exposes the merged params of the whole chain, so each record's
share is recovered from its own path pattern (`:name` and `:name?`, aliases
included). A `*` tail (`pathMatch`) is not part of the default key: a catch-all
is a viewer over an open-ended path space, so it keeps its instance and reads
`pathMatch` reactively. Consequences:

```text
routes: /records/:id   ·   /users { /:id/posts }   ·   /orgs/:org { /projects }   ·   /docs/*

/records/1        → /records/2          Route() remounts the page
/records/1?tab=a  → /records/1?tab=b    no remount (query is not a path param)
/users/1/posts    → /users/2/posts      /users layout kept, Outlet() remounts the child
/orgs/a/projects  → /orgs/b/projects    /orgs/:org layout remounts (its own param)
/docs/intro       → /docs/api           no remount (add key: (r) => r.params.pathMatch to opt in)
```

A route's `key: (route) => string` replaces the default key for the level that
renders that record. A constant keeps one instance across param changes; the
instance must then read params reactively. The key is evaluated untracked.
A view cached by `KeepAliveRoute()` ignores `key`: it already keeps one instance
per full location.

With three nested records, `Route()` renders the first, its `Outlet()` renders
the second, and the second's `Outlet()` renders the third. A record without a
component is passed over. `KeepAliveRoute()` counts levels the same way: at the
top it renders `matched[0]`, inside a layout it renders the next record down.

### Route-instance scope

The router commits a navigation by writing its route state; the outlet swaps
the component afterwards — a microtask later for a synchronous page, a whole
chunk download later for a lazy one. Committing the route after the DOM swap is
not an option: `navigate()` would then resolve before `route()` reflects it,
and guards, `afterEach`, history and the navigation generation all key off the
commit.

So the invariant is enforced on the read side instead:

> Once navigation from A to B commits, no reactive computation owned by route
> instance A observes B's params, query or hash as if they belonged to A.

Every instance an outlet mounts gets a **route scope** — a small signal holding
the route that instance was committed with. The component factory runs inside
it as an [owner scope](./reactivity.md#owner-scope), so every effect, derived
and binding the page creates — during setup or later, through its directives —
reads that route from `route()`, `routerState()` and `router().currentRoute`.

```text
navigation A → B commits the router's route
      │
      ▼
outlet re-evaluates, reading ITS OWNER's route
      │
      ├── same record + same instance key ──► instance kept: its scope is
      │                                        handed B, and it follows B
      │
      └── otherwise ──► instance replaced: its scope is never written again.
                        It keeps observing A while B loads, and is disposed —
                        teardown included — in its own scope. The scope is
                        released a microtask after disposal.
```

- A nested `Outlet()` reads its layout's scope, so it reacts only when its
  layout is kept. An outgoing layout's `Outlet()` leaves its child alone until
  the layout itself is disposed.
- A `KeepAliveRoute()` view keeps its route while cached and is handed the new
  route when shown again.
- Code outside any route instance — an app shell, a test, code after `await
  navigate()` — reads the router's route, which is current as soon as the
  navigation commits.
- A computation that outlives its instance (an app-lifetime `derived()` that
  happened to be created while a page rendered) falls back to the router's
  route once the instance's scope is released.

#### What the scope does and does not reach

The route scope is an owner scope: synchronous, and carried only by work the
framework itself schedules. SibuJS carries it through `lazy()` and `Suspense`
content, `Portal`, `when`/`match`/`each`, `KeepAlive`, `onMount`/`onUnmount`
callbacks (and the cleanup an `onMount` callback returns), and the router
outlets. It does not follow the application's own asynchronous continuations:
there is no async context propagation.

So inside a **direct `AsyncComponent`** only the code before the first `await`
is scoped:

```ts
const Page = async () => {
  route();        // this instance's route
  effect(...);    // follows this instance
  await work();
  route();        // the router's route
  effect(...);    // unscoped: follows the router, even while this page is outgoing
  return div();
};
```

The continuation after an `await` is the application's code; the framework
never gets control of it until the promise settles, so it cannot re-enter the
scope there. The same applies to code the application defers itself — a timer,
or an event handler that creates new computations.

`lazy()` is not the same execution model. There the framework owns the
continuation: it awaits the module, then invokes the module's (synchronous)
factory inside the scope, so the whole render is scoped. Prefer `lazy()` for
code-split pages that read the route while rendering. A `lazy()` module whose
factory is itself `async` has the same limit as a direct `AsyncComponent`.

### Outlet ownership

`Route()` and the nested `Outlet()` follow the same rule as every other async
owner in the framework:

> Async completion does not imply commit ownership. Only the current live owner
> may commit.

Both wrap their commit like this:

```text
await component load
      ↓
ownership check      ← torn? superseded? (before user code, so stale work
      ↓                 never invokes a component factory at all)
component()          ← arbitrary user code
      ↓
ownership check      ← re-checked, and the parent re-read
      ↓
synchronous commit
```

The second check exists because **user component creation is itself an ownership
boundary**: a factory may synchronously navigate, dispose its own owner, or
otherwise invalidate the generation before it returns. See
[async-ownership.md § User-code reentrancy](./async-ownership.md#user-code-reentrancy-invariant).

A node built by a generation that has lost ownership is **disposed**, not
dropped — it already owns effects, listeners and registered disposers by the
time ownership is checked.

Teardown marks the outlet torn and advances the generation *before* releasing
anything, so every pending continuation permanently loses ownership.

#### The loading view

`Route()` shows a loading view (`RouterOptions.loading`) while a pass waits for
its page. `Outlet()` and `KeepAliveRoute()` show none.

| What the pass waits for | How it is known |
|---|---|
| a `lazy()` module not imported yet | the brand and the plan cache, before asking for it |
| a component building its element asynchronously | the component returned a promise |
| nothing: a synchronous component, a module already imported or preloaded | no view, and no timer |

Neither is read from the component's source. The view is built after the delay
(200 ms by default) and only if the wait is still on. Its owner is nested under
the outlet's, like a `Suspense` fallback's, and there is one way out: `stop()`,
called when the pass knows its outcome (before the page or the error view is
inserted, and when it has nothing to load or to show) and in the outlet's
teardown. A view on screen stays when a newer pass starts: removed, and shown
again after another delay, it would move the page twice. It is not built again,
so a view that shows the target reads `route()`. A view still in its delay does
start over, with the delay of the newer pass. A server render ignores the delay: what
is not there when it is serialized is not in the markup.

The default element stays in the document flow, before the outgoing page, and
has no styles. The alternatives were worse as a default: an inline `position`
wins over the rules applications wrote for `.route-loading`; taken out of the
flow without a background it would cover the text of the outgoing page; and after
that page it would often be off screen. The delay is what keeps short waits from
moving anything. For long ones:

```css
.route-loading { position: fixed; top: 0; left: 0; right: 0; }
```

#### Loading and instantiating are separate

> Route component factories are invoked only when SibuJS creates an actual route
> component instance. Loader and preload resolution never invoke them
> speculatively.

Three distinct concepts:

```text
route definition loading   →  resolve the plan: a factory, or a module to import
component instantiation    →  invoke the factory exactly once, per instance
mounted-instance ownership →  the Element belongs to the route generation
```

```text
lazy module cache
      ↓
component factory
      ↓
the current route generation invokes it once
      ↓
Element instance belongs to that generation
```

The loader caches **plans** — factories and resolved modules — never Elements. A
side effect inside a component factory therefore runs once per mounted instance,
which is what you would expect.

#### AsyncComponent ownership

A direct `AsyncComponent` (`() => Promise<Element>`) is supported as a
first-class route component.

> A resolved Element from an `AsyncComponent` belongs to the route generation
> that requested it. If that generation becomes stale before commit, SibuJS
> disposes the Element. Resolved Elements are never cached as reusable route
> factories.

Each real instantiation invokes the `AsyncComponent` again and receives its own
Element, so revisiting a route never remounts a previously disposed instance. If
your `AsyncComponent` deliberately returns the same Element every time, that is
your choice — the router does not introduce reuse on its own.

Caching policy:

| Thing | Cached by the loader? |
|---|---|
| lazy imported module / its default factory | yes |
| synchronous `Component` factory | yes |
| Element resolved by a direct `AsyncComponent` | **no** |

Preloading never produces such an Element in the first place — see
[Preloading](#preloading).

The loader cache and the [KeepAlive](#the-keepalive-outlet) instance cache are
different things: KeepAlive deliberately caches *mounted instances* and owns
their lifecycle; the loader caches only how to *produce* an instance.

## The KeepAlive outlet

`KeepAliveRoute()` caches rendered views so signals, form state, and scroll
position survive navigation. It runs the same ownership model as `Route()` —
a monotonic `updateSeq` claimed on entry and re-checked after every `await` —
plus a teardown flag checked at the same boundaries.

### Cache identity and async ownership are separate concepts

This is the distinction the outlet is built around, and conflating the two is
what made stale loads commit:

```text
cache key        answers:  "Which cached view is this?"
update generation answers: "May this async completion still commit?"
```

They are not interchangeable, because

```text
same route value  !=  same navigation generation
```

A cache key is derived from the **full location** — path + query + hash:

| Location | Cache key | Distinct view? |
|---|---|---|
| `/search?q=a` | `/search?q=a` | yes |
| `/search?q=b` | `/search?q=b` | yes — query is part of identity |
| `/docs#one` | `/docs#one` | yes — hash is part of identity |
| `/users/1` vs `/users/2` | different | yes |

Ownership is never inferred from any of those. Two navigations differing only in
query share a pathname; an A → B → A round trip returns to an identical key
under a *different* generation. So a superseded load whose key still "matches"
must still be refused:

```text
KeepAlive update 4 ──► /search?q=a ──► await lazy chunk
KeepAlive update 5 ──► /search?q=b ──► becomes current
chunk resolves with token 4 ≠ 5 ──► dropped, never created, never cached
```

### Commit rules

- The ownership check runs **before** the node is created, so a superseded
  generation never registers effects or listeners at all.
- It runs **again** immediately before the commit, because `component()` is user
  code that can navigate or tear the outlet down synchronously. If ownership is
  lost at that point the created node is `dispose()`d — returning would leak
  every disposer it just registered.
- The commit itself — detach outgoing, update LRU, cache, insert — is
  **synchronous**, so ownership cannot lapse midway through it.
- The currently mounted view stays attached while a replacement loads. A
  generation that never earns the right to commit therefore cannot leave the
  outlet empty.

### Lifetime

| Event | Effect on a cached view |
|---|---|
| Navigated away from, or no route matches | detached from the DOM, kept in cache, **not** disposed |
| Navigated back to | the same node is re-attached — no remount |
| Evicted past `max` (LRU) | disposed and dropped |
| Excluded by `include`, or `keepAlive: false` on any record in the view | never cached; disposed on navigation away (a layout stays mounted while only its child changes) |
| Outlet disposed / `destroyRouter()` | whole cache disposed and cleared |

After the outlet is disposed, no in-flight load may repopulate the cache or
re-insert into the DOM — the teardown flag and the generation counter are both
advanced, and both are checked at the commit boundary.

## History integration

| Action | History effect |
|---|---|
| `push(to)` / `navigate(to)` | `history.pushState` — one new entry |
| `replace(to)` | `history.replaceState` — no new entry |
| `popstate` (back/forward) | navigates with history updates suppressed — **no new entry** |
| `popstate`, refused or failed | the browser returns to the entry of the route that stays: that very entry with the Navigation API, otherwise the current URL is pushed again |
| a navigation while the browser is still on that way back | waits for it (a second at most), then writes its own entry (`whenReturned()`) |
| superseded navigation | nothing |
| navigation after teardown | nothing |

Without the Navigation API, the entry pushed after a refused Back or Forward
carries the `history.state` the router recorded when it last accepted a
navigation. A `history.replaceState()` the app made on that entry afterwards
is not carried over: the browser has already left that entry, and a page
cannot read the state of an entry it is not on. With the Navigation API the
browser returns to the entry itself, so its state is kept as it was.
The entry to return to is the one the first of several quick moves left. In hash mode
the `hashchange` that tells of a move comes after it, so a second one may be there
first. Firefox can forget the traversal when Back is pressed meanwhile, and answers
`traverseTo()` with the same promise from then on; the router then uses
`history.go()`.

No event tells of an address that is written, so the router and every
`urlState()` tell each other (`src/browser/urlWrites.ts`). A `urlState()` made
by a page is of that page: while another route is the current one (the page is being
left, or `KeepAliveRoute()` has it off the screen) it is not told, or an effect
that writes a default into the query would write it to the next page's address.
It is told again with the route that its outlet gives it. A `popstate` it
notices by itself only for its own path, since the guards have not answered yet.
What a page leaves behind undisposed is not told by the router any more. An event,
and what another `urlState()` writes, still reach it: one that the whole application
shares may have been created by the first page that needed it. So a page disposes its
own, or its effect may write to the address that a Back leads to.

Programmatic navigation, browser navigation, and history mutation are kept
distinct so a `popstate` cannot feed back into a `pushState` and manufacture
extra entries.

## Teardown

`destroyRouter()` aborts the active navigation, runs registered cleanups,
clears guards, clears the component cache, and disposes mounted route content.
After teardown no in-flight navigation can commit — enforced by the same commit
boundary.

### Two copies of the router

A page can hold two copies of this module (an app's, and one bundled into a
component library), of different versions from 5.0.2 on. They share one router,
created by either copy, so an outlet, a link or a helper may be handed a router
older than itself. Code outside `SibuRouter` therefore uses what 5.0.2 already
had, and calls a method added later as optional (`router.outletBusy?.()`): with
an older router the scroll runs at the commit and no loading view is shown for a
`lazy()` page, but the page renders. `tests/router-older-copy.test.ts` removes
the newer methods to check it; a method added to that contract belongs in its list.

## Navigation results

A failed navigation reports both a coarse `type` and a finer `reason`:

```ts
const result = await navigate("/admin");
if (!result.success && result.reason === "guard") {
  showMessage("You do not have access to that page.");
}
```

| `reason` | Meaning | Usually surfaced to the user? |
|---|---|---|
| `guard` | a guard returned `false` | yes |
| `superseded` | a newer navigation started first | no — routine during rapid navigation |
| `router-destroyed` | teardown cancelled it | no |
| `redirect-loop` | exceeded the redirect hop limit | dev diagnostic |
| `unsafe-target` | target is not SPA-navigable — see [Navigation target policy](#navigation-target-policy) | dev diagnostic |
| `duplicate` | identical to the current route | no |
| `error` | unexpected fault | yes |

`reason` is additive: `type` values are unchanged, so existing code branching on
`type` is unaffected.

## Preloading

> `preloadRoute()` only executes explicitly deferred route loaders — routes
> wrapped with `lazy()`. Directly supplied component factories are never invoked
> during preload, even if they return a Promise or dynamically import a module
> during actual navigation.

Preload is the one place the router would run a route function before it needs
an instance, so **permission to do that is explicit**, never inferred:

```text
PRELOAD EXECUTION REQUIRES EXPLICIT AUTHORITY
```

```text
PRELOAD
   ↓
explicitly branded module loader only
   ↓
no component invocation
   ↓
no DOM, no lifecycle resources
```

| Route definition | What preload does |
|---|---|
| `lazy(() => import("./Page"))` | imports the module, caches its default factory — **uninvoked** |
| `() => import("./Page")` | no-op — not branded, so not preloadable |
| `() => element` | no-op — the factory is already here |
| `async () => element` | no-op — nothing separable to fetch |
| `() => Promise.resolve(element)` | no-op — same reason |

To make a dynamically imported route preloadable, wrap the loader with `lazy()`:

```ts
// Preloadable.
{ path: "/page", component: lazy(() => import("./Page")) }

// Works, but preloadRoute() is a no-op for it.
{ path: "/page", component: () => import("./Page") }
```

Everything unbranded is treated as a component factory: the only thing calling
it achieves is building the component, which is instantiation, not preloading.
`preloadRoute()` never invokes such a factory even to discover what it returns —
`dispose()` cannot undo an analytics call, a store write, or a log line, so
"call it and throw the result away" is not a form of preloading.

Preloadability is deliberately **not** inferred from what a function looks like.
A brand survives TypeScript, every bundler, and minification because it is part
of runtime behaviour; source text does not, in either direction — an ordinary
component can mention `import(` in a string or comment, and a bundler can
rewrite a real dynamic import into its own chunk-loader call.

### Preload cannot surface component errors

Because the factory is never invoked, preloading cannot discover that a
component returns the wrong thing or throws while building. Those surface during
real instantiation, through the route's normal error handling.

A **module-load** failure is different and is still reported: importing a lazy
route's module can genuinely fail during preload. `preloadRoute()` reports it
with `console.warn()` and resolves; see the next section for what it means to
the navigation that follows.

### A failed preload leaves no trace

A preload is a hint. If it fails, the next navigation behaves as if it had never
happened:

| Situation | What happens |
|---|---|
| a navigation after a failed preload | starts a fresh load at once |
| a navigation waiting for the preload that fails | loads the module once more on its own; only that attempt's error reaches the error view |
| a navigation after a failed **navigation** | refused for `errorRetryDelay` (1000 ms by default), as is a preload in that window |

The rule lives in `ComponentLoader`: only a load that something was waiting to
render is recorded in the error cache. An import carries a `hint` flag while it
is in flight, which is how a navigation that joined it knows whose failure it is
looking at. A preload that succeeds is still the only import: whoever asks for
the module meanwhile joins it.

### Preloading from links

`RouterOptions.preloadStrategy` makes every `RouterLink` preload its target. The
trigger lives in `linkPreload.ts`; what is loaded is `preloadRoute()`'s work, so
everything above applies.

| Strategy | Trigger | Cost while idle |
|---|---|---|
| `"none"` (default) | never | no listeners, no observer |
| `"hover"` | `pointerenter`, `focus`; `pointerdown`, because nothing hovers before a tap | three listeners per link |
| `"visible"` | the link enters the viewport | one `IntersectionObserver` for all links |

- **Once per route.** A link does nothing while no record its target matches
  needs a module (`needsModule()`); two links to one route share the import.
  After a failure, the next trigger tries again.
- **Routes added or replaced later.** A link keeps listening for as long as it
  exists: `addRoute()` and `updateRoutes()` can give its target a route, or
  another one, at any time. They also try again for the `"visible"` links in view,
  because the observer has nothing new to report about them. A loader may be what
  changes the routes, so after three such attempts that left something to load
  only the reader starts another one (`MAX_VAIN`): a chunk that is not there would
  be requested for ever. `addRoute()` and `removeRoute()` keep the modules loaded
  so far, which are cached by record; `updateRoutes()` drops them.
- **What qualifies** is what a click would make the router load: an internal
  target, no `target` attribute, no `download`, not the current route. The last
  two are read at the trigger, because both can change.
- **Data saver.** `"visible"` loads every link the reader scrolls past, so it
  does nothing while `navigator.connection` reports `saveData` or a 2g
  connection. `"hover"` ignores both: it loads the one link the reader is
  pointing at, which on a touch screen is the request the tap makes anyway, only
  earlier. On a slow connection that is where it helps most.
- **Server and hydration.** Nothing is attached in a server render. An adopting
  hydration attaches to the server's `<a>`, and the markup is the same with any
  strategy.

### Nested routes

Every record the target matches is preloaded, parent layouts included, and all
of them at once: a layout and its page are separate chunks, and the page cannot
be shown without the layout. A record that fails does not stop the others.
`routerReady()` loads the current route's records the same way.

## Navigation target policy

Router navigation accepts **internal targets only**. A single private
classifier decides, and every programmatic entrypoint calls it, so the rules
cannot drift apart between them.

| Kind | What it is | Router behaviour |
|---|---|---|
| `internal` | a path, `?query`, `#hash`, or relative reference | navigated |
| `external` | absolute URL with an allowed scheme (`http:`, `https:`, `mailto:`, `tel:`, `ftp:`) | refused — SPA routing cannot service an off-origin URL, and an absolute target derived from untrusted input is an open-redirect vector (CWE-601) |
| `unsafe` | dangerous scheme (`javascript:`, `data:`, `vbscript:`, `blob:`, `file:`, …) or protocol-relative `//host` | refused, and never rendered as a live `href` |

Both refusals report `reason: "unsafe-target"`. The distinction between
"dangerous" and "merely unsupported" is internal — it changes the diagnostic,
not the outcome, and no public API was added for it.

Protocol-relative `//host` is classified `unsafe` rather than `external`: it
carries no scheme to vet and is the classic open-redirect obfuscation.

### One policy, every entrypoint

| Target | `navigate()` | RouterLink click | Redirect (route / `beforeEach` / `beforeEnter` / `beforeResolve`) |
|---|---|---|---|
| `/internal` | navigates | intercepts → SPA navigation | followed |
| `?q=x` | navigates, on the current path | intercepts → SPA navigation | followed, to `/?q=x` |
| `#hash` | navigates, on the current path and query | intercepts → SPA navigation | followed, to `/#hash` |
| `https://external` | refused, `unsafe-target` | **not intercepted** — native browser navigation | refused, `unsafe-target` |
| `//external` | refused, `unsafe-target` | `href="#"`, click swallowed | refused, `unsafe-target` |
| `javascript:` | refused, `unsafe-target` | `href="#"`, click swallowed | refused, `unsafe-target` |
| `data:` | refused, `unsafe-target` | `href="#"`, click swallowed | refused, `unsafe-target` |

RouterLink's external column is the one deliberate divergence, and it is
explained under [Link interception](#link-interception).

### Validation precedes side effects

The target is classified **before** route resolution and before any history
mutation. A cross-origin `pushState` throwing `SecurityError` is never the
enforcement mechanism: it would report `error` rather than `unsafe-target`, and
only after the navigation had already begun.

### Classification is structural, not textual

The classifier inspects the target's *structure*. A scheme exists only when the
`:` precedes any `/`, `?` or `#`. That is what keeps these ordinary internal
paths working, despite the dangerous-looking text they carry as **data**:

```text
/search?q=https%3A%2F%2Fexample.com    → internal
/path/javascript%3Afoo                  → internal
```

Leading control characters and whitespace are stripped, and `\` is folded to
`/`, before any check — browsers do the same when parsing a URL, so
`"	//evil.com"` and `"/\/evil.com"` are classified on what the browser would
actually resolve them to.

## Link interception

SibuJS installs **no global document click handler**. Only anchors created by
`RouterLink()` intercept clicks; a plain `<a href="/x">` performs a real browser
navigation and leaves the SPA. This is deliberate — no global side effects, and
consistent with the package's `sideEffects: false` claim — but it differs from
routers that capture every same-origin anchor.

`RouterLink` declines to intercept when any of these hold:

```text
event.defaultPrevented    — app code already cancelled the click
target attribute set      — e.g. target="_blank"
metaKey / ctrlKey / shiftKey / altKey
button !== 0              — middle or right click
```

In every one of those cases the browser's own behaviour is left untouched.

`RouterLink` also declines to intercept an **external absolute URL**:

```ts
RouterLink({ to: "https://example.com" })   // real href, native navigation
```

`RouterLink` performs SPA navigation only for internal router targets. An
external URL is a perfectly good `<a href>`, but `RouterLink` is not an
external-navigation API — intercepting one would feed an off-origin URL into
SPA routing, where it is refused, leaving a link that silently does nothing at
all. For a purely external link, an ordinary `<a href>` is the clearer choice;
`RouterLink` is worth it only when the same component may render either an
internal or an external target.

A **dangerous** target is neutralized rather than delegated: the `href`
collapses to `"#"` and the click is swallowed, so it neither routes nor scrolls
the document.

Note that engines differ in what that native behaviour *is*: Chromium fires
`auxclick` for a middle click and opens a new tab for modifier clicks, while
WebKit performs a real same-tab navigation. Both are correct; neither involves
the router.

## RouterLink active state

Two classes, two different questions.

```text
activeClass       — is this link's target the current route, or an ancestor of it?
exactActiveClass  — is this link's target the current location exactly?
```

Defaults are `router-link-active` and `router-link-exact-active`, overridable
per link (`activeClass` / `exactActiveClass`) or per router
(`linkActiveClass` / `linkExactActiveClass`).

### activeClass — segment-boundary ancestor matching

The target matches when it **is** the current pathname, or is one of its
ancestors **on a path segment boundary**:

```text
current === target   OR   current starts with target + "/"
```

Raw prefix matching would make `/user` active on `/users`, which is why the
boundary is explicit:

| Link | Current route | `active` |
|---|---|---|
| `/user` | `/users` | no — different segment |
| `/product` | `/products` | no — different segment |
| `/user` | `/user` | yes |
| `/user` | `/user/123` | yes — descendant |
| `/users` | `/users/123` | yes — descendant |

This is `RouterLink` state only; route *matcher* semantics are untouched. It
also operates on resolved URLs, not route pattern strings — a link to `/users`
is active on `/users/123` whether that route was declared as `/users/:id` or
literally.

### Root is active only on root

```text
link "/"   current "/"        → active + exact-active
link "/"   current "/users"   → NOT active
```

Every path descends from `/`, so generic ancestor logic would light up a "Home"
link on every page in the app. That is not useful navigation UI, so `/` is
special-cased: it is active only when the current pathname is `/`. This is a
deliberate contract, pinned by tests — not a side effect of the prefix rule.

### exactActiveClass — full target identity

`exactActive` compares the **whole normalized target**: pathname *and* query
*and* hash.

```text
/search?q=a   vs   /search?q=a    → active + exact-active
/search?q=a   vs   /search?q=b    → active, NOT exact-active
/docs#one     vs   /docs#one      → active + exact-active
/docs#one     vs   /docs#two      → active, NOT exact-active
```

`/search?q=a` and `/search?q=b` are distinct navigation targets, so a link to
one is not "exactly" the other. Query parameter **order is not significant**:
`?b=2&a=1` and `?a=1&b=2` are the same target. Every value of a repeated key
counts: `?tag=a&tag=b` is not `?tag=b` — see [Query values](#query-values).

Note that this is `RouterLink`'s decision alone. The `KeepAlive` cache keys on
`path + query + hash` too, but the two are independent choices that happen to
agree; neither implies the other.

### Non-internal links are never active

Active classes are router state, so only a target the router would actually
navigate can carry them. An external or unsafe target never receives
`activeClass` or `exactActiveClass`, whatever its sanitized `href` happens to
parse to — an unsafe target's `href` collapses to `"#"`, whose pathname parses
as `/`, which would otherwise make it exact-active on every root route.

### Trailing slashes

Normalized away on both sides, so `/users/` and `/users` are the same target.
Root remains `/`.

## Focus

The router **delegates focus entirely to the application**. It never moves,
resets, or restores focus on navigation or history traversal. Applications
needing route-change focus management — an accessibility requirement for many —
should implement it in an `afterEach` hook.

## Suspense boundaries

`Suspense()` from `sibujs/plugins` renders deferred content behind an optional
fallback. Its lifecycle contract has two halves.

### Ownership

> A Suspense boundary owns every node it creates or installs. It disposes its
> fallback and its content when they are replaced or when the boundary is torn
> down — exactly once each.

Native detachment is **not** cleanup. A `removeChild`'d subtree keeps its
effects, listeners and registered disposers alive, firing against DOM nobody can
see. Every removal on this path disposes first, then detaches.

```text
fallback mounted  →  content resolves  →  fallback disposed, content committed
content committed →  boundary disposed →  content disposed
```

### Async completion grants no commit permission

> Async resolutions that arrive after the boundary loses ownership are discarded
> **and lifecycle-disposed**.

A boundary loses ownership when it is torn down, when a newer generation
supersedes it, or when its anchor is detached. The check happens immediately
before the synchronous commit, with nothing running in between.

The distinction that matters: a promise usually resolves with an **already
constructed** `Element`, whose effects and listeners were created before the
boundary discovered it had lost ownership. Dropping the reference would leak
them, so the stale result is disposed instead:

```text
boundary active, promise pending
        ↓
boundary disposed
        ↓
component finishes building its Element (+ effects, listeners, disposers)
        ↓
promise resolves with that Element
        ↓
Suspense: not my generation → dispose(element), no insertion
```

There is no DOM resurrection, no fallback resurrection, and no double cleanup.

### Fallback creation is generation-owned

The fallback factory is arbitrary user code and may synchronously tear the
boundary down. A parent read *before* it runs is therefore not evidence that the
boundary still exists after it returns.

> If the boundary is torn down or superseded while a fallback factory runs, the
> node it returns is lifecycle-disposed rather than committed.

Ownership is revalidated — and the parent re-read — after the factory returns
and before the node is adopted. A non-function `fallback` value is accepted
unchanged and is disposed on teardown or replacement like any other owned node.

### Single-shot

`props.nodes()` is invoked exactly once, so only one async generation is
reachable per boundary. A generation token is still carried, because teardown
must be able to invalidate the in-flight one; a generation *race* between two
concurrent runs is not reachable through the public API.

### Rejection

A rejected promise removes the fallback and commits a `div.suspense-error`
carrying the error message (`textContent`, never `innerHTML`). The boundary
stays lifecycle-safe: the fallback is disposed, no resolved node leaks, and a
rejection arriving after teardown produces no unhandled rejection and inserts
nothing.

## DOM-less runtimes and the memory router

The router is constructible and navigable with no DOM at all — bare Node, an SSR
request, a test process. Browser-only side effects are **skipped**, never
attempted and never fatal; the route itself always commits.

| Capability | Without a DOM |
|---|---|
| Route matching, guards, redirects, `push`/`replace` | works |
| `currentRoute`, navigation results | works |
| `history.pushState` / `replaceState` | **skipped** — probed via `globalThis.history` |
| `popstate` / `hashchange` listeners | **not registered** — nothing to register on |
| `scrollBehavior` | **not invoked at all** — the hook is browser code |
| `go()` / `back()` / `forward()` | a `"memory"` router moves through its own entries; other modes: no effect |
| `Route()` / `KeepAliveRoute()` outlets | need a DOM; they build real nodes |

`createMemoryRouter(routes, initialPath)` builds a `"memory"` router starting
at `initialPath`, for testing/SSR. Two things about it are worth stating plainly:

- It **does not read or mutate browser history**, by construction: it keeps its
  location and its entries itself, and `back()`, `forward()` and `go(n)` move
  through those entries (running the guards, like any navigation).
- It takes **no options object**, so `scrollBehavior` cannot be configured on it
  directly. The configuration that reaches the scroll path in a DOM-less runtime
  is an explicit `createRouter(routes, { scrollBehavior })` rendered server-side.

`scrollBehavior` is a **browser-only, post-navigation side effect**. In an
environment without the required scrolling primitives, SibuJS skips scroll
behaviour entirely — including the callback itself, which is never invoked.
Errors thrown by a scroll callback are reported but never retroactively fail an
already-committed navigation. See
[Post-commit side effects cannot revoke a navigation](#post-commit-side-effects-cannot-revoke-a-navigation)
for the ordering and the reasoning. That was MEM-001.

## Known limitations

- **Route scope does not cross application-owned async boundaries.** Code
  after the first `await` inside a direct `AsyncComponent` (or an `async`
  factory exported by a `lazy()` module), and computations created from a
  timer or event handler, read the router's route rather than their
  instance's. Pinned by `tests/router-route-instance-scope.test.ts`. See
  [What the scope does and does not reach](#what-the-scope-does-and-does-not-reach).

- **SSR and hydration router behaviour is not covered** by the hardening
  passes. `routerSSR.ts` has its own suite, but server-match and
  hydration-mismatch behaviour is unaudited.
- **Singleton.** A module-level `_routerRef` holds the active router; multiple
  concurrent router instances are not supported.

Edge cases that are known and left as they are:

**Guards and the route table**

- A guard that removes itself and registers a new function with the same source text is
  taken for one that renews itself. The third in a row made by one helper waits for the
  next navigation, with a warning in development: a chain of `once(guard)` steps should
  be one guard.
- A guard that adds a page and refuses it each time is asked again when the table has
  changed, at growing intervals.
- After a change of the table, the page on screen stays until the next navigation. The
  children of a layout that was replaced keep the old layout and its guards. Two
  layouts at one path are removed one at a time.
- An alias of a layout does not cover its children.
- A redirect that is a function, at another spelling of a page's path, is ignored with a
  warning. Escapes of plain letters (`/%61dmin`) are not matched.

**Loading and scrolling**

- After ten pages added for the current address in a short time, the next one can wait
  500 ms or more for its guards.
- A `lazy()` arrow written again by `updateRoutes()` is another component: its page is
  built again.
- `scrollTo()` right after `await navigate()` is overruled by `scrollBehavior`, and so is an
  application's `scrollIntoView()` at the start of a reload.
- `history.scrollRestoration` set later than right after `createRouter()` is not noticed.
- Without the Navigation API, a raw `history.replaceState()` is only noticed when the
  reader scrolls.

**`urlState()`**

- One that a page left behind without `dispose()` still follows Back and Forward, since the
  whole application may share it. An effect on it can write to the next page's address.

**Server**

- Under a layout, `/*` is a page that takes the rest of the path and answers 200; `*` is the
  page for what is not there and answers 404. A page `/404` with the alias `*` answers 200
  at `/404` itself.
- `resolveServerRoute()` follows no redirect that is a function, and takes several slashes
  for one without redirecting.
- `hydrateRouter()` renders the route's own component only. For nested routes use
  `renderRoute()` with `Route()`.
- With `hydrateRouter()`, the server's markup stays on screen while the page that a guard has
  led to is loading. It also stays when a guard of that page fails: the navigation has not
  gone through then, and the address is still the old one. Content that is not for everyone
  has to be kept back on the server.
