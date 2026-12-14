const COULD_NOT_FINISH = "Could not finish without an agent";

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
