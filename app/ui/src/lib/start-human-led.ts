import { isOnboardingPath } from "./onboarding-route";

const COULD_NOT_FINISH = "Could not finish without an agent";

/**
 * Where to go after a human-led finish. The onboarding route keeps the wizard
 * open by itself, so leaving that path is what lands the founder in the company.
 * Anywhere else, closing the dialog is enough.
 */
export function humanLedHomePath(pathname: string, issuePrefix: string | null): string | null {
  if (!isOnboardingPath(pathname)) return null;
  return issuePrefix ? `/${issuePrefix}` : "/";
}

/** Close the wizard so the next "new organization" does not reuse this company. */
export function leaveHumanLedWizard(input: {
  companyId: string;
  issuePrefix: string | null;
  pathname: string;
  selectCompany: (companyId: string) => void;
  reset: () => void;
  close: () => void;
  dismissRoute: () => void;
  navigate: (path: string) => void;
}) {
  input.selectCompany(input.companyId);
  input.reset();
  input.close();
  input.dismissRoute();
  const home = humanLedHomePath(input.pathname, input.issuePrefix);
  if (home) input.navigate(home);
}


/** Finish onboarding with no agents. The caller owns the loading flag. */
export async function startHumanLedOnboarding(input: {
  companyId: string | null;
  now?: () => Date;
  updateCompany: (
    companyId: string,
    patch: { onboardingCompletedAt: string },
  ) => Promise<unknown>;
  onSaved: (companyId: string) => void;
}): Promise<{ status: "saved" } | { status: "skipped" } | { status: "failed"; message: string }> {
  const companyId = input.companyId;
  if (!companyId) return { status: "skipped" };
  try {
    await input.updateCompany(companyId, {
      onboardingCompletedAt: (input.now ?? (() => new Date()))().toISOString(),
    });
    input.onSaved(companyId);
    return { status: "saved" };
  } catch (error) {
    return {
      status: "failed",
      message: error instanceof Error ? error.message : COULD_NOT_FINISH,
    };
  }
}
