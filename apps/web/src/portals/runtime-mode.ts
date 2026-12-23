/** Detect whether the current page is running in OwnClass v2.2 runtime mode. */
export function isV22Runtime(): boolean {
  if (typeof window === "undefined") return false;
  if (
    (window as Window & { __OWNCLASS_FORCE_V22__?: boolean })
      .__OWNCLASS_FORCE_V22__
  ) {
    return true;
  }
  return (
    typeof document !== "undefined" &&
    document
      .querySelector('meta[name="ownclass-runtime"]')
      ?.getAttribute("content") === "v2.2"
  );
}
