// @vitest-environment node
//
// The server side of a redirected navigation, on the built-in server DOM: the
// `Location` a request answers with is the URL the browser router writes into
// the address bar for the same location (see
// `router-redirect-address-bar.test.ts`).

import { describe, expect, it } from "vitest";
import { renderRoute } from "../src/platform/renderRoute";
import { appRoutes } from "./helpers/routerRedirectAddressBar";

describe("renderRoute() on the built-in server DOM: redirected locations", () => {
  it("a guard redirect answers 302 with the target, query encoded", async () => {
    const r = await renderRoute(appRoutes(), "/tenants");
    expect(r.status).toBe(302);
    expect(r.location).toBe("/sign-in?next=%2Ftenants");
    expect(r.redirectBy).toBe("guard");
  });

  it("a redirect record chained through a guard, under a base", async () => {
    const r = await renderRoute(appRoutes(), "/app/", { router: { base: "/app" } });
    expect(r.status).toBe(302);
    expect(r.location).toBe("/app/sign-in?next=%2Ftenants");
    expect(r.redirectBy).toBe("route");
  });

  it("repeated query keys and the hash of a redirect target", async () => {
    const r = await renderRoute(appRoutes(), "/multi");
    // /multi -> /tenants?x=1&x=2#frag, which the signed-out guard sends on.
    expect(r.location).toBe("/sign-in?next=%2Ftenants");
    expect(r.html).toBe("");
  });
});
