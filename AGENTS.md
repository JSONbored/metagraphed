# metagraphed — AI contributor guide

Loaded automatically by AI coding tools: **Codex** reads this `AGENTS.md`; **Claude Code** reads
`CLAUDE.md` (a symlink to this file) and additionally auto-loads the on-demand `metagraphed` skill at
`.claude/skills/metagraphed/`.

**Before writing ANY contribution or pull request to this repo, read and follow the skill:**

- `.claude/skills/metagraphed/SKILL.md` — the contribution playbook (phases + checklist)
- `.claude/skills/metagraphed/reference.md` — exhaustive tables (CI, the surface schema, validators, style)

That skill is the **single source of truth** for how to contribute here. Keep it updated as the
process evolves — edits to those files improve both Claude Code and Codex.

**Prefer the devcontainer.** `.devcontainer/devcontainer.json` pins Node 22 and preinstalls
Playwright's Chromium (for the frontend screenshot workflow) — if you're operating in a
devcontainer-aware environment, use it instead of installing Node/Playwright yourself each session.

## The four things you must not get wrong

1. **Surfaces live in ONE file per subnet.** A data contribution edits **exactly one**
   `registry/subnets/<slug>.json`, appending surface(s) with `authority: "community"` and
   `review.state: "community-submitted"` — and nothing else. **Never** add per-surface candidate
   files, **never** split a subnet's surfaces across multiple PRs, and **never** re-title the same
   surface as a different `kind`. Adding several surfaces for one subnet in one diff is one merge,
   the way it should be.
2. **Prove it.** Every surface needs a public `url` **and** a `source_url` that independently proves
   the subnet publishes it. A linked issue is **required** — reference it (`Closes #<n>`) and the
   issue must be **open/unclosed** at the time the PR is submitted. A PR with no linked issue, or
   one linked to an issue that's already closed, does not land.
3. **Schema is the contract; regenerate + commit.** Code/schema changes: edit `schemas/`, run
   `npm run build`, commit the regenerated `openapi.json` + generated types in the same PR, or
   `validate:contract-drift` fails CI. Never hand-edit generated artifacts under `public/`. Do **not**
   bump `packages/client/package.json` in your PR — the `sync-client-version` workflow handles that
   post-merge. Likewise, do **not** hand-bump `MCP_SERVER_VERSION` (`src/mcp-server.ts`) or
   `server.json`'s `"version"` — `sync-mcp-version` bumps both automatically after a tool-registry
   change lands on main. MCP tool additions do **not** require a server-card regen (it's
   worker-computed). **99% patch coverage, branch-counted** — `codecov/patch` enforces
   `target: 99%, threshold: 0%` on every changed line and branch in `src/**`/`workers/**`; measure it
   unsharded with `npm run test:coverage`.
4. **House rules:** Conventional Commits, **no AI/Claude/agent attribution** in commits or PR text; no
   secrets / PATs / wallet paths / private URLs anywhere; health/uptime/latency is **probe-derived
   only** (never hand-set); one focused change per PR. **All new code/script/test files are `.ts`,
   never `.mjs`/`.js`** — the TypeScript migration (#7510) is complete and the
   `validate:no-hand-written-mjs` CI gate auto-fails any PR adding a `.mjs`/`.js` file under `src/`,
   `workers/`, `scripts/`, or `tests/`. **UI/frontend work now lives in this repo**
   at `apps/ui/` (folded in from the former `metagraphed-ui` repo via monorepo consolidation,
   2026-07) — an **external-contributor** PR touching visual output (routes, components, styles)
   requires a before/after screenshot table and is held for manual review. **Maintainer-directed
   exception:** when a repository maintainer explicitly waives
   screenshots or authorizes merge after required CI in the current task, follow that direction;
   do not request the waived evidence again or add a redundant review wait. Never infer this
   exception. Required code-quality and CI gates still apply. A PR confined to
   `apps/ui/src/lib/**` / `apps/ui/src/hooks/**` / tests (no visual change) follows the normal
   review path.

The full procedure, the surface schema, the validator list, and the commit/PR rubric are all in the
skill files above — use them.
