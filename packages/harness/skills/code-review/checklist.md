# Review checklist by change type

## API handler / endpoint
- Input validated and size-limited before use
- Authentication and authorisation checked on every path, including errors
- Errors mapped to the right status code; internals not leaked in messages
- Idempotency and retries considered for mutating calls

## Database / persistence
- Migration is reversible or the data loss is intended and stated
- Queries parameterised; indexes exist for new filters
- Transactions cover multi-step writes; partial failure leaves a sane state

## Concurrency / async
- Every promise is awaited or deliberately detached with error handling
- Shared state is not mutated across awaits without a guard
- Timeouts and cancellation are propagated

## Shell / file system
- Paths are joined, not concatenated; user input cannot escape a base directory
- Arguments are passed as arrays, not interpolated into a shell string
- Temporary files are cleaned up; file handles are closed

## Front end
- Loading, empty and error states exist
- User-provided text is escaped
- Lists have stable keys; effects clean up after themselves
