---
description: "Use built-in generics and `X | None` instead of typing.Optional/Union/List/Dict"
condition:
  - '(?m)^[ \t]*from[ \t]+typing[ \t]+import[ \t]+[^\n]*\b(?:Optional|Union|List|Dict|Tuple|Set|FrozenSet|Type)\b'
  - '\btyping\.(?:Optional|Union|List|Dict|Tuple|Set|FrozenSet|Type)\['
scope: "tool:edit(*.py), tool:write(*.py)"
interruptMode: never
---

Python 3.10+ spells these in the language itself. The `typing` aliases are deprecated and read as legacy code.

## Prefer

```python
# Bad
from typing import Dict, List, Optional, Union

def load(ids: List[int], fallback: Optional[str]) -> Dict[str, Union[int, str]]: ...

# Good
def load(ids: list[int], fallback: str | None) -> dict[str, int | str]: ...
```

Keep importing what has no built-in spelling: `Any`, `Callable` (or `collections.abc.Callable`), `Protocol`, `TypeVar`, `Literal`, `TypedDict`, `overload`.

## Exceptions

A project pinned below Python 3.10, or a module that must run on such an interpreter.
