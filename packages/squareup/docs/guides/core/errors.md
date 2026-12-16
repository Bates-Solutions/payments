# Errors and Retries

Every service method throws a subclass of `SquareError`, which extends `PaymentsError` from `@bates-solutions/payments-core` (also exported from this package). Each one has a `code` (`SquareErrorCode`) and, when Square sent an HTTP response, a `statusCode`.

| Class                   | When                                                                                  | `statusCode`       |
| ----------------------- | ------------------------------------------------------------------------------------- | ------------------ |
| `SquareValidationError` | Input rejected before any request is sent; `field` names the offending option          | `400`              |
| `SquareAuthError`       | Square returned 401 (invalid, expired or revoked token)                               | `401`              |
| `SquarePaymentError`    | Card or payment-method failure (`CARD_DECLINED`, `VERIFY_CVV_FAILURE`, …). `errors` has Square's raw entries; see [Declines](#declines) | `400`              |
| `SquareApiError`        | Any other Square error. `errors` has Square's full error list                          | HTTP status, or `200` for an `errors` body |
| `SquareNetworkError`    | No response arrived: connection failure (`NETWORK_ERROR`) or timeout (`TIMEOUT`)      | `undefined`        |

```typescript
import {
  SquareApiError,
  SquareAuthError,
  SquareNetworkError,
  SquareValidationError,
} from '@bates-solutions/squareup';

try {
  await square.orders.get(orderId);
} catch (error) {
  if (error instanceof SquareNetworkError) {
    // error.code is 'NETWORK_ERROR' or 'TIMEOUT'; error.cause is the SDK error
  } else if (error instanceof SquareAuthError) {
    // reconnect / refresh the token
  } else if (error instanceof SquareApiError) {
    console.error(error.statusCode, error.code, error.errors);
  } else if (error instanceof SquareValidationError) {
    console.error(error.field, error.message);
  }
  throw error;
}
```

## Retrying

`isRetryableSquareError(error)` returns `true` when retrying the call could succeed:

- `SquareNetworkError`: a network failure or timeout (`code` is `NETWORK_ERROR` or `TIMEOUT`)
- HTTP `408` (request timeout) or `429` (rate limited)
- HTTP `5xx` (Square server error)
- Any response with Square's `TEMPORARY_ERROR` code, whatever its status

Otherwise it returns `false` for validation, auth, payment and other 4xx errors, and for a `200` response that carries `errors`. Retrying those won't help.

```typescript
import { createIdempotencyKey, isRetryableSquareError } from '@bates-solutions/squareup';

const idempotencyKey = createIdempotencyKey();

for (let attempt = 1; ; attempt++) {
  try {
    return await square.payments.create({ sourceId, amount: 1000, idempotencyKey });
  } catch (error) {
    if (attempt >= 3 || !isRetryableSquareError(error)) throw error;
    await new Promise((r) => setTimeout(r, 2 ** attempt * 250));
  }
}
```

**Reuse the idempotency key when retrying a mutating call.** After a network failure or timeout you can't tell whether Square already processed the request. Square deduplicates requests that share a key. Money-moving calls (`payments.create`, `refunds.refundPayment`, `cards.create`, `subscriptions.create`) require an `idempotencyKey` for this reason, and throw a `SquareValidationError` without one. Other mutating methods take an optional `idempotencyKey` and generate a new key on every call if you don't pass one, so a retry without your own key can create a second order.

`invoices.create` and `loyalty.redeemReward` each make two Square calls. Your key covers both: the second call uses a key derived from yours (`<key>:order`, `<key>:redeem`, or a SHA-256 hash if that would exceed 128 characters). A retry with the same key reuses the order or reward instead of creating another.

`orders.pay` and `invoices.publish` take the key in a trailing options argument, for example `orders.pay(orderId, paymentIds, { idempotencyKey })`.

The Square SDK already retries 408, 429 and 5xx responses (twice, with backoff) before the wrapper sees them, so those errors have usually been retried already. It does not retry network failures or timeouts.

## Timeouts

By default the SDK waits 60 seconds for each request and retries twice, so one call can take several minutes. A caller with a deadline, such as a function with a 30-second timeout, should set both on the client:

```typescript
const client = createSquareClient({
  accessToken,
  environment: 'production',
  timeoutInSeconds: 3, // abort a request still unanswered after 3 s
  maxRetries: 0, // no SDK retries: the caller retries on its own terms
});
```

A request that outlasts `timeoutInSeconds` is aborted and throws a `SquareNetworkError` with code `TIMEOUT`; a timeout ends the call, it is not retried. The limit covers waiting for Square to start answering, not reading the body once it has. Each try gets its own limit, and the backoff between tries can be up to 60 s when Square sends `Retry-After`, so with retries on a call can take well over `(maxRetries + 1) * timeoutInSeconds`. For a hard deadline set `maxRetries: 0`. A timed-out update may still have reached Square: retry it with the same `idempotencyKey`, or read the object back before changing it again.

## Declines

A declined card is a `SquarePaymentError`, which `isRetryableSquareError`
reports as not retryable: resending the same request gets the same answer.
Whether the card can be charged again *later* is a separate question, and
`declineReason(error)` answers it from Square's own decline code:

```typescript
import { declineReason } from '@bates-solutions/squareup';

const decline = declineReason(error);
// undefined: not a decline
// { code: 'INSUFFICIENT_FUNDS', retryable: true }: try again in a few days
// { code: 'GENERIC_DECLINE', retryable: false }: ask the buyer for another card
```

`INSUFFICIENT_FUNDS` and `TRANSACTION_LIMIT` are retryable; every other
code, including codes this package does not know, is not. A later attempt is
a new payment, so give it a new idempotency key. Square's `TEMPORARY_ERROR` is
not a decline: `declineReason` returns `undefined` for it and
`isRetryableSquareError` returns `true`, whatever the status. Square says to retry it with the **same**
key. See
the [payments guide](./payments.md#declines-retry-later-or-ask-for-another-card)
for the full table.

### The declined payment's id

A declined `payments.create()` still creates a payment, with status `FAILED`,
and Square later sends `payment.created` / `payment.updated` webhooks for it.
When Square's error response includes that payment (it does for card
declines), the `SquarePaymentError` carries its `paymentId`, `paymentStatus`
and `paymentCreatedAt`. Store the id with the attempt, so a late webhook for
the failed payment matches that attempt and not a retry opened since:

```typescript
try {
  await square.payments.create({ sourceId, amount: 100, currency: 'CAD', idempotencyKey });
} catch (error) {
  if (error instanceof SquarePaymentError) {
    await attempts.markDeclined(attemptId, {
      paymentId: error.paymentId, // e.g. 'R2B3…'; undefined if Square sent no payment
      code: error.errors[0]?.code, // e.g. 'GENERIC_DECLINE'
    });
  }
}
```
