# Example: E-Commerce Application

An e-commerce app demonstrating production-ready SibuJS patterns.

## Features

- Normalized data stores for products and cart
- Optimistic updates for cart operations
- Form validation for checkout
- Internationalization (i18n)
- Router with authentication guards
- Plugin system for analytics

## Full Source

### Store Setup

```ts
import { normalizedStore } from "sibujs/performance";
import { signal, derived } from "sibujs";
import { batch } from "sibujs";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Product {
  id: string;
  name: string;
  price: number;
  image: string;
  category: string;
}

interface CartItem {
  productId: string;
  quantity: number;
}

// ---------------------------------------------------------------------------
// Normalized Product Store
// ---------------------------------------------------------------------------

const products = normalizedStore<Product>({ name: "product" });

// Seed products
products.addMany([
  { id: "p1", name: "Wireless Headphones", price: 79.99, image: "/img/headphones.jpg", category: "electronics" },
  { id: "p2", name: "Running Shoes", price: 129.99, image: "/img/shoes.jpg", category: "sports" },
  { id: "p3", name: "Coffee Maker", price: 49.99, image: "/img/coffee.jpg", category: "kitchen" },
]);

// ---------------------------------------------------------------------------
// Cart State
// ---------------------------------------------------------------------------

const [cartItems, setCartItems] = signal<CartItem[]>([]);

const cartTotal = derived(() =>
  cartItems().reduce((sum, item) => {
    const product = products.get(item.productId);
    return sum + (product ? product.price * item.quantity : 0);
  }, 0)
);

const cartCount = derived(() =>
  cartItems().reduce((sum, item) => sum + item.quantity, 0)
);

// ---------------------------------------------------------------------------
// Cart Actions (with optimistic updates)
// ---------------------------------------------------------------------------

function addToCart(productId: string) {
  setCartItems((prev) => {
    const existing = prev.find((item) => item.productId === productId);
    if (existing) {
      return prev.map((item) =>
        item.productId === productId
          ? { ...item, quantity: item.quantity + 1 }
          : item
      );
    }
    return [...prev, { productId, quantity: 1 }];
  });
}

function removeFromCart(productId: string) {
  setCartItems((prev) => prev.filter((item) => item.productId !== productId));
}

function updateQuantity(productId: string, quantity: number) {
  if (quantity <= 0) return removeFromCart(productId);
  setCartItems((prev) =>
    prev.map((item) =>
      item.productId === productId ? { ...item, quantity } : item
    )
  );
}
```

### Internationalization

```ts
import { registerTranslations, t, translated, getLocale, setLocale } from "sibujs/plugins";

registerTranslations("en", {
  "nav.home": "Home",
  "nav.cart": "Cart",
  "product.addToCart": "Add to Cart",
  "cart.total": "Total",
  "cart.checkout": "Checkout",
  "cart.empty": "Your cart is empty",
  "checkout.title": "Checkout",
  "checkout.name": "Full Name",
  "checkout.email": "Email",
  "checkout.submit": "Place Order",
});

registerTranslations("es", {
  "nav.home": "Inicio",
  "nav.cart": "Carrito",
  "product.addToCart": "Agregar al carrito",
  "cart.total": "Total",
  "cart.checkout": "Pagar",
  "cart.empty": "Tu carrito esta vacio",
  "checkout.title": "Pago",
  "checkout.name": "Nombre completo",
  "checkout.email": "Correo electronico",
  "checkout.submit": "Realizar pedido",
});
```

### Analytics Plugin

```ts
import { createPlugin, plugin } from "sibujs/plugins";

const analyticsPlugin = createPlugin("analytics", (ctx) => {
  ctx.onInit(() => {
    console.log("[Analytics] Initialized");
  });

  ctx.onMount((element) => {
    if (element.dataset.track) {
      console.log("[Analytics] Component visible:", element.dataset.track);
    }
  });

  ctx.provide("analytics", {
    track: (event: string, data?: Record<string, any>) => {
      console.log(`[Analytics] ${event}`, data);
    },
  });
});

plugin(analyticsPlugin);
```

### Components

```ts
import {
  div, h1, h2, h3, p, img, button, span, nav, input, form, label,
  mount, each, when, signal, derived,
} from "sibujs";
import { Trans, translated } from "sibujs/plugins";

// ---------------------------------------------------------------------------
// Product Card
// ---------------------------------------------------------------------------

// `product` is the row's reactive getter from each(): the card is built once
// per product id and reused when that product is replaced (a price change, say),
// so its fields are read inside bindings and handlers.
function ProductCard(product: () => Product): HTMLElement {
  return div({
    class: "product-card",
    "data-track": () => `product-${product().id}`,
  }, [
    img({ src: () => product().image, alt: () => product().name, class: "product-image" }),
    div("product-info", [
      h3(() => product().name),
      p("price", () => `$${product().price.toFixed(2)}`),
      button({
        class: "btn btn-primary",
        on: { click: () => addToCart(product().id) },
      }, translated("product.addToCart")),
    ]),
  ]);
}

// ---------------------------------------------------------------------------
// Cart Page
// ---------------------------------------------------------------------------

function CartPage(): HTMLElement {
  return div("page cart-page", [
    h2(Trans("cart.total")),
    when(
      () => cartItems().length === 0,
      () => p(translated("cart.empty")),
      () =>
        div([
          each(
            () => cartItems(),
            (item) => {
              const data = item();
              const product = products.get(data.productId);
              if (!product) return span("Unknown");
              return div("cart-item", [
                span(product.name),
                input({
                  type: "number",
                  value: String(data.quantity),
                  min: "0",
                  on: {
                    change: (e) =>
                      updateQuantity(
                        data.productId,
                        parseInt((e.target as HTMLInputElement).value) || 0
                      ),
                  },
                }),
                span(`$${(product.price * data.quantity).toFixed(2)}`),
                button({
                  on: { click: () => removeFromCart(data.productId) },
                }, "\u00d7"),
              ]);
            },
            { key: (item) => item.productId }
          ),
          div("cart-total", () => `${t("cart.total")}: $${cartTotal().toFixed(2)}`),
        ])
    ),
  ]);
}

// ---------------------------------------------------------------------------
// Checkout Form
// ---------------------------------------------------------------------------

// A field is three signals: its value, whether it was touched, and its first
// failing rule (or null). For styled fields with labels and error messages,
// sibujs-ui ships `Field` and the `Form*` components.
type Rule = (value: string) => string | null;
const requiredRule = (message: string): Rule => (v) => (v.trim() ? null : message);
const emailRule = (message: string): Rule => (v) => (/^[^@\s]+@[^@\s]+$/.test(v) ? null : message);

function field(rules: Rule[]) {
  const [value, set] = signal("");
  const [touched, setTouched] = signal(false);
  const error = derived(() => {
    for (const rule of rules) {
      const message = rule(value());
      if (message) return message;
    }
    return null;
  });
  return { value, set, touched, touch: () => setTouched(true), error };
}

function CheckoutPage(): HTMLElement {
  const fields = {
    name: field([requiredRule("Name is required")]),
    email: field([requiredRule("Email is required"), emailRule("Invalid email")]),
  };
  const isValid = derived(() => fields.name.error() === null && fields.email.error() === null);

  const onSubmit = (e: Event) => {
    e.preventDefault();
    fields.name.touch();
    fields.email.touch();
    if (!isValid()) return;
    console.log("Order placed:", { name: fields.name.value(), email: fields.email.value() }, "Items:", cartItems());
    // In production: send to API, handle response
  };

  return form({
    class: "checkout-form",
    on: { submit: onSubmit },
  }, [
    h2(translated("checkout.title")),
    div("form-field", [
      label(translated("checkout.name")),
      input({
        type: "text",
        value: () => fields.name.value(),
        on: {
          input: (e) => fields.name.set((e.target as HTMLInputElement).value),
          blur: () => fields.name.touch(),
        },
      }),
      when(
        () => fields.name.touched() && fields.name.error() !== null,
        () => span({ class: "error" }, () => fields.name.error()!)
      ),
    ]),
    div("form-field", [
      label(translated("checkout.email")),
      input({
        type: "email",
        value: () => fields.email.value(),
        on: {
          input: (e) => fields.email.set((e.target as HTMLInputElement).value),
          blur: () => fields.email.touch(),
        },
      }),
      when(
        () => fields.email.touched() && fields.email.error() !== null,
        () => span({ class: "error" }, () => fields.email.error()!)
      ),
    ]),
    button({
      type: "submit",
      class: () => `btn btn-primary ${isValid() ? "" : "disabled"}`,
    }, translated("checkout.submit")),
  ]);
}
```

### Router with Guards

```ts
import { createRouter, RouterLink, Route, Outlet } from "sibujs/plugins";

const [isAuthenticated, setAuthenticated] = signal(true);

const router = createRouter([
  { path: "/", component: () => ProductListPage() },
  { path: "/cart", component: () => CartPage() },
  {
    path: "/checkout",
    component: () => CheckoutPage(),
    beforeEnter: (to) => {
      if (!isAuthenticated()) return "/login";
      if (cartItems().length === 0) return "/cart";
      return true;
    },
  },
], { mode: "history" });
```

### App Shell

```ts
function ProductListPage(): HTMLElement {
  const [category, setCategory] = signal<string | null>(null);

  const filtered = derived(() => {
    const cat = category();
    const all = products.getAll();
    return cat ? all.filter((p) => p.category === cat) : all;
  });

  return div("page", [
    h1("Products"),
    div("filters", ["all", "electronics", "sports", "kitchen"].map((cat) =>
      button({
        class: () =>
          `filter-btn ${(cat === "all" ? null : cat) === category() ? "active" : ""}`,
        on: { click: () => setCategory(cat === "all" ? null : cat) },
      }, cat)
    )),
    div("product-grid", [
      each(
        () => filtered(),
        (product) => ProductCard(product),
        { key: (p) => p.id }
      ),
    ]),
  ]);
}

function AppNav(): HTMLElement {
  return nav("main-nav", [
    RouterLink({ to: "/" }, translated("nav.home")),
    RouterLink({ to: "/cart" }, () => `${t("nav.cart")} (${cartCount()})`),
    button({
      on: {
        click: () => setLocale(getLocale() === "en" ? "es" : "en"),
      },
    }, "EN/ES"),
  ]);
}

function App(): HTMLElement {
  return div("app", [AppNav(), Outlet()]);
}

mount(App, document.getElementById("app"));
```

## Key Patterns Demonstrated

| Pattern | Usage |
|---------|-------|
| `normalizedStore` | Product catalog with O(1) lookups |
| `form` with validators | Checkout form with `required` and `email` validation |
| `derived` | Cart total, cart count, filtered products |
| `each()` with key | Product grid, cart items list |
| `when()` | Empty cart message, form validation errors |
| `createRouter` with guards | Authentication + empty-cart guard on checkout |
| `registerTranslations` + `translated()` | English/Spanish translations that switch in place — text and attributes, no re-render |
| `createPlugin` | Analytics tracking plugin |
| `batch()` | Coordinated cart + UI updates |
