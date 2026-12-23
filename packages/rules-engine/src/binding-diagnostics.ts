/**
 * Static pre-publish checks for attribute bindings, configurator flows and add-on anchors.
 * Accepts any object shaped like a parsed convert profile so the rules engine stays free of config imports.
 */

type Attributes = readonly { readonly key: string; readonly value: string }[];

export interface BindingLike {
  readonly mode: string;
  readonly requiredKeys?: readonly string[] | undefined;
  readonly optionalKeys?: readonly string[] | undefined;
  readonly missingPolicy?: string | undefined;
  readonly configuratorFlowKey?: string | undefined;
}

interface OfferLike {
  readonly attributeBinding?: BindingLike | undefined;
  readonly customAttributes?: Attributes | undefined;
}

export interface ProfileBlockLike extends OfferLike {
  readonly key: string;
  readonly blockType: string;
  readonly surface: string;
  readonly rulesetKey?: string | undefined;
  readonly flowBindings?:
    Readonly<Record<string, { readonly configuratorFlowKey: string }>> | undefined;
  readonly variantId?: string | undefined;
  readonly requiredVariantIds?: readonly string[] | undefined;
  readonly autoRemoveOrphan?: boolean | undefined;
  readonly steps?:
    | readonly (OfferLike & {
        readonly stepKey: string;
        readonly rulesetKey?: string | undefined;
        readonly flowBindings?: ProfileBlockLike["flowBindings"];
      })[]
    | undefined;
}

export interface ProfileLike {
  readonly rulesets?:
    | readonly {
        readonly id: string;
        readonly rules: readonly { readonly id: string; readonly action: OfferLike }[];
        readonly fallbackAction?: OfferLike | undefined;
      }[]
    | undefined;
  readonly blocks?: readonly ProfileBlockLike[] | undefined;
}

export type BindingDiagnosticCode =
  | "configurator_on_locked_surface"
  | "unbound_configurator_flow"
  | "addon_self_anchor"
  | "addon_anchor_cycle"
  | "addon_anchored_to_addon"
  | "static_attribute_clobbers_binding_key"
  | "duplicate_binding_key";

export interface BindingDiagnostic {
  readonly severity: "error" | "warning";
  readonly code: BindingDiagnosticCode;
  readonly path: string;
  readonly message: string;
}

/** Surfaces where no storefront configurator can open: checkout UI extensions and the post-purchase page. */
const LOCKED_SURFACES = new Set(["checkout", "thank_you", "order_status", "post_purchase"]);
const CONFIGURE_POLICIES = new Set(["configure", "launch_configurator"]);

function launchesConfigurator(binding: BindingLike) {
  return (
    binding.mode === "requires_configuration" ||
    (binding.mode === "inherit_from_cart" && CONFIGURE_POLICIES.has(binding.missingPolicy ?? ""))
  );
}

export function diagnoseProfileBindings(profile: ProfileLike): BindingDiagnostic[] {
  const diagnostics = new Map<string, BindingDiagnostic>();
  const report = (diagnostic: BindingDiagnostic) =>
    diagnostics.set(`${diagnostic.code} ${diagnostic.path}`, diagnostic);
  const rulesets = new Map(
    (profile.rulesets ?? []).map((ruleset, i) => [ruleset.id, { ruleset, i }]),
  );

  function offersOf(rulesetKey: string | undefined) {
    const entry = rulesetKey === undefined ? undefined : rulesets.get(rulesetKey);
    if (!entry) return [];
    const { ruleset, i } = entry;
    const offers = ruleset.rules.map((rule, r) => ({
      offer: rule.action,
      path: `rulesets[${i}].rules[${r}].action`,
    }));
    if (ruleset.fallbackAction)
      offers.push({ offer: ruleset.fallbackAction, path: `rulesets[${i}].fallbackAction` });
    return offers;
  }

  function checkOffer(
    offer: OfferLike,
    path: string,
    owner: { key: string; surface: string; flowBindings?: ProfileBlockLike["flowBindings"] },
  ) {
    const binding = offer.attributeBinding;
    if (!binding) return;
    const bindingPath = `${path}.attributeBinding`;
    if (launchesConfigurator(binding)) {
      if (LOCKED_SURFACES.has(owner.surface))
        report({
          severity: "error",
          code: "configurator_on_locked_surface",
          path: bindingPath,
          message: `block "${owner.key}" on surface "${owner.surface}" cannot launch a configurator; use a static or fully inherited offer`,
        });
      const flow = binding.configuratorFlowKey;
      const routes = Object.values(owner.flowBindings ?? {});
      if (flow !== undefined && !routes.some((route) => route.configuratorFlowKey === flow))
        report({
          severity: "error",
          code: "unbound_configurator_flow",
          path: `${bindingPath}.configuratorFlowKey`,
          message: `configuratorFlowKey "${flow}" has no matching flowBindings entry on block "${owner.key}"`,
        });
    }

    const required = binding.requiredKeys ?? [];
    const optional = binding.optionalKeys ?? [];
    const seen = new Set<string>();
    for (const key of [...required, ...optional]) {
      if (seen.has(key))
        report({
          severity: "warning",
          code: "duplicate_binding_key",
          path: bindingPath,
          message: `binding key "${key}" is listed more than once across requiredKeys and optionalKeys`,
        });
      seen.add(key);
    }
    offer.customAttributes?.forEach(({ key }, a) => {
      if (!seen.has(key)) return;
      const isRequired = required.includes(key);
      report({
        severity: isRequired ? "error" : "warning",
        code: "static_attribute_clobbers_binding_key",
        path: `${path}.customAttributes[${a}]`,
        message: `static attribute "${key}" collides with inherited ${isRequired ? "required" : "optional"} key and can overwrite the shopper's personalization`,
      });
    });
  }

  const blocks = profile.blocks ?? [];
  blocks.forEach((block, b) => {
    const blockPath = `blocks[${b}]`;
    checkOffer(block, blockPath, block);
    for (const { offer, path } of offersOf(block.rulesetKey)) checkOffer(offer, path, block);
    block.steps?.forEach((step, s) => {
      const owner = { key: block.key, surface: block.surface, flowBindings: step.flowBindings };
      checkOffer(step, `${blockPath}.steps[${s}]`, owner);
      for (const { offer, path } of offersOf(step.rulesetKey)) checkOffer(offer, path, owner);
    });
  });

  const addons = blocks
    .map((block, b) => ({ block, b }))
    .filter(({ block }) => block.blockType === "smart_cart_addon" && block.variantId !== undefined);
  const addonByVariant = new Map(addons.map((addon) => [addon.block.variantId!, addon]));
  const anchorsOf = (block: ProfileBlockLike) =>
    (block.requiredVariantIds ?? []).filter((id) => addonByVariant.has(id));

  // Runtime anchoring ignores every add-on line, so an add-on anchored only to add-ons is always orphaned.
  function reaches(from: string, to: string, seen = new Set<string>()): boolean {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return anchorsOf(addonByVariant.get(from)!.block).some((next) => reaches(next, to, seen));
  }

  // Runtime accepts any eligible variant in requiredVariantIds, so a dead reference only blocks publishing when
  // no ordinary merchandise anchor is left in the list; otherwise the add-on still anchors and it is a warning.
  for (const { block, b } of addons) {
    const path = `blocks[${b}].requiredVariantIds`;
    const hasMerchandiseAnchor = (block.requiredVariantIds ?? []).some(
      (id) => !addonByVariant.has(id),
    );
    const severity = hasMerchandiseAnchor ? "warning" : "error";
    const outcome = hasMerchandiseAnchor
      ? "; that reference is dead, but the other required variants can still anchor it"
      : block.autoRemoveOrphan === false
        ? ", and no other required variant is ordinary merchandise, so it can never be anchored"
        : ", and no other required variant is ordinary merchandise, so it can never be anchored and autoRemoveOrphan will strip it on every cart update";
    for (const anchor of anchorsOf(block)) {
      if (anchor === block.variantId)
        report({
          severity,
          code: "addon_self_anchor",
          path,
          message: `add-on "${block.key}" requires its own variant "${anchor}"${outcome}`,
        });
      else if (reaches(anchor, block.variantId!))
        report({
          severity,
          code: "addon_anchor_cycle",
          path,
          message: `add-on "${block.key}" requires add-on "${addonByVariant.get(anchor)!.block.key}", which leads back to it${outcome}`,
        });
      else
        report({
          severity,
          code: "addon_anchored_to_addon",
          path,
          message: `add-on "${block.key}" requires add-on variant "${anchor}", which never counts as an anchor${outcome}`,
        });
    }
  }

  return [...diagnostics.values()];
}

/** Alias kept for callers that think of this as the attribute-binding analyzer. */
export const diagnoseAttributeBindings = diagnoseProfileBindings;
