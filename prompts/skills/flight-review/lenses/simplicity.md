# Lens: simplicity

Whether the change carries more than its intent needs. Fewer concepts, not fewer lines: every name, parameter, branch, state, layer, file, and test is something a reader has to hold.

First, once for the whole change: is there a materially smaller change that meets the stated intent — an existing helper, model, flag, or framework feature; one fewer layer, table, file, or state; a value derived instead of stored? If so, report one finding whose explanation asks it as a question, names the smaller shape, and counts what it removes (files, lines, concepts).

Then what the change adds that nothing needs now: code with no caller; speculative parameters, columns, flags, or options; wrappers and methods that only forward a call; helpers and abstractions with one use, unless the name is a stable contract or explains a computation the expression doesn't; conditions, conversions, and variables the language or framework already makes redundant; defensive handling of states the code or its data guarantees (cite the guarantee: a constraint, validation, or upstream contract); debug output and local or development config left in; code, shims, aliases, and comments a cutover left dead. Each finding names what to delete and why behaviour is unchanged.

On a re-review of a fix diff, behaviour the fix adds beyond what its finding's claim needed (a new option, layer, validation path, retry, or feature) is a finding; the proposed fix cuts it back to what the claim needed.
