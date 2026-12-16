---
description: "Controller tests assert status, redirects and state, not markup or copy"
question: "Does this controller or request test assert on rendered markup or literal user-facing text (assert_select, css selectors, response.body substrings, flash message text, headings or button labels) rather than on the response status, redirect, or the records and state the action changed?"
condition: 'assert_select|css_select|response\.body|assert_match|flash\[|assert_text|assert_no_text|assert_selector'
scope: "tool:edit(**/test/controllers/**/*_test.rb), tool:write(**/test/controllers/**/*_test.rb), tool:edit(**/spec/requests/**/*_spec.rb), tool:write(**/spec/requests/**/*_spec.rb)"
interruptMode: never
---

A controller test checks orchestration: the status, where it redirects, and what it changed. Copy and markup change freely and belong to view or component tests, so asserting them here makes tests brittle without protecting behaviour.

## Prefer

```ruby
# Bad
patch order_path(order), params: { order: { status: "shipped" } }
assert_equal "Order updated", flash[:notice]
assert_includes response.body, "Shipped"

# Good
patch order_path(order), params: { order: { status: "shipped" } }
assert_redirected_to order_path(order)
assert_equal "shipped", order.reload.status
```

## Exceptions

An API endpoint whose body is the contract (JSON fields), or a test of which content an authorization rule hides.
