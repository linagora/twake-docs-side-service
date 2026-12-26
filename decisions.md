# Decisions

Decisions taken on the Docs side service, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-01, [Architecture] A move between drives gives Docs the members of the drive entered

- Decision: when the stack sends `drive_members` with a move into a shared drive, the side service passes them to Docs with the move gesture (`arrived.members`, `arrived.members_as_of`), read as `sharing.drive.state` is. Without them it sends the move as before, and the members come with the state of the drive.
- Decided by: Crash-- (CTO)
- Why: a member of both drives kept the document without a cut nor a second sharing e-mail only when Docs already knew the drive from another document.
- Scope: `drive.file.moved`. A malformed list is logged and left out: the move goes without it, and the state of the drive brings the members.

## 2026-12-02, [Architecture] A drive gets a document from its creation there, against a proof, or from a move

- Decision: the service gives the stack the proof Docs gave with a creation, and gives it back to Docs when the event of that creation brings it. No other event of a file it wrote poses a grant. A refused move goes back into a drive only when the drive holds the document.
- Decided by: agent (orchestrator), to be confirmed by Crash-- (CTO)
- Why: what is in a drive says nothing of who put it there.
- Scope: a proof that is worth nothing, or a document in the trash, is a normal end, logged.

## 2026-12-02, [Product] A gesture is done for who the stack says makes it

- Decision: a gesture in Drive is done in Docs for the owner of the instance or for the member of a drive the stack names. Through a link, or with nobody named, it is not done: the pointer takes back its name, leaves the trash, and a copy goes to the trash.
- Decided by: agent (orchestrator), to be confirmed by Crash-- (CTO)
- Why: a link on a folder gives rights on files, not on documents.
- Scope: rename, trash, restore, move and copy. A stack that does not name who makes a gesture gets none done: it is deployed first.

## 2026-12-10, [Architecture] Only the side service calls ldap-rest, signed with HMAC

- Decision: the side service signs its calls to ldap-rest with HMAC-SHA256 (`LDAP_REST_HMAC_SERVICE_ID`, `LDAP_REST_HMAC_SECRET`). It answers Docs whether a group lies in an organization on `GET /v1/organizations/:org/groups/:group/exists`, behind the bearer `API_TOKEN`, with `{exists}` or a 503.
- Decided by: Crash-- (CTO) for the HMAC and the single caller; agent (orchestrator) for the route, to be confirmed by Crash-- (CTO)
- Why: ldap-rest checks HMAC signatures, and one service holding its key is one key to rotate.
- Scope: the signature is computed with node:crypto, as ldap-rest-client 1.7.0 exports no signer. Docs still poses the group grant itself.

## 2026-12-14, [Architecture] A command the stack refused is brought in step again

- Decision: on `com.twake.drive.pointer.refused.v1` of its own app, mime and reason `stale`, the side service waits 10 s (the time a move of the person may take to reach Docs, delivered again until then), then brings the document in step again for the owner of the instance, from a new read of Docs. A refusal of the same document on the same instance is followed again only when Docs says something else than at the last relaunch, at most 3 times in 10 minutes. A document gone from Docs ends there.
- Decided by: Crash-- (CTO)
- Why: the stack refuses a remove read before a person placed the pointer, and nothing caught it up for a pointer in a drive.
- Scope: the relaunches are remembered in memory, per replica.

## 2026-12-24, [Architecture] The commands carry the user of the connection as their AMQP user-id

- Decision: every command on `drive.pointer.batch` and `drive.sharing.describe`, and every message the replay puts back, is published with the AMQP `user-id` set to the user of the `RABBITMQ_URL` connection (guest when the URL names none), read once from the URL.
- Decided by: agent (orchestrator), to be confirmed by Crash-- (CTO)
- Why: the stack (linagora/cozy-stack#5747 to #5750) applies a command only when its user-id is one of `pointers.senders`, and the broker refuses a user-id that is not the connected user. A command without one went to the dead letter queue.
- Scope: that user must be listed in `pointers.senders` of the stack. A replayed message gets the user of the replaying connection, not the one of the first message.

## 2026-12-26, [Product] A pointer taken out of a drive that does not hold its document stays where the person put it

- Decision: when Docs refuses a move out of a drive that does not hold the document, the pointer arrives in a personal space, and the one person of the document there is tied by Docs to that instance (or to none) and has the document as an entry point, the service keeps the file where it is: an `ensure` of that `fileId` gives it her name and role. Otherwise it removes the file as before (then brings the people there in step), and for nobody of the document there it goes to the trash.
- Decided by: agent (cozy-stack pointer session), to be confirmed by Crash-- (CTO), 2026-12-26, from the QA of linagora/cozy-stack#5762 (a pointer moved back to a folder of the person ended in the folder of the app).
- Why: the folder is the choice of the person.
- Scope: `drive.file.moved`, a move refused from a drive that does not hold the document, arriving out of any drive. A move into another drive is unchanged. When the person already has another personal pointer of the document, both stay until her next personal sync, which keeps one.
