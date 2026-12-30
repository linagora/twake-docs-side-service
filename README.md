# twake-docs-side-service

Keeps the Drive pointers of the Docs documents in step with their accesses. It reads RabbitMQ events and calls Docs (app `twake`), ldap-rest and the locator. It writes to the stack by RabbitMQ commands only. It has no database.

## Variables

Required:

- `RABBITMQ_URL`: the user of this URL is the sender the stack sees. Every command and every replayed message carries it as the AMQP `user-id`, and the stack applies a command only when that user is one of its `pointers.senders`
- `DOCS_URL`: the Docs backend, reached directly
- `DOCS_TOKEN`: one of the server-to-server tokens of Docs
- `LDAP_REST_URL` (with its API prefix)
- `LDAP_REST_HMAC_SERVICE_ID` and `LDAP_REST_HMAC_SECRET`: the requests to ldap-rest are signed with them, so ldap-rest lists `<service id>:<secret>:<label>` in its HMAC credentials
- `API_TOKEN`: the bearer token Docs presents on `GET /v1/organizations/:org/groups/:group/exists`, served on `HEALTH_PORT`

Optional, with their defaults in `src/config.ts`:

- `LOCATOR_URL` and `LOCATOR_TOKEN`: the instance of a person nobody else knows
- `RABBITMQ_PREFETCH` (4), `BATCH_SIZE` (199; 200 is accepted and used as 199)
- `APP_SLUG`, `POINTER_SUFFIX`, `POINTER_MIME`, `POINTER_FOLDER`
- `LANGUAGE_MAP_OVERRIDES`: JSON
- `RESYNC_START_DELAY_SECONDS` (0, no pass), `RESYNC_INTERVAL_SECONDS` (86400)
- `RESYNC_ONCE`: `true` runs one resynchronisation and exits (see below)
- `LOG_LEVEL`, `HEALTH_PORT`

## Replicas

- Any number of replicas can run: the writes are guarded by dates in Docs and in the stack.
- The replicas run no resynchronisation: the night pass is a scheduled job with `RESYNC_ONCE=true`, so it runs once whatever their number.
- A lone replica without a scheduler sets `RESYNC_START_DELAY_SECONDS=60`: it runs a pass a minute after it starts, then every `RESYNC_INTERVAL_SECONDS`.

## One resynchronisation

`RESYNC_ONCE=true node dist/main.js` connects, runs one pass, closes and exits. The exit code is 1 when a part of the pass failed.

## Failed messages

- A message whose handler fails is tried again 20 times, with a delay that starts at 1 s and doubles up to 60 s (about 15 minutes in all), then goes to `twake-docs-side-service.dlq`.
- A malformed event goes there at once.
- To put them back where they came from, once the cause is fixed:

  ```
  RABBITMQ_URL=amqp://... node dist/replay-dlq.js
  ```

  A pass reads the messages the dead letter queue holds when it starts, once each. Each is published on the queue of the service alone (default exchange, the queue name as routing key), with the user of the connection as its `user-id` (not the one of the dead message), with the exchange and routing key it first came in by, read in `x-death`, in the `x-replayed-from` header, and is removed from the dead letter queue. The other consumers of that exchange do not get it again. A message whose origin is unknown, whose body is not JSON, or that the broker does not take, stays in the queue. One that fails again goes back to the queue's tail and waits for the next pass.
- Handlers are idempotent, and the guards of Docs and of the stack refuse an older gesture, so a replay late changes nothing it should not.

## Checks

`npm run check` runs the types, the tests and the build. The CI runs it on every pull request.

## Image

`ghcr.io/linagora/twake-docs-side-service`, built from the `Dockerfile`: `latest` on each push to `main`, and the tag name on each `v*` tag.
