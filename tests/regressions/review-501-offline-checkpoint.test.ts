// Review 5.0.1, F04: a change the server makes while a pull is on its way must
// arrive with the next pull, and the checkpoint never gets ahead of the items.
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type OfflineStore, offlineStore, type PullResult, type SyncAdapter } from "../../src/data/offlineStore";

interface Item {
  id: string;
  text?: string;
}

let n = 0;
const open: OfflineStore<Item>[] = [];
const push = async () => ({ ok: true });

async function store(pull: SyncAdapter<Item>["pull"], name = `review-501-${n++}`) {
  const s = await offlineStore<Item>({ name, autoSync: false, adapter: { push, pull } });
  open.push(s);
  return s;
}

afterEach(() => {
  for (const s of open.splice(0)) s.close();
  vi.restoreAllMocks();
});

describe("offlineStore checkpoints", () => {
  it("delivers a change made while the first pull was on its way", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const remote: { id: string; time: number }[] = [];
    let release!: (items: Item[]) => void;
    let asked!: () => void;
    const sent = new Promise<void>((r) => {
      asked = r;
    });
    let first = true;
    const s = await store((since) => {
      if (first) {
        first = false;
        asked();
        return new Promise<Item[]>((r) => {
          release = r;
        });
      }
      return Promise.resolve(remote.filter((i) => i.time > (since ?? 0)).map(({ id }) => ({ id })));
    });
    const round = s.sync();
    await sent;
    clock.mockReturnValue(2000);
    remote.push({ id: "new", time: 2000 });
    clock.mockReturnValue(3000);
    release([]);
    await round;
    expect(s.lastSynced()).toBe(3000);
    clock.mockReturnValue(4000);
    await s.sync();
    expect(s.data()).toEqual([{ id: "new" }]);
  });

  it("delivers a change made in the same millisecond as the pull", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    const remote: { id: string; time: number }[] = [];
    const s = await store(async (since) => {
      const items = remote.filter((i) => i.time > (since ?? 0)).map(({ id }) => ({ id }));
      remote.push({ id: "same", time: 1000 });
      return items;
    });
    await s.sync();
    expect(s.data()).toEqual([]);
    await s.sync();
    expect(s.data()).toEqual([{ id: "same" }]);
    // Delivered again by the overlap: no second record.
    await s.sync();
    expect(s.data()).toEqual([{ id: "same" }]);
  });

  it("hands a server cursor back and does not depend on the clock", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(9_000_000);
    const log: Item[] = [{ id: "a" }];
    const cursors: unknown[] = [];
    const pull = async (_since: number | null, cursor?: unknown): Promise<PullResult<Item>> => {
      cursors.push(cursor);
      return { items: log.slice((cursor as number) ?? 0), cursor: log.length };
    };
    const s = await store(pull, "review-501-cursor");
    await s.sync();
    log.push({ id: "b" });
    clock.mockReturnValue(5);
    await s.sync();
    expect(s.data().map((i) => i.id)).toEqual(["a", "b"]);
    s.close();
    const again = await store(pull, "review-501-cursor");
    await again.sync();
    expect(cursors).toEqual([undefined, 1, 2]);
  });

  it("keeps the checkpoint when the items cannot be saved", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sinces: (number | null)[] = [];
    let bad = true;
    const s = await store(async (since) => {
      sinces.push(since);
      return bad ? [{ id: "ok" }, { text: "no key" } as Item] : [{ id: "ok" }];
    });
    await s.sync();
    expect(warn).toHaveBeenCalled();
    expect(s.lastSynced()).toBeNull();
    expect(s.data()).toEqual([]);
    expect(await s.get("ok")).toBeUndefined();
    bad = false;
    await s.sync();
    expect(sinces).toEqual([null, null]);
    expect(s.data()).toEqual([{ id: "ok" }]);
  });

  it("keeps items and checkpoint together when the cursor cannot be saved", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const cursors: unknown[] = [];
    let cursor: unknown = () => {};
    const s = await store(async (_since, c) => {
      cursors.push(c);
      return { items: [{ id: "a" }], cursor };
    });
    await s.sync();
    expect(await s.get("a")).toBeUndefined();
    cursor = "c1";
    await s.sync();
    await s.sync();
    expect(cursors).toEqual([undefined, undefined, "c1"]);
    expect(s.data()).toEqual([{ id: "a" }]);
  });

  it("asks again after a pull that failed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sinces: (number | null)[] = [];
    let fail = true;
    const s = await store(async (since) => {
      sinces.push(since);
      if (fail) throw new Error("offline");
      return [{ id: "x" }];
    });
    await s.sync();
    fail = false;
    await s.sync();
    expect(sinces).toEqual([null, null]);
    expect(s.data()).toEqual([{ id: "x" }]);
  });

  it("uses the checkpoint of another store on the same database", async () => {
    const cursors: unknown[] = [];
    const pull = async (_since: number | null, cursor?: unknown) => {
      cursors.push(cursor);
      return { items: [], cursor: "c1" };
    };
    const a = await store(pull, "review-501-shared");
    const b = await store(pull, "review-501-shared");
    await a.sync();
    await b.sync();
    expect(cursors).toEqual([undefined, "c1"]);
  });
});
