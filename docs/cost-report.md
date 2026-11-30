# Cost and pricing report — development, not launch certification

**Actual API expenditure measured in this milestone: C$0.00.** Routine tests used mocked providers; no real image, Runway, ElevenLabs, payment or email request was purchased. Therefore the actual mean, high-percentile cost and generation latency of a commercial experience are **not yet measured**. Mock zero-cost results are excluded from any claim of production profitability.

Using the owner's supplied C$1.50/experience and 2.9% + C$0.30 payment-fee assumptions:

| Package | Revenue | Estimated fee | API cost at full redemption | Estimated contribution |
| --- | ---: | ---: | ---: | ---: |
| Single Santa Visit | C$3.49 | C$0.40 | C$1.50 | **C$1.59** |
| Family Christmas Pack (6) | C$11.99 | C$0.65 | C$9.00 | **C$2.34** |

Six singles cost C$20.94. Family savings are C$8.95, or **42.74%**, displayed as approximately 43%. Prices are server-configurable and never adjusted automatically.

| API cost per experience | Single contribution | Fully redeemed family contribution |
| --- | ---: | ---: |
| C$1.00 | C$2.09 | C$5.34 |
| C$1.25 | C$1.84 | C$3.84 |
| C$1.50 | C$1.59 | C$2.34 |
| C$1.75 | C$1.34 | C$0.84 |
| C$2.00 | C$1.09 | -C$0.66 |

For a C$2 family contribution, average API cost must remain approximately **C$1.56 or lower per experience**, before any additional uncounted overhead. These estimates exclude tax, refunds, chargebacks, FX fees, support and fixed platform charges. The fee assumption is supplied by the owner, not a verified quote for their Stripe account.

**Recommendation:** retain C$3.49 / C$11.99 as test prices. Final launch pricing cannot be responsibly recommended without live invoices and failure-rate data. At the target API cost they meet the stated contribution objectives; family margin is much more sensitive to overruns.

## Measurement process

1. Record conversation token usage and model, ElevenLabs characters, image/video model and task ID, image/video latency and every failed attempt. Browser-local recognition has no provider invoice in this implementation.
2. Reconcile API billing in its native currency and record the actual CAD exchange basis. Check account-specific voice, model and volume pricing, rather than converting documentation estimates into fabricated actuals.
3. Use the cost ledger's immutable operation IDs, `reserved_cents` estimates and optional `actual_cents`. Authenticate `POST /api/admin/cost` to reconcile an operation. Daily/per-session gates use the conservative reserved or reconciled amount; reserve estimates must be reviewed before live traffic.
4. The admin dashboard reports mean/p95 session costs, expenses by service, contributions by purchase type, average conversation duration and generation latency. Treat unreconciled values as estimates and separate demo, sandbox and live datasets.
5. Include failed/restored sessions, safe polling retries, email and measurable infrastructure expenses. Compare all-spend/full-redemption profitability; do not improve the family estimate by assuming unused credits.
6. Sample enough real visits to cover silence, usual gifts, unusual harmless subjects, a wrapped surprise and failed generation. Investigate the dominant provider if mean/p95 breach the target. Consider cached speech, smaller conversation models or a cheaper supported video model before proposing a product/price change.

The current reserves (CAD cents) default to 1/conversation turn, 3/speech response, 10/image, 40/video and 1/email, with C$1.50/session and C$50/day caps. **These are provisional budget reservations, not measured rates or guarantees of provider bills.** Technical retries never authorize an unbounded second generation. A provider accepted request with a lost task ID is sent for recovery rather than automatically duplicated.
