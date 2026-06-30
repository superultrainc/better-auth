# Issue #10188 Router Rebuild Repro

This is a dependency-free repro for the per-request router rebuild described in
issue #10188.

Run from the repository root:

```bash
node scripts/repro-10188-router-rebuild.mjs
```

No install or build is required. The script:

1. Verifies the current source shape:
   - `auth.handler` calls `router(handlerCtx, options)` per request.
   - `router()` calls `getEndpoints(ctx, options)`.
   - `router()` calls `createRouter(...)`.
2. Runs a timing model with source-derived endpoint scale.
3. Compares the current shape against a memoized-router control.

Expected signal:

```text
current source shape (router inside handler): Promise.all parallel x10
  rebuilds: router=10 getEndpoints=10 endpointFactories=820

memoized control (router cached per auth instance): Promise.all parallel x10
  rebuilds: router=0 getEndpoints=0 endpointFactories=0

Verdict
  PASS: parallel handler calls rebuild router/endpoints once per request; memoized control does not.
```

The absolute timings are machine-dependent. The important verification points
are the rebuild counts and the parallel latency shape: in the current source
shape, the slowest request in `Promise.all` approaches the full batch wall time
because synchronous router construction queues on one JS thread.

Optional calibration:

```bash
node scripts/repro-10188-router-rebuild.mjs --parallel=25 --sequential=25 --work=100000
```

## Real Built-Package Timing

After installing and building the workspace, this runs actual `auth.handler`
against `/api/auth/ok` using the built package:

```bash
corepack pnpm install
corepack pnpm --filter better-auth... build
node scripts/bench-10188-real-handler.mjs --sequential=100 --parallel=100 --rounds=3
```

Expected signal:

```text
real auth.handler /ok sequential x100
  per request: ... p50=<small per-request cost>

real auth.handler /ok Promise.all parallel x100
  wall: <batch wall time>
  per request: min≈wall p50≈wall p95≈wall max≈wall
```

The real benchmark does not instrument internal call counts. Use
`repro-10188-router-rebuild.mjs` for source-verified rebuild counts, and use
`bench-10188-real-handler.mjs` to see the same parallel latency shape on the
built package.
