import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261225193117_private_sessions",
  statements: [
    `
        CREATE TABLE \`private_session_message\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`seq\` integer NOT NULL,
          \`envelope\` text NOT NULL,
          CONSTRAINT \`fk_private_session_message_session_id_private_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`private_session\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `
        CREATE TABLE \`private_session\` (
          \`id\` text PRIMARY KEY,
          \`day\` text NOT NULL,
          \`key_slot\` text NOT NULL,
          \`metadata\` text NOT NULL
        );
      `,
    `CREATE UNIQUE INDEX \`private_session_message_session_seq_idx\` ON \`private_session_message\` (\`session_id\`,\`seq\`);`,
    `CREATE INDEX \`private_session_day_idx\` ON \`private_session\` (\`day\`);`,
  ],
}

export default migration
