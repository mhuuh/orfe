# ORFE

A chat PWA for OpenRouter and NanoGPT that runs on Mikael's Android phone. Live at https://mhuuh.github.io/orfe/ (public repo `mhuuh/orfe`; every push to `main` deploys via `.github/workflows/deploy.yml`).

- Design docs (the authority): `docs/superpowers/specs/2026-10-22-orfe-design.md`, and `2026-11-01-orfe-vault-design.md` for the vault. Plans: `docs/superpowers/plans/` (Plans 1 and 3 are done; the roadmap for the rest is at the top of the Plan 1 file). Open follow-ups: `plan-1-followups.md`, `plan-3-followups.md` and `vault-followups.md` in the same folder.
- OpenRouter API facts: `docs/research/openrouter-api-2026-10.md`.
- Design system: `DESIGN.md` + `src/styles/tokens.css`. Use CSS variables only. The composer is the one glass object.

## Run and check
- `npm run dev` serves at http://localhost:5173/orfe/ (the base path matters).
- `npm test` runs Vitest unit tests (jsdom + fake-indexeddb).
- `npm run e2e` runs Playwright, Pixel 7, with OpenRouter mocked. `npm run typecheck:e2e` type-checks the e2e files.
- `npm run build` runs `tsc -b` + vite build, including the PWA service worker.
- `npx playwright test --config e2e/preview.config.ts` runs the e2e suite against `vite preview`, after a build. Tests that import `/orfe/src/...` need the dev server and fail there.

## Shape
- `src/lib/` is pure logic. The Dexie seam is `storage.ts`, `notes/store.ts`, `search/termIndex.ts` and `compact/store.ts`: table rules live there. Three other files touch `db` on purpose: `send.ts` for transactions that span messages, notes and summaries, and for `patchVersion`; `backup.ts`, which walks every table; and `ui/Drawer.tsx`, which reads two tables for the backup nudge. Abilities, `tidy/` and other UI never touch it. `bench/run.ts` has its own database. `openrouter.ts` (API + SSE), `normalise.ts` (send-time message shaping), `catalog.ts` (models, stale-while-revalidate cache), `send.ts` (generate/reroll/continue/stop; one AbortController per chat), `appUpdate.ts` (applies service-worker updates only when idle), `system.ts` (system message: prompt, capability note, ability instructions, note index and summary block), `smallModel.ts` (`completeOnce`: one call with no stream, for digests and summaries), `context.ts` (rolling window planner, cold-cache detection by request fingerprint, `viewWindow` for the UI), `search/` (`tokens.ts`: raw word plus Finnish and English Snowball stems; `termIndex.ts`: the `SearchIndex` term index).
- `src/lib/notes/`: `rules.ts` (paths, the rules at the door), `store.ts` (notes, revisions, proposals; each write and its revision in one transaction), `index.ts` (the notes index for the system message, pure), `lines.ts` (the merge line check and the what-goes-where plan, pure).
- `src/lib/abilities/`: `registry.ts` (`toolsFor`, the trust gate), `notes.ts`, `history.ts`, `compaction.ts` (the summary passes), `args.ts` (reading what a model sent, and the tag rule), `outcome.ts` (how a step ended). `src/lib/compact/`: `plan.ts` (pure), `template.ts` (prompts), `store.ts`, `ability.ts`. The compaction ability object sits in `compact/ability.ts`, apart from `abilities/compaction.ts`, because the registry imports the object and `compaction.ts` imports the registry: together they would be an import cycle.
- `src/lib/tidy/`: `lint.ts` (the free check), `run.ts` (`maybeTidy`, the daily run; only moves, tags and descriptions apply at once, and no path here writes a body). Merges and deletes wait as `Proposal`s. `notes.applyProposal` is what changes text: it re-reads every note and runs the line check again in one transaction. `Proposal` has no versions, so that is the only guard. A dismissed proposal stays in the table as a mark.
- `src/bench/` is the `?bench` page: `main.tsx` imports it only for that query string, on its own `orfe-bench` database. The service worker precache leaves it out (`globIgnores` in `vite.config.ts`).
- `src/ui/` is React components. Writes to a Message or a Note always re-read inside a `db.transaction('rw', …)`; never write back a live-query copy. `ReviewSheet.tsx` is the To review list, `TidyToast.tsx` the "Tidied 3 notes" line.
- No backend. Keys live in IndexedDB and are excluded from backups. OpenRouter keys go only to openrouter.ai; NanoGPT keys go only to api.nano-gpt.com. NanoGPT model IDs have a local `nanogpt:` prefix, stripped only at its API boundary. See `docs/research/nanogpt-integration-2026-12.md` for privacy behavior and limitations.

## Gotchas
- E: is exFAT. TypeScript language servers and dev servers can ghost-lock folders (a git checkout or merge then fails with "cannot stat … Permission denied"). Stop every dev server before a branch switch. If one still fails, stop the tsserver/node process holding it and retry. Stopping a background task can leave its node child alive, so check the process list.
- Playwright's headless shell doesn't render `backdrop-filter`. Use full Chromium for glass screenshots.
- `oddsandends.key` in the repo root is Mikael's OpenRouter key for small cheap tests, with a $5 limit. It is git-ignored and the repo is public: read it only from a script, and never print it, paste it or copy it anywhere. Print selected fields of a response, not the whole response, because `/key` returns a partial key in `label`.
- The Content Security Policy lives in `vite.config.ts` and is applied to builds only, so `npm run dev` and `npm run e2e` never exercise it. Any new origin (the relay, say) must be added to `connect-src`, and any change to it needs a check against `npm run build` plus `vite preview`. The e2e fixture fails a test on any `securitypolicyviolation`, which only a build can raise.
