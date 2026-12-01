// ---------------------------------------------------------------------------
// Sibu — Performance
// Concurrent rendering, scheduling, and optimization utilities.
//   import { sbStartTransition, sbScheduleUpdate } from "sibu/performance";
// ---------------------------------------------------------------------------

export * from "./src/performance/scheduler";
export * from "./src/performance/concurrent";
export * from "./src/performance/domRecycler";
export * from "./src/performance/bundleOptimize";
export * from "./src/performance/compiled";
export * from "./src/performance/normalize";
export * from "./src/performance/chunkLoader";
// Component instance caching. It lived in the root entry until 5.0.
export * from "./src/core/rendering/keepAlive";
// Large-list rendering. Moved from `sibujs/ui` in 5.0.
export * from "./src/performance/virtualList";
export * from "./src/performance/infiniteScroll";
// Reactive attribute bindings, also the runtime for compiled templates.
// Moved from `sibujs/ui` in 5.0.
export * from "./src/performance/reactiveAttr";
