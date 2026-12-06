# Engineering Contracts & Quality Gates

Cross-module invariants and pre-PR checks for **Google Cloud Radar**. Keep this document aligned with canonical implementations before adding parallel scripts, redirects, or optimizations.

---

## 1. Canonical Slug & Redirect Contract

- **Source of truth:** `getVersionlessChangeSlug` in [`web/src/lib/feed.ts`](../web/src/lib/feed.ts).
- **Rule:** When stripping an API version suffix (`-v1`, `-v1beta1`, `_v1`, `-alpha`, `-beta`), **always preserve any trailing collision suffix (`-\d+`)** (e.g., `2026-12-06-aiplatform-v1beta1-2` → `/changes/2026-12-06-aiplatform-2#version=v1beta1`).
- **Consumers that must stay in sync:**
  - [`scripts/dispatch_email_alerts.ts`](../scripts/dispatch_email_alerts.ts) (`buildCanonicalChangeUrl`) and [`scripts/dispatch_weekly_digest.ts`](../scripts/dispatch_weekly_digest.ts)
  - [`web/firebase.json`](../web/firebase.json) (keep the collision-preserving redirect rule ahead of the standard versioned redirect rule)

---

## 2. Pre-Paint Filter & Tab Sync Parity

- **Feed pre-paint filter ([`web/src/pages/index.astro`](../web/src/pages/index.astro)):**
  - Must match `applyFilters()` semantics exactly:
    - Custom `?timeline=from:to` ranges must enforce **both** `minDate` and `maxDate`.
    - `?impact=high-impact` maps to `data-impact="high"`, and unsupported impact values are ignored.
- **Version tab pre-paint sync ([`web/src/pages/changes/[slug].astro`](../web/src/pages/changes/%5Bslug%5D.astro)):**
  - Any `#version=<ver>` hash handling must run synchronously before first paint and match the deferred module tab logic.

---

## 3. Lazy Firebase & Auth Sync Contract

- **Cold-load gate ([`web/src/lib/authHint.ts`](../web/src/lib/authHint.ts)):**
  - `hasStoredAuthSession()` must check `localStorage` and `sessionStorage` in **independent** `try/catch` blocks (`browserSessionPersistence` writes to `sessionStorage`).
- **Mid-session activation:**
  - Whenever `markAuthSession(true)` runs (e.g., sign-in via modal or reaction click), it dispatches `AUTH_ACTIVATED_EVENT` (`radar_auth_activated`).
  - Every component that skips idle Firebase hydration on anonymous loads ([`Header.astro`](../web/src/components/Header.astro), [`SubscriptionCard.astro`](../web/src/components/SubscriptionCard.astro), [`ReactionsBar.astro`](../web/src/components/ReactionsBar.astro), [`index.astro`](../web/src/pages/index.astro)) must attach a once-listener for `AUTH_ACTIVATED_EVENT`.
- **Firestore listeners:**
  - Keep `liveSync={true}` scoped to detail pages ([`changes/[slug].astro`](../web/src/pages/changes/%5Bslug%5D.astro)); feed cards use static build-time counts.

---

## 4. CWV & Asset Guardrails

- **Google Fonts ([`web/src/layouts/BaseLayout.astro`](../web/src/layouts/BaseLayout.astro)):** Always keep non-blocking stylesheet loading (`preload` + `media="print" onload="this.media='all'"` + `<noscript>`) alongside `display=optional` — never make third-party font CSS render-blocking.
- **Icons & Rendering:** Reuse the `<symbol>` sprite in `BaseLayout.astro`, keep `.change-card` on `content-visibility: auto`, and avoid full-viewport `backdrop-filter: blur(...)` on modal/drawer backdrops.

---

## 5. Pre-PR Verification Checklist

1. **Read canonical logic first:** Before writing a redirect, URL helper, or inline script, inspect the existing canonical implementation and test both against the same edge cases.
2. **Trace all state transitions:** Verify cold anonymous, `localStorage`, `sessionStorage`, and anonymous → signed-in transitions.
3. **Behavioral tests:** Test real inputs/outputs (collision slugs, `from:to` ranges, `high-impact`, `sessionStorage` fallback, activation events) rather than relying solely on source-string assertions.
4. **Run full checks:**
   ```bash
   npm run typecheck && npm run build --prefix web && npm test
   ```
