# Conversion benchmark priors

These are clean-room priors for planning a Convert funnel before a store has its own data. They are wide ranges assembled from general ecommerce practice, not measurements of any specific merchant. Use them to size tests and set expectations, never as a promise.

**Live telemetry overrides these priors.** As soon as `convert_analytics_overview` returns data for the tenant, plan from those numbers. Use `convert_copurchase_opportunities` for real attach candidates and `convert_experiment_sample_size` for test duration.

## Definitions

- **Conversion rate**: orders divided by sessions.
- **Cart cross-sell attach rate**: share of orders that include at least one item added from a cart cross-sell block.
- **Post-purchase take rate**: share of eligible orders that accept a post-purchase or thank-you offer.
- **AOV lift**: relative change in average order value for exposed orders against a holdout.

## Priors by vertical

| Vertical                 | Conversion rate | Cart cross-sell attach | Post-purchase take rate | AOV lift (exposed vs holdout) |
| ------------------------ | --------------- | ---------------------- | ----------------------- | ----------------------------- |
| Apparel and footwear     | 1.5% to 3.0%    | 4% to 10%              | 2% to 6%                | 3% to 8%                      |
| Beauty and personal care | 2.5% to 4.5%    | 8% to 15%              | 4% to 9%                | 5% to 12%                     |
| Home goods               | 1.0% to 2.5%    | 3% to 8%               | 1.5% to 4%              | 2% to 6%                      |
| Food and beverage        | 2.5% to 5.0%    | 10% to 20%             | 5% to 12%               | 6% to 14%                     |
| Electronics accessories  | 1.0% to 2.5%    | 6% to 14%              | 2% to 5%                | 4% to 10%                     |
| Pet supplies             | 2.0% to 4.0%    | 8% to 16%              | 4% to 10%               | 5% to 11%                     |

## How to use them

- Start sample-size planning from the low end of the range. Overestimating the effect produces underpowered tests.
- Consumables and replenishable goods (beauty, food and beverage, pet supplies) attach better. Price-sensitive large items (home goods, electronics) attach worse and respond to low-priced accessories.
- Keep a holdout on every post-purchase experiment so AOV lift is measured, not assumed.
- Treat a live result outside these ranges as a prompt to check tracking with `convert_trace_offer` before you celebrate or kill a test.
