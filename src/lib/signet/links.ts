/**
 * Where the owner countersigns a partner's onboarding in Signet: its in-app
 * signing page, while the request waits for the countersignature (the
 * partner signed, the agreement is not yet recorded as signed). Null
 * otherwise, or when Signet's app address is not configured
 */
export const onboardingSignUrl = (
  appUrl: string | null | undefined,
  partner: {
    documentId: string | null | undefined;
    partnerSignedOn: string | null | undefined;
    agreementSignedOn: string | null | undefined;
  },
): string | null =>
  appUrl &&
  partner.documentId &&
  partner.partnerSignedOn &&
  !partner.agreementSignedOn
    ? `${appUrl.replace(/\/+$/, "")}/documents/${encodeURIComponent(partner.documentId)}/sign`
    : null;
