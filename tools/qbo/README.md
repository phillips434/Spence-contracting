# QuickBooks Online Builder pilot

This isolated Node 20+ experiment tests one converted Contractor Desk estimate against a US QuickBooks sandbox. No application routes, live writes, database changes, premium Projects API, or payroll operations. No dependencies.

## Local checks

Run from the repository root.

    node --test tools/qbo/pilot.test.js
    node tools/qbo/demo.js

The synthetic job should show 450 minutes and $3,700.25 of USD expense lines after a credit. A $75 parent-only charge needs review. The second job's $920 and four hours must stay out.

## Sandbox acceptance

1. Use the free Builder workspace and a US sandbox on [Intuit Developer](https://developer.intuit.com/dashboard). Authorize only the sample company using the Intuit OAuth playground with the accounting scope. Supply the sandbox realm and short-lived access token privately in QBO_SANDBOX_REALM and QBO_SANDBOX_TOKEN for this process. Never commit, log or paste tokens into chat.
2. Run the demo command with --preview. After checking the sample customer, --create-sample-customer is the only write option. It can only create the fictional customer in the sandbox. Repeat the preview and verify it links the same ID. Review ambiguous matches manually.
3. Create two projects manually under this customer in the sandbox. Assign a separate time entry and expense to each. Include a split receipt, a vendor credit and a purchase assigned to the parent alone. Record the job IDs independently. Test a sub-customer separately if needed.
4. Run with --refs to inspect only counts grouped by entity and reference IDs. Verify the specific job identifier on every source. Supply QBO_CUSTOMER_ID and the independently verified QBO_PROJECT_REF or QBO_SUBCUSTOMER_ID. Run --read twice. Compare against the transaction lines and time records. Edit a time record, delete a test bill and check again. Clear credentials after testing.
5. Reject automated matching for any source lacking a stable job identifier. Confirm production Builder permissions separately. Sandbox success does not establish production access or Workforce time availability.

## Before rollout

Bind company credentials and mappings server-side with admin consent, encrypted token storage and revocation. Trigger a durable customer task only after both conversion saves succeed. Require office review for uncertain matches and explicit job linking. Record refresh time, surface failures, and restrict field access to approved job totals. Never add this preview to manually recorded actuals without reconciliation.

This snapshot covers Purchase, Bill, VendorCredit and TimeActivity only. It excludes separate taxes, payroll dollars, journal entries and other transaction types. It assumes USD and does not infer costs from billing rates. Counts for unassigned entries span the sample company. Do not interpret missing hours as zero until source coverage is verified. Before computing remaining budget, confirm the cost basis separately from the sales price.
