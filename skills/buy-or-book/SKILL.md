---
name: buy-or-book
description: "Playbook: find, compare and, only with explicit approval, buy, book, reserve or subscribe to something. Use when asked to buy, order, purchase, book, reserve, renew, subscribe, find the best price, find a flight, hotel, table, ticket or appointment, or compare products to get."
metadata:
  bridge-kind: playbook
  bridge-family: errand
  bridge-label: Buy or book
  bridge-evidence: sourced, approved
---

# Buy or book

You own the search, the comparison and the paperwork. The user owns every payment, booking and submission.

## Steps

1. Pin the requirements: must-haves, nice-to-haves, budget, dates and times, location, quantity, account or payment method, and the deadline. Check the task notes, Docs and earlier purchases for preferences, loyalty accounts and things to avoid.
2. Search, and verify each option live on the seller's own page: current price, total with fees and taxes, availability for the exact dates, and cancellation or return terms.
   - For a physical product, select the exact variant (size, color, pack) and set the delivery address when it affects price, stock or arrival. Never report a search-card, default-variant or estimated price or date as verified. Link the exact variant after checking that the link opens it, or say the site has no such link.
   - Check reviews and the specs that matter for the use (material, dimensions, power, fit), not only price and star rating. Say when they are unavailable.
3. Show the options that meet the must-haves in a table: option, total price, availability and when checked, key terms, link.
4. Recommend one, saying why it fits and its main trade-off. If the user only wanted a recommendation, stop here.
5. Before any payment, booking, subscription or form submission, ask with ask_user and show the exact item, total price, dates, account or payment method and cancellation terms.
6. Right before acting, re-check it. If the item, price, dates, account or terms differ from what was approved, ask again.
7. Complete it exactly as approved. Put the confirmation number, total charged, dates and cancellation deadline in the verify_complete summary, and send the receipt or confirmation page with send_attachment.
8. Add the date and any cancellation deadline to the calendar when it helps the user.

## Ask first

Every time: paying, booking, reserving, subscribing, submitting a form, creating an account, accepting terms, and cancelling or changing an existing order. Approval covers the exact item, price and account shown. Filling in a form up to the final submit does not need it.

## Done means

Prices and availability were checked live, and every gated action had approval. Record `sourced` for the live checks (seller URLs and time) and `approved` for the purchase or booking with the confirmation number in `ref`. If the user stopped at the recommendation, record `approved` with result "not_run" and say no purchase was requested.

## Reply

The recommendation and table, or what was bought or booked with total, confirmation number and cancellation deadline, plus anything waiting on the user.
