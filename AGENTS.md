# OwnClass v3 & Learning Kernel Architecture Rules (`AGENTS.md`)

All contributors and AI coding assistants working in this repository MUST follow these non-negotiable rules:

## 1. Unidirectional Dependency Layering (Enforced by `npm run gate:deps`)
```
apps/web & apps/server
        ↓
packages/ownclass-plugins & packages/ownclass-web-sdk
        ↓
packages/kernel-runtime   (domain-neutral)
        ↓
packages/kernel-core      (pure Layer 0: zero I/O, zero bare clock/random)
```
- **Never touch the 32 locked kernel files** listed in `LOCKED_MANIFEST.sha256` without an explicit human-approved CCR (`npm run gate:lock`).
- **Never import retired legacy glue** (`apps/web/src/features/attempt`, `features/answering`, `features/teacher-attempts`) from `apps/web/src/kernel/**`.
- **Concrete plugins must never cross-import sibling plugin implementations** (`drivers/*`, `evaluators/*`, `compilers/*`, `presets/*`). Communicate strictly via Kernel SPI or SDK registries.

## 2. Shared UI Primitives vs. Business Plugins
- **Shared Primitives** (`apps/web/src/components/ui/*`, `features/markdown/RichMarkdown`, `features/ink/engine/*`, `features/ink/replay/*`) may be imported by any frontend plugin.
- **Nested Document/Block Composition** MUST use the host-injected `ctx.renderBlock(childItem)` provided by `BlockRendererRegistry` (with built-in `maxDepth` cycle guard) — NEVER directly `import` another block plugin.
- **Cross-Tool Coordination** (e.g. InkPad vs. Annotation vs. AI panel) MUST go through `ToolActivationController` (`exclusiveGroup: 'pointer-capture'`, `keepAlive`) and Kernel `ArtifactRef` / `ProjectedView` — never reach into another tool's internal React state.

## 3. Server-Projected Truth & TypeScript Discipline
- Frontend workspaces MUST treat Kernel `ProjectedView` (`allowedCommands`, `feedback`, `summary`) as the single source of truth; never compute grades or unlock buttons locally.
- Validate every external HTTP/storage boundary with Zod or verifying type guards; avoid `any`, blind `as` casts, and `console.log` in production code.
- Use discriminated unions with exhaustive `const _exhaustive: never` checks for multi-engine/multi-state flows.

## 4. Mandatory Verification Gate Before Completing Any Task
Always run and pass:
```bash
npm run build && npm run gate:all
```
(`gate:all` runs `gate:lock`, `gate:purity`, `gate:deps`, and full `typecheck` across all packages.)
