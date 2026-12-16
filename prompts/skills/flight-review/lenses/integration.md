# Lens: integration

The change against everything outside it. For each changed signature, type, enum variant, event, message, config key, schema, CLI flag, env var, or file format, find every consumer across the repository and confirm it handles the new shape: dispatch points, switches, routers, serializers, config readers. Find remaining callers of replaced or removed paths. Find copies the change should have updated and didn't: fixtures, previews, fallback text, sibling implementations of the same rule. Anchor to the changed line; name the consumer in the explanation.
