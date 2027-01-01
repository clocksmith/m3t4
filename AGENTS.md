# m3t4 Agent Instructions

When working inside Deco, follow [the workspace operating rules](../AGENTS.md).


Applies to the whole `m3t4` repo unless a nested `AGENTS.md` overrides it.

## Current Product Direction

The home page is fighter-first: Play at `/duel` and Watch at `/watch`,
with `/live` as the alternate spectator route. About is the only homepage
footer link. About links to the archive at `/archive/`.
Gamma owns Mandate sources; `tools/sync-mandate.mjs` packages its public
allowlist. `client/muzil/` owns the simulated phone and controllers;
`client/history/index.html` preserves the old arena entry.
`tools/sync-muzil-runtime.mjs` copies sibling Reploid/Doppler sources into
ignored `client/vendor/`, without model weights. `docs/meta-muzil.doc.jsonl` holds
implemented and target integration boundaries. Meta Muzil is an archived
game, not the homepage primary; historical ranked-arena and sidecar rules
below still govern those surfaces, whose evidence must not extend into
broad mesh claims.

## Project Shape

- `client/` Firebase-hosted browser app; `sim/` deterministic TypeScript arena
  simulation; `server/` ranked arena API/worker service; `plasma-lab/`
  isolated distributed-compute sidecar; `pareto/` analysis/sweep toolkit.

Protect user-owned assets. Never put secrets in client/config.js.

## Verification Commands

Run the one that covers your change:

- Tests: `npm test` runs sim, match-engine, pareto, server, plasma-lab, functions,
  client and Muzil. One package: `npm -w <package> test`.
- Full app build: `npm run build`. Static content: `npm run check:content`.
  Client sim copy: `npm run check:client-sim`.
- Spot checks: `node --check <file>`, `git diff --check`.

When touching `sim/src`, run `npm -w sim run build` and update the browser copy
with `npm run sync:client-sim` (Hosting predeploy checks it).

## Distributed Compute Guardrails

- Ranked arena authority stays in `server`; `plasma-lab` is advisory sidecar
  compute.
- Public compute flags stay off and change only on explicit user request.
  `COMPUTE_ACCEPT_ASSIGNMENTS=false` is the safe default and primary rollback;
  open intake only when asked or intentionally smoking, in bounded admin
  windows (usually `durationMs: 30000`), then verify it returns to false.
- Production validation work requires receipt signatures. Workers must not
  receive server-held expected output hashes.
- Strict WebRTC proof claims need an explicit request and supporting smoke
  artifacts. Its tasks require `requiredTransport: "webrtc"` and
  `requiredPeerSubreceipt: true`; its parent receipt must link to an accepted
  server-issued peer subassignment and a verified peer-signed subreceipt.
- TURN is not a broad coverage claim until NAT-diverse testing says so.
- Do not claim public anonymous proof-of-useful-work, Sybil resistance,
  trusted browser/GPU execution, shared-buffer compute, or fused-kernel compute
  until docs and implementation support them.

Report actual server, browser, smoke and deployment evidence. State active flags
and verify the deterministic simulation and rendering before revising claims.

## Specialized work

Before sidecar tests, deployment, documentation, or browser changes, read
[operating procedures](operations.doc.jsonl). Keep compute off by default.
Protect tokens and service credentials, private bots and opponent configurations.
Only deploy from a clean tree with current client dependencies. Preserve
deterministic simulation and verify visual claims in a browser.

## Before Final Response

- Mention production flags if compute behavior changed, and unrelated dirty
  files left alone.
- Keep the next recommendation concrete and short.

Edit [project goals](README.md#project-goals) in `ouroboros/deco/mesh/registry/goals/m3t4.json`.
