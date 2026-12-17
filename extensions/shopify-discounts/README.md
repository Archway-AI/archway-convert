# Shopify discount adapter

Use the single-rule manifest from each create or update in
`planShopifyDiscountSync`. Write the JSON returned by
`discountConfiguration(manifest)` to the automatic discount's
`$app:convert` / `function-configuration` metafield. Both queries use its
top-level `tags` and `collectionIds` arrays as input variables. The adapter
checks the manifest digest and requires a membership result for every
configured filter before evaluating the cart.

The line target handles product discounts and clean order tiers. The delivery
target grants free shipping to every supplied delivery group. Invalid input
or an evaluation error returns an empty operation list.

The package build compiles the TypeScript adapter for Node 24. The tests
exercise both JSON entry points with the bridge's packaged kernel. Deployment
requires a Shopify Function runtime build that supplies the kernel and replaces
Node-specific loading and hashing. This package does not deploy a function.
