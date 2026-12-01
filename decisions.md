# Decisions

Decisions taken on the Docs side service, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-01, [Architecture] A move between drives gives Docs the members of the drive entered

- Decision: when the stack sends `drive_members` with a move into a shared drive, the side service passes them to Docs with the move gesture (`arrived.members`, `arrived.members_as_of`), read as `sharing.drive.state` is. Without them it sends the move as before, and the members come with the state of the drive.
- Decided by: Crash-- (CTO)
- Why: a member of both drives kept the document without a cut nor a second sharing e-mail only when Docs already knew the drive from another document.
- Scope: `drive.file.moved`. A malformed list is logged and left out: the move goes without it, and the state of the drive brings the members.
