import type { ProfileLandingPage } from "@archwayai/convert-config";
import type { EvaluationContext } from "@archwayai/convert-rules-engine";

export function matchLandingPageTargeting(
  { utmSources, utmCampaigns, countries, customerTags }: ProfileLandingPage["targeting"],
  { utm, countryCode, customer }: Pick<EvaluationContext, "utm" | "countryCode" | "customer">,
): boolean {
  return (
    (!utmSources?.length ||
      (utm?.utm_source !== undefined && utmSources.includes(utm.utm_source))) &&
    (!utmCampaigns?.length ||
      (utm?.utm_campaign !== undefined && utmCampaigns.includes(utm.utm_campaign))) &&
    (!countries?.length ||
      countries.some((country) => country.toUpperCase() === countryCode?.toUpperCase())) &&
    (!customerTags?.length || customerTags.some((tag) => customer?.tags?.includes(tag)))
  );
}
