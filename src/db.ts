import postgres from 'postgres'

export type Sql = postgres.Sql

// The schema, applied at startup under an advisory lock so replicas can start
// together. Each statement is idempotent: no migration table.
// shortcut: hand-written SQL instead of drizzle-kit migrations (ADR 068), to
// move to drizzle once the schema settles
const SCHEMA = [
  `create table if not exists inbox (
     source text not null,
     id text not null,
     received_at timestamptz not null default now(),
     primary key (source, id)
   )`,
  `create table if not exists users (
     sub text primary key,
     email text not null,
     instance text not null,
     org_id text,
     updated_at timestamptz not null default now()
   )`,
  `create unique index if not exists users_email on users (lower(email))`,
  `create table if not exists documents (
     id text primary key,
     title text not null default '',
     parent_id text,
     creator text,
     deleted boolean not null default false,
     updated_at timestamptz not null default now()
   )`,
  `create table if not exists pointers (
     id bigserial primary key,
     doc_id text not null,
     kind text not null,
     sub text,
     sharing_id text,
     instance text not null,
     file_id text,
     dir_id text,
     name text,
     role text,
     pending text,
     updated_at timestamptz not null default now()
   )`,
  `create unique index if not exists pointers_personal on pointers (doc_id, sub) where kind = 'personal'`,
  `create unique index if not exists pointers_file on pointers (instance, file_id) where file_id is not null`,
  `create index if not exists pointers_doc on pointers (doc_id)`,
  `create table if not exists group_members (
     org_id text not null,
     group_id text not null,
     email text not null,
     sub text,
     instance text,
     primary key (group_id, email)
   )`,
  `create table if not exists groups (
     group_id text primary key,
     org_id text not null,
     name text not null default ''
   )`,
  `create table if not exists grants (
     grant_id text primary key,
     doc_id text not null,
     source_kind text not null,
     source_id text not null,
     role text not null
   )`,
  `create table if not exists shared_drive_members (
     sharing_id text not null,
     instance text not null,
     read_only boolean not null default false,
     status text not null default '',
     primary key (sharing_id, instance)
   )`,
  `create table if not exists shared_drives (
     sharing_id text primary key,
     owner_instance text not null,
     root_ids text[] not null default '{}',
     name text not null default ''
   )`,
  `alter table shared_drives add column if not exists name text not null default ''`,
  `alter table pointers add column if not exists last_command text`
]

export const connect = (url: string): Sql => postgres(url, { max: 5, onnotice: () => {} })

export const migrate = async (sql: Sql): Promise<void> => {
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(7340321)`
    for (const statement of SCHEMA) await tx.unsafe(statement)
  })
}

/** For the tests: an empty database. */
export const truncateAll = async (sql: Sql): Promise<void> => {
  await sql.unsafe(
    'truncate inbox, users, documents, pointers, group_members, groups, grants, shared_drive_members, shared_drives'
  )
}
