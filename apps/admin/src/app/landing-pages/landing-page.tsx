import { Badge, Card } from "@archwayai/ui/ui";
import type { ProfileExperiment, ProfileLandingPage } from "@archwayai/convert-config";
import { Sep } from "../../sep";

const list = (values: readonly string[] | undefined) => (values?.length ? values.join(", ") : "-");

export function LandingPage({
  page,
  experiments,
  domain,
}: {
  page: ProfileLandingPage;
  experiments: readonly ProfileExperiment[];
  domain: string;
}) {
  const split = experiments.find((e) => e.key === page.experimentKey);
  return (
    <Card className="panel">
      <div className="row">
        <h2>{page.title}</h2>
        <Badge tone={page.enabled ? "ok" : "neutral"}>{page.enabled ? "Live" : "Draft"}</Badge>
      </div>
      <p className="muted">
        {domain}/{page.slug}
      </p>
      <div className="columns">
        <div className="entry">
          <h3>Content</h3>
          <p>
            CMS document
            <Sep />
            <code>{page.cmsDocumentRef}</code>
          </p>
          <p>
            MDX blocks
            <Sep />
            <code>{page.mdxBlocksRef ?? "-"}</code>
          </p>
        </div>
        <div className="entry">
          <h3>Offer slots</h3>
          {page.offerBindings.length ? (
            page.offerBindings.map((b) => (
              <p key={b.slotKey}>
                <code>{b.slotKey}</code> → <code>{b.variantId}</code>
              </p>
            ))
          ) : (
            <p>-</p>
          )}
        </div>
        <div className="entry">
          <h3>Targeting</h3>
          <p>
            UTM sources
            <Sep />
            {list(page.targeting?.utmSources)}
          </p>
          <p>
            UTM campaigns
            <Sep />
            {list(page.targeting?.utmCampaigns)}
          </p>
          <p>
            Countries
            <Sep />
            {list(page.targeting?.countries)}
          </p>
        </div>
        <div className="entry">
          <h3>
            Split test
            <Sep />
            {split?.status ?? "-"}
          </h3>
          {split?.variants.map((v) => (
            <p key={v.variantKey}>
              <code>{v.variantKey}</code>
              <Sep />
              {v.weight}%
            </p>
          ))}
        </div>
      </div>
    </Card>
  );
}
