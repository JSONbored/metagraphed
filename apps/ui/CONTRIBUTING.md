# Contributing to apps/ui

Thanks for helping improve the [Metagraphed](https://github.com/JSONbored/metagraphed)
frontend. `apps/ui` is an npm workspace inside the `metagraphed` monorepo — this guide
gets you from clone to a green PR.

## Setup

**Fastest path:** open the repo root in a [devcontainer](../../.devcontainer/devcontainer.json)-aware tool (VS Code, GitHub Codespaces, the `devcontainer` CLI) — Node 22 and Playwright's Chromium come preinstalled, which covers the screenshot workflow below with no manual `npx playwright install`. Otherwise, Node 22 and npm are the canonical toolchain (`.nvmrc` at the repo root pins it).

```bash
npm install                       # root install wires the apps/ui workspace too
npm run dev --workspace=apps/ui
```

The app fetches live data from `https://api.metagraph.sh` by default — no backend setup
or secrets are required to develop against real data. To point at a different backend,
set `VITE_METAGRAPH_API_BASE`.

## Before you open a PR

Run the same checks CI's `ui` job enforces, in this order — a PR is only mergeable when
all pass:

```bash
npm run lint --workspace=apps/ui && npm run format:check --workspace=apps/ui
npm run lint --workspace=packages/ui-kit && npx prettier --check packages/ui-kit/src   # ui-kit is formatted by the ROOT prettier config
npm run typecheck --workspace=apps/ui  # auto-builds packages/client first (pretypecheck) -- no separate step needed
npm test --workspace=apps/ui
npm run test:e2e --workspace=apps/ui   # needs a Chromium browser: npx playwright install --with-deps chromium (once)
npm run build --workspace=apps/ui
```

If lint flags formatting, run `npm run format --workspace=apps/ui`. Prettier is the
single source of truth for style and is enforced through ESLint's `prettier/prettier`
rule — don't hand-format.

The responsive-overflow E2E check (`tests/e2e/responsive-overflow.spec.ts`) replays
recorded API traffic (`tests/e2e/har/*.har`) instead of hitting live production data, so
it stays deterministic regardless of live chain state. If your PR adds a new API call on
one of the checked routes (see `tests/e2e/overflow-check.config.ts`), re-record the fixtures against a running dev server:
`npm run test:e2e:record-har --workspace=apps/ui`. A stale HAR still passes (unmatched
requests fall back to live data) but re-recording keeps the check fully offline-capable
and avoids masking a real layout change behind stale fixture data.

CI also gzip-measures the initial client JS for a cold `/` visit against a bundle-size
budget — keep new dependencies/imports lean.

## Code conventions

- **Typed routes.** TanStack Router params are typed. `/subnets/$netuid` takes a
  **number** netuid — pass `params={{ netuid: s.netuid }}`, not `String(...)`. Let `tsc`
  guide you; never cast around a type error.
- **Data fetching** goes through the query helpers in `src/lib/metagraphed/queries.ts`
  and `useSuspenseQuery` / error boundaries — don't fetch ad hoc in components.
- **Components** live in `src/components/metagraphed/`; route trees in `src/routes/`.
- **`/design/primitives`** (`src/routes/design.primitives.tsx`) is the canonical, live showcase
  of every value exported from `@jsonbored/ui-kit`'s public barrel — Tokens, Layout, Data
  display, Interaction, Feedback, each with a rendered example and its import line. Check there
  before reaching for a raw value or reinventing something that already exists; a component
  landing in the barrel should get a section there in the same PR.
- **The design system (v2, #11605).** One token file — `packages/ui-kit/src/styles.css` — carries
  the whole visual contract, and both `eslint.config.ts` files enforce it at **error** tier in every
  source directory (there is no warn tier and no ratchet list any more). The contract:
  - **Two faces, one family.** Geist for text, labels and headings (`font-sans` and
    `font-display` resolve to it); Geist Mono for identifiers, figures and code. Both are
    variable and latin-subset, one file each. `.mg-prose` sets the article measure inside the docs/news
    article body via `.mg-prose`.
  - **Seven sizes.** `text-10` · `text-11` · `text-13` · `text-16` · `text-28` · `text-40`
    (`text-64` on the landing `h1` only). Each carries its line-height. Tailwind's `text-xs`…`text-9xl`,
    `text-[…]` and the old `mg-type-*` / `mg-label` utilities do not exist.
  - **Weights** 400 / 500 / 600 (`font-normal` / `font-medium` / `font-semibold`).
  - **No tracking, no uppercase** — `letter-spacing: normal` everywhere; `<th>` gets
    `10px / 600 / uppercase / 0.05em` from CSS and is the only exception. A `<th>` (and a
    sort button inside it) carries no `text-N` / `font-*` utility of its own — the CSS rule
    is the header, and the `token-inventory` gate fails any header text that is not
    10px / 600 / uppercase.
  - **One radius.** `rounded` (4px). `rounded-sm/md/lg/xl/2xl`, corner variants and `rounded-[…]`
    are gone. `rounded-full` is only for 8×8 status dots, which also carry `mg-dot`
    (`mg-dot-before` for a pseudo-element dot).
  - **Surfaces are flat and opaque.** Canvas → layer → raised (`bg-canvas` / `bg-layer` / `bg-raised`;
    the older `bg-paper` / `bg-surface` / `bg-card` names alias onto them). Three rules:
    `border-rule` (ink/11%), `border-rule-strong` (ink/24%), and the 2px canvas gap between chart
    segments. **No resting shadow, no blur, no glass, no glow, no gradient, no `bg-card/80`** — the only
    shadow is `--mg-shadow-tooltip` on a floating tooltip.
  - **Colour.** Semantic tokens only (`text-ink-strong` values/headings, `text-ink` body,
    `text-ink-muted` labels, `text-ink-subtle` tertiary; `text-good` / `text-warn` / `text-bad` for
    deltas and health; `--brand` mint for the wordmark and live dot only; `--accent` green for text,
    selection and focus; `--chart-1`…`--chart-11` only where every colour is a named series). Never a raw
    Tailwind palette colour or a hex literal.
  - **Motion.** `var(--mg-motion)` (140ms ease) on background / colour / border / fill / opacity only.
    Hover never translates, scales or rotates; nothing animates perpetually (skeleton shimmer and
    spinners are loading feedback, not decoration).
  - **Rhythm.** Sections `var(--mg-section-y) var(--mg-section-x)` (80×40 → 64×32 → 48×24), 40px under
    a section heading, 28px rank rows, 44px table rows, a 1280px shell. Spacing utilities stay on the
    4pt subset (`0 px 0.5 1 1.5 2 2.5 3 4 6 8 10 12 16 20 24`) or the `--mg-space-*` tokens.
  - Sticky offsets use `var(--mg-sticky-offset)`, never `top-14`; stacking uses the `--mg-z-*`
    layer tokens (`sticky 10 · raised 20 · nav 30 · overlay 40 · modal 50 · progress 60 · skip-link 100`).
  - External links: `<ExternalLink>` from `@jsonbored/ui-kit`, never a raw `<a target="_blank">`.
  - See `docs/ssr-safety.md` for the hydration-safety rules (also ESLint-enforced).

  **Pages are documents.** A route is `EntityHero + ≤7 AnalyticsSection` inside an
  `AnalyticsPage` (#11607): each section is `Name. One sentence.` + one visual + an
  optional legend + one footnote, with an optional `RangeControl` on the heading row.
  Facts live in a `FactStrip` or a `FactSentence`; the page has exactly one `LiveMeta`.
  `Panel`, `StatTile`, `SectionAnchor`, `PageMasthead`, tab strips and segmented
  toggles are gone — do not reintroduce them.
  **The contract is also measured in the rendered page.** `tests/e2e/token-inventory.spec.ts` sweeps
  `<main>` on every route in `tests/e2e/overflow-check.config.ts` at 1280×800 in both themes and fails
  if it finds a font family, font size, letter-spacing, radius, pill or resting shadow outside the
  contract. It is absolute, not baseline-diffed: fix the token or the component, never a snapshot.

- Keep diffs focused. Don't reformat or refactor unrelated files in a feature PR.

## Lovable-managed surface

Parts of the build are managed by [Lovable](https://lovable.dev). **Do not edit**
`vite.config.ts`, the Vite plugin wiring, or the Nitro preset config without a reason
the build needs: every build is the Node server described in [DEPLOY.md](./DEPLOY.md),
and keeping that config stable keeps Lovable's visual edits non-conflicting. App code
under `src/` is fair game.

## Screenshot contract (required for any visual change)

**Non-negotiable for any PR that changes rendered output — PRs without it are
auto-closed, no exceptions.** See the root
[`.claude/skills/metagraphed/SKILL.md`](../../.claude/skills/metagraphed/SKILL.md)'s
"Path C — Frontend PR" section (Phase C2) for the exact capture steps: fixed viewport
sizes (mobile 375×812, tablet 768×1024, desktop 1280×800), both themes, before/after,
hosted on a branch and linked in a table in the PR body — never a full-page capture,
never images committed to your feature branch.

A PR confined to non-visual code (`src/lib/**`, `src/hooks/**`, test files) with no
rendered-output change skips this — it isn't rendering anything different.

## Linked issue

Every PR must reference an open issue (`Closes #<n>` / `Refs #<n>`) in the PR body, and
that issue must still be open at submission time — a missing or already-closed link is
an automatic close before content is even reviewed. Pick a `gittensor:bug` /
`gittensor:feature` issue scoped to `apps/ui/`.

## Pull requests

1. Branch off `main`.
2. Make the change; keep it scoped to one concern (aim for ≤10 files / ≤1000 LOC).
3. Run the checks above until green.
4. Fill the screenshot table if the change is visual, and link the issue you're closing.
5. Open the PR with a clear description of what and why. CI must pass to merge.

## Where issues live

All issues — backend, roadmap, and UI-specific — are tracked in
**[JSONbored/metagraphed](https://github.com/JSONbored/metagraphed/issues)**. There is
no separate frontend repo anymore; `apps/ui` is a workspace within this monorepo.

## License

By contributing you agree your work is released under this repository's
[AGPL-3.0 License](./LICENSE).
