# Contractor Desk subscription pilot

This branch is for one synthetic company in a disposable staging database. It cannot process live payments. Leave production on its current branch. This is billing for Contractor Desk subscriptions only. It does not collect construction invoices on contractors' behalf.

## Set up an isolated test

1. Use a separate Railway environment with a fresh database. Verify the database connection belongs to that environment before applying migrations 001 through 011. Do not use a customer backup as test data.
2. Set CD_APP_ORIGIN to the HTTPS staging origin without a trailing slash. Sign up a test company owner, verify the account, and set that test owner's trial to expire in the fixture. The normal 14-day trial remains card-free.
3. In Stripe's sandbox create a Contractor Desk product with a flat monthly recurring price of USD 100.00 and a quantity of one. Three included users is the proposed offer. Seat enforcement and additional-user billing are outside this branch.
4. Configure Stripe's test customer portal to allow card changes, invoice viewing and cancellation at period end. Disable plan switching and quantity changes.
5. Configure a sandbox snapshot event destination at the staging origin followed by /api/billing/webhook. Select checkout.session.completed, invoice.paid, invoice.payment_failed, customer.subscription.created, customer.subscription.updated and customer.subscription.deleted.
6. Set CD_BILLING_MODE=sandbox, CD_BILLING_TEST_UID to the test owner's UID, and STRIPE_TEST_PRICE_ID to the sandbox price ID. Store STRIPE_TEST_SECRET_KEY and STRIPE_TEST_WEBHOOK_SECRET as sealed server variables. Never paste values into chat, source code or browser JavaScript.
7. Run npm test. The local billing tests substitute Stripe responses and use a temporary database.

## Verify with Stripe before any live release

- Confirm active trial and crew logins cannot purchase. Check expired owner access, duplicate clicks, abandoned checkout, declined payment and successful checkout. Refresh after payment and verify only the intended company receives access.
- Check portal access, card replacement, paid renewal, failed renewal, retry, cancellation at period end and resubscription. A failed payment must not extend the paid period. Replay an earlier event after cancellation.
- Confirm test receipts, support address, company name and price. Verify refunds and disputes separately. Never grant access merely from a browser redirect.
- Before building the live version, confirm price, seat counting, tax treatment, cancellation terms, failed-payment policy and data export after cancellation. Add production account mapping, monitoring and reconciliation. Keep sandbox data separate.
- Before inviting contractors, restore a current backup in isolation, test signup and reset emails across providers, verify permissions with two unrelated companies and run a job on physical iPhone and Android devices.
