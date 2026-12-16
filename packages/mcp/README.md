# Convert MCP tools

Create one `createConvertMcpServer({ pool, actor, allowedTenantIds })` per
authenticated session. Supply an opaque audit actor (at most 128 characters,
free of secrets and PII) and a non-empty list of the session's authorized tenant
UUIDs. Invalid options throw at construction. Tenant UUIDs are matched
case-insensitively. The default transaction role is `convert_app`. Use
`switchRole: false` only with an already restricted database role.

Call `server.callTool(name, args)` for typed local use. Pass parsed JSON-RPC 2.0
requests to `server.dispatch(request)` for `tools/list` and `tools/call`.
Each tool requires a tenant ID. Calls return structured content and its JSON
text representation. Errors expose a status in `error.data.status` for tool
failures; `callTool` rejects with a `ToolError` carrying the same `data`. Use
opaque string or integer request IDs; `null` IDs are rejected.

1. Export with `convert_config_export`. Keep the version and digest.
2. Check the desired profile with `convert_config_plan`.
3. Pass the profile and the original expected version or digest to
   `convert_config_apply`. A conflict returns `error: "config_conflict"` with
   `actualVersion` and `actualDigest`; export again and review the new plan.
   An invalid profile returns `error: "invalid_profile"` with `issues` of
   `{ path, code, message }`; sensitive paths and messages read `[redacted]`.
4. Use `convert_rules_preview` with a synthetic cart and either a stored
   `rulesetKey` or draft `ruleset`. Optionally pass `customer`, `countryCode`,
   `utm`, `catalog` (up to 500 items) and `copurchaseEdges` (up to 1,000) to
   exercise customer, country, UTM, collection and co-purchase rules. Carts
   allow up to 250 lines.
5. Use `convert_survey_summary` with a `surveyKey` for option counts and
   percentages rounded to one decimal. An unknown tenant returns 404.
   Free-text answers and order identifiers stay in the database.
