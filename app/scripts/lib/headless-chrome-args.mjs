// Chrome and Edge on Windows: a headless start with a fresh profile makes a failed Windows sign-in unless these two are off.
const signIn = ["AutofillAiWalletPrivatePasses", "AutofillAmbientAutofill"];
// Chrome reads only the last --disable-features, and a script's own arguments come after Playwright's, so Playwright's list has
// to be said again here or it is lost. From playwright-core 1.62.1, server/chromium/chromiumSwitches.ts.
const playwright = [
  "AvoidUnnecessaryBeforeUnloadCheckSync", "BoundaryEventDispatchTracksNodeRemoval", "DestroyProfileOnBrowserClose", "DialMediaRouteProvider",
  "GlobalMediaControls", "HttpsUpgrades", "LensOverlay", "MediaRouter", "PaintHolding", "ThirdPartyStoragePartitioning",
  "BlockOriginHeaderModificationOnRedirect", "Translate", "AutoDeElevate", "OptimizationHints", "msForceBrowserSignIn",
  "msEdgeUpdateLaunchServicesPreferredVersion",
];
export const DISABLE_FEATURES = `--disable-features=${[...playwright, ...signIn].join(",")}`;
