# m3t4 Agent Instructions

When working inside Deco, follow [the workspace operating rules](../AGENTS.md).
This file adds repository-specific guidance; standalone checkouts use it directly.

Applies to the whole `m3t4` repo unless a nested `AGENTS.md` overrides it.

## Current Product Direction

The home page is fighter-first: Play at `/duel` and Watch at `/watch`,
with `/live` as the alternate spectator route. About is the only homepage
footer link. About links to the archive at `/archive/`.
Gamma owns Mandate sources; `tools/sync-mandate.mjs` packages its public
allowlist. `client/muzil/` owns the simulated phone and controllers;
`client/history/index.html` preserves the old arena entry.
`tools/sync-muzil-runtime.mjs` copies sibling Reploid/Doppler sources into
ignored `client/vendor/`, without model weights. `docs/meta-muzil.md` holds
implemented and target integration boundaries. Meta Muzil is an archived
game, not the homepage primary; historical ranked-arena and sidecar rules
below still govern those surfaces, whose evidence must not extend into
broad mesh claims.

## Project Shape

- `client/` Firebase-hosted browser app; `sim/` deterministic TypeScript arena
  simulation; `server/` ranked arena API/worker service; `plasma-lab/`
  isolated distributed-compute sidecar; `pareto/` analysis/sweep toolkit.

## Local Dirty Files

- Dirty assets, generated sprites, render experiments, and theme status files
  are user-owned unless the task targets them. Never revert unrelated dirty files.
- Keep commits narrow, named for the behavior or status change.
- `client/config.js` is tracked public deploy config. Do not put secrets in it.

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

## Intent-First Operations

- Asked what works: give a current scoreboard from server state, client build, plasma-lab smoke artifacts, production flags, and the docs claim boundary.
- Asked for deployed status: give the Firebase/app URL, config state, smoke result, and whether compute flags are enabled or safe-off.
- For visual/game behavior, verify deterministic sim and browser render state before changing public copy.

## Plasma-Lab Smoke Tests

Opt-in, not gates; run them when asked or when changing their path.

- Local sidecar: `npm -w plasma-lab run smoke`
- Hosted WebRTC artifact: `npm -w plasma-lab run smoke:webrtc-client-artifact`
- Hosted replay verify: `npm -w plasma-lab run smoke:webrtc-replay-verify`
- Hosted seed sweep: `npm -w plasma-lab run smoke:webrtc-seed-sweep`

Hosted smokes need `PLASMA_LAB_SMOKE_ORIGIN`, `PLASMA_LAB_SMOKE_ADMIN_TOKEN`,
and `M3T4_SMOKE_GAME_ORIGIN`. `PLASMA_LAB_SMOKE_REPEAT=N` runs repeat soaks.

## Deployment

- `PROVISIONING.md` is the deployment runbook.
- Hosting predeploy runs content sync, the client-sim sync check and Mandate
  sync. It does not refresh the Reploid and Doppler copies in `client/vendor`;
  run `npm run check:runtime` first, and `npm run sync:runtime` if they are stale.
- With unrelated dirt, deploy from a clean temporary detached worktree so
  local files do not ship. For Hosting:
  1. create a temporary detached worktree at `HEAD` (`git worktree add --detach`)
  2. link or install dependencies
  3. run `npm -w sim run build`
  4. run `firebase deploy --only hosting --project m3ta-ai`
  5. remove the temporary worktree
- After Hosting deploy, verify `/config.js` serves JavaScript and, when
  relevant, a browser load with no page errors.
- Deploy `plasma-lab` separately from arena services.
- Never print or commit admin tokens, TURN credentials, Firebase service
  accounts, or scheduler secrets.

## Docs And Claims

- Update `docs/compute-lab-plan.md` (canonical local compute-lab runbook) for
  operational status, smoke IDs, flags, and rollback notes;
  `docs/distributed-compute.md` (public-safe claim boundary) for claim
  language; `../plasma` when task, receipt, validation,
  or proof contracts change; `../ouroboros` when product strategy or
  cross-repo roadmap status changes.
- Prefer section names and stable concepts over line-number anchors.
- Keep About-page language shorter than the docs, inside the same claim
  boundary.

## Frontend And Game Work

- Keep the first screen usable; do not hide app functionality behind
  landing-page copy.
- Preserve deterministic sim behavior unless the task is explicitly balance or
  mechanics work.
- Do not ship private bot logic or opponent configs to public clients.
- Render and sprite fixes are provable only in a browser, not from assets:
  before claiming one, check the affected desktop/mobile layout or canvas, or
  sprite facing, wall-slide, and mirrored animation.

## Before Final Response

- Mention production flags if compute behavior changed, and unrelated dirty
  files left alone.
- Keep the next recommendation concrete and short.

## Deco objectives

Within Deco, edit goals in the private `ouroboros/deco/mesh/registry/goals/m3t4.json`. `GOALS.md` presents those goals for readers.
