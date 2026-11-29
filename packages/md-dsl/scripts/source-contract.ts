import { registerHooks } from "node:module";

// Native TypeScript tools must use the current contract, not a stale workspace
// dist. Keep this hook local to these processes; the offline bundle uses esbuild's
// equivalent alias and does not require native TypeScript support.
const contractUrl = new URL("../../contract/src/index.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(
      specifier === "@tutor/contract" ? contractUrl : specifier,
      context,
    );
  },
});
