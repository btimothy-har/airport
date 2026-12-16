---
description: "Validate external input with pydantic at the boundary"
question: "Does this code parse external input such as an API response, request body, config, or file contents into a plain dict, TypedDict, or dataclass without validating it with a pydantic model?"
condition: 'json\.loads?\(|\.json\(\)|yaml\.safe_load|tomllib\.loads?\(|TypedDict|@dataclass'
scope: "tool:edit(*.py), tool:write(*.py)"
interruptMode: never
---

Untrusted data should be validated once, where it enters, so the rest of the code can rely on its shape. A dict, `TypedDict`, or dataclass only describes the shape; it does not check it.

## Prefer

```python
# Bad: KeyError or wrong types surface far from the source
payload = response.json()
user_id = payload["user"]["id"]

# Good: fails at the boundary with a clear error
class UserPayload(BaseModel):
    id: int
    email: str

user = UserPayload.model_validate(response.json()["user"])
```

## Exceptions

Internal data that never crosses a trust boundary can use a dataclass or `NamedTuple`.
