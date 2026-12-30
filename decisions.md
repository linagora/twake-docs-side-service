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

## 2026-12-29, [Architecture] The double message of a creation from Drive is fixed at its source

- Decision: the double message of a creation from Drive is fixed at its source. The repair in the stack stays, as a safety net.
- Decided by: Crash-- (CTO), 2026-12-29
- Why: the `ensure` without a folder could reach the stack first, and the stack then drops the folder and the proof of the creation.
- Scope: creations from Drive ([linagora/cozy-stack#5752](https://github.com/linagora/cozy-stack/pull/5752#issuecomment-8163568891)).

## 2026-12-29, [Architecture] The creation alone writes the pointer of a document created from Drive

- Decision: an `access.created` marked `placed: true` is ignored. `access.updated`, `access.deleted` and an unmarked `access.created` are followed as before. When Docs knows no instance for the creator, the creation looks it up in the directory by e-mail and keeps the folder and the proof. A creator the directory does not know either is brought in step, without the folder.
- Decided by: an agent session (Claude Code), 2026-12-29, to be confirmed by Crash-- (CTO)
- Why: handling one event at a time would slow every other event, and the access alone cannot tell that a creation follows.
- Scope: Docs and the side service deploy in any order, after linagora/cozy-stack#5752: a stack without it refuses the command of a creation. The mark does something once both have it. A full sync handled before the creation still writes first, which the repair of the stack covers.

## 2026-12-29, [Architecture] Two entries of one person in a drive keep the stronger right

- Decision: in the full list of the members of a drive (`sharing.drive.state`, a move into a drive), two ready entries with the same e-mail give one member, who can write if one of them can. An entry that is not ready gives no right.
- Decided by: an agent session (Claude Code), 2026-12-29, to be confirmed by Crash-- (CTO)
- Why: Docs keeps one member per e-mail in a grant, so the list sent with two entries for one person left the right to their order.
- Scope: the members events (`member.added`, `member.updated`, `member.removed`) apply entry by entry; the stack publishes the right that holds for all the entries of one person, same instance or same e-mail, and a removal under each of her e-mails (linagora/cozy-stack#5768), and the full list brings them back in step.

## 2026-12-30, [Architecture] A copy goes to the trash only when Docs refuses its source

- Decision: the file of a copy made in Drive goes to the trash only when Docs itself answers that the person has no access to the source (a JSON 403) or that the source is gone (a JSON 404). Any other answer is an error, and the message is tried again.
- Decided by: an agent session (Claude Code), 2026-12-30, to be confirmed by Crash-- (CTO)
- Why: a wrong service token, a route Docs does not have yet during a deployment, or a person without a Docs account all put the copy in the trash.
- Scope: the read of the source on behalf of the person who copies. A refusal of the copy itself (`forbidden`, `key_mismatch`) still sends the file to the trash.

## 2026-12-30, [Architecture] An event for a person Docs does not know is tried again

- Decision: a 401 `Unknown user.` of Docs is an error like the others: the message gets the usual tries, then goes to the dead letter queue.
- Decided by: an agent session (Claude Code), 2026-12-30, to be confirmed by Crash-- (CTO)
- Why: `user.created` makes the account too, so a gesture made shortly before it goes through on a later try, without a replay by hand.
- Scope: Docs gives the same answer when two active accounts share an instance; signing in does not fix that one, and its messages end in the dead letter queue after the tries.

## 2026-12-30, [Product] A person who reads a document by its link in Docs gets her copy, and a drive gets it as after a move

- Decision: a person who reads a document by its link in Docs alone (Docs answers with no role) and copies it in Drive gets a copy of her own. When the copy lands in a shared drive, the drive gets a grant on it, as when she makes it in her own folder and moves it into the drive.
- Decided by: an agent session (Claude Code), 2026-12-30, to be confirmed by Crash-- (CTO)
- Why: that reading counted as no access, so her copy went to the trash. The copy is a new document she owns, without the shares of its source, so the members of the drive get what she could give them by a move.
- Scope: a member of a drive who copies reads it by its link too when Docs, asked by her instance, answers with no role; a role it gives there does not count, and an instance where Docs knows nobody gives no reading. A pointer she uploads by hand to such a document is left as it is.

## 2026-12-30, [Architecture] The state of a drive brings its members in step within its documents

- Decision: on `sharing.drive.state`, the members of the drive are brought in step only within the documents Docs reports. A move into a drive with `drive_members` brings them in step at once, within the document moved. No full `sync` of each member is sent.
- Decided by: an agent session (Claude Code), 2026-12-30, to be confirmed by Crash-- (CTO)
- Why: a person in 20 shared drives got the same full list 21 times in one night, and a full list read before a copy existed could destroy the file of that copy. A pass over every document of the drive on each state costs the stack far more: 144 messages for one new document among 142, where one is enough.
- Scope: a state that changes no document sends nothing. A move without `drive_members` into a drive whose members Docs already knows gives a grant no state reports: a member who had a personal pointer of that document keeps it until the night pass, which still sends one full `sync` per person.
- Limit: Docs reports a list delivered again with the same date. When a later state is handled before that delivery, the earlier list is not reported again, and a run stopped before its commands left is caught up by the night pass.

## 2026-12-30, [Architecture] The owner named by an ended drive is given apart from its members

- Decision: the ended state of a drive of a person lists no member and names the owner in `owner`. The side service gives her to Docs apart from the empty list, so that Docs keeps her access as one of her own, then brings her pointers in step. An `owner` outside an ended drive of a person is ignored.
- Decided by: an agent session (Claude Code), 2026-12-30, to be confirmed by Crash-- (CTO)
- Why: listed as a member, the owner would still hold the documents through the drive, and the sync of her pointers would remove them.
- Scope: `sharing.drive.state`. A stack without `owner` empties the list as before. Docs must accept `owner` on the source members route.

## 2026-12-30, [Architecture] The pointer of a copy is dated when Docs has made the copy

- Decision: the `ensure` that points the file of a copy made in Drive to its new document carries the time it is sent, after Docs answered, not the date of the copy gesture. When the copy was made by an earlier delivery of the message, the name is the title Docs holds, not the name of the event.
- Decided by: an agent session (Claude Code), 2026-12-30, to be confirmed by Crash-- (CTO)
- Why: a full `sync` of the person read before Docs had the copy, so without it, came later than the gesture: the stack destroyed the file of the copy, and the next `sync` made another one in the Docs folder.
- Scope: a name given to the file in Drive before Docs answered is replaced at once by the title of the copy, where the next full `sync` replaced it before. The grant of the drive keeps the date of the gesture.

## 2026-12-30, [Architecture] A sync longer than the stack takes is not sent

- Decision: a full `sync` of more than 10 000 entries is not sent. It is logged as an error, and the night pass counts it as a failure, so the job exits with 1.
- Decided by: an agent session (Claude Code), 2026-12-30, to be confirmed by Crash-- (CTO)
- Why: the stack applies nothing of such a list ([`MaxWanted`](https://github.com/linagora/cozy-stack/blob/76534ee6b3731153091e3fe3364e77db2d36572a/model/pointer/command.go#L59)), so the pointers of that person were no longer repaired while the pass reported no failure. The pointer ADR of the stack asks to skip that `sync` and report it ([ADR 012](https://github.com/linagora/cozy-stack/blob/bedf29c45f882a346f0c1091f069f65031336ee5/docs/adr/012-adr-external-document-pointers.md?plain=1#L288)).
- Scope: on an event the log line is the only report. The pointers of that person stay as they are.

## 2026-12-30, [Infra] A replica runs no resynchronisation unless asked

- Decision: `RESYNC_START_DELAY_SECONDS` is 0 by default, so a replica runs no pass. The night pass is the scheduled job with `RESYNC_ONCE=true`.
- Decided by: an agent session (Claude Code), 2026-12-30, to be confirmed by Crash-- (CTO)
- Why: with the default of 60, every replica ran a full pass a minute after it started, then every 24 hours, so each deployment and each extra replica added a pass. The pointer ADR of the stack asks for one pass, as a scheduled job ([ADR 012](https://github.com/linagora/cozy-stack/blob/bedf29c45f882a346f0c1091f069f65031336ee5/docs/adr/012-adr-external-document-pointers.md?plain=1#L133)).
- Scope: a lone replica without a scheduler sets `RESYNC_START_DELAY_SECONDS=60`. A deployment that relied on the default and has no scheduled job has no night pass until it sets one of the two.
