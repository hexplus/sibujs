// @vitest-environment happy-dom
/**
 * The redirected-initial-navigation cases of
 * `router-redirect-address-bar.test.ts`, against happy-dom's `history`.
 */
import { defineRedirectAddressBarCases } from "./helpers/routerRedirectAddressBar";

defineRedirectAddressBarCases("happy-dom", { exactTraversalLength: false });
