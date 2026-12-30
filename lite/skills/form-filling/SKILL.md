---
name: form-filling
description: Navigate a site, fill a form, search within a page, or complete a multi-step browser flow with Blood Browser actions.
---

# Form filling and page actions

Use this when a task requires clicking, typing, selecting, or multi-step interaction on a website.

1. Load the page first with `browse` to see its fields and buttons (selectors, labels, link targets).
2. Perform the interaction with one `browse` call containing ordered `actions`:
   - `{"click":"#selector"}`, `{"type":"#selector","text":"..."}`, `{"select":"#selector","value":"..."}`,
     `{"press":"Enter"}`, `{"scroll":{"x":0,"y":600}}`, `{"wait_for":"#result"}`, `{"evaluate":"..."}`.
   - `type` appends; clear a field first with `click` + select-all or an `evaluate` that sets the value and dispatches `input`.
3. Verify the result before reporting success (wait for a confirmation selector/text, or take a `browse_screenshot`).
4. Never enter passwords, payment details, or submit purchases/irreversible forms without the owner's explicit OK.
5. If a selector fails, take a `browse`/`browse_screenshot` of the current state and adjust instead of retrying blindly.
