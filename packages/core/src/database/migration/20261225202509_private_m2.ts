import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261225202509_private_m2",
  statements: [
    `
        CREATE TABLE \`private_session_blob\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`seq\` integer NOT NULL,
          \`metadata\` text NOT NULL,
          \`content\` text NOT NULL,
          CONSTRAINT \`fk_private_session_blob_session_id_private_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`private_session\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `
        CREATE TABLE \`private_session_recovery\` (
          \`session_id\` text PRIMARY KEY,
          \`key_slot\` text NOT NULL,
          CONSTRAINT \`fk_private_session_recovery_session_id_private_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`private_session\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `CREATE UNIQUE INDEX \`private_session_blob_session_seq_idx\` ON \`private_session_blob\` (\`session_id\`,\`seq\`);`,
  ],
}

export default migration
