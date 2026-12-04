const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
require('dotenv').config();

function findSingleColumnIndex(indexes, columnName, unique) {
  const indexesByName = new Map();
  for (const index of indexes) {
    if (!indexesByName.has(index.Key_name)) indexesByName.set(index.Key_name, []);
    indexesByName.get(index.Key_name).push(index);
  }

  for (const [name, columns] of indexesByName) {
    if (columns.length === 1
      && columns[0].Column_name === columnName
      && Number(columns[0].Non_unique) === (unique ? 0 : 1)) {
      return name;
    }
  }
  return null;
}

function findLeadingColumnIndex(indexes, columnName, unique) {
  const index = indexes.find((row) => row.Column_name === columnName
    && Number(row.Seq_in_index) === 1
    && Number(row.Non_unique) === (unique ? 0 : 1));
  return index ? index.Key_name : null;
}

async function inspectSchema(connection) {
  const [itemTables] = await connection.query("SHOW TABLES LIKE 'request_items'");
  const [borrowingColumns] = await connection.query("SHOW COLUMNS FROM borrowings LIKE 'request_item_id'");
  const [indexes] = await connection.query('SHOW INDEX FROM borrowings');
  const [tableRows] = await connection.query('SHOW CREATE TABLE borrowings');
  const constraints = [...tableRows[0]['Create Table'].matchAll(
    /CONSTRAINT `([^`]+)` FOREIGN KEY \(`([^`]+)`\) REFERENCES `([^`]+)`/g
  )].map((match) => ({
    name: match[1],
    column: match[2],
    table: match[3]
  }));
  const requestItemColumn = borrowingColumns[0];

  return {
    hasRequestItems: itemTables.length > 0,
    hasRequestItemColumn: Boolean(requestItemColumn),
    requestItemColumnIsRequired: requestItemColumn?.Null === 'NO',
    requestItemIndex: findSingleColumnIndex(indexes, 'request_item_id', true),
    requestItemForeignKey: constraints.find(
      (constraint) => constraint.column === 'request_item_id' && constraint.table === 'request_items'
    ),
    requestIndex: findLeadingColumnIndex(indexes, 'request_id', false),
    uniqueRequestIndex: findSingleColumnIndex(indexes, 'request_id', true),
    requestForeignKey: constraints.find(
      (constraint) => constraint.column === 'request_id' && constraint.table === 'requests'
    )
  };
}

async function ensureRequestItems(connection) {
  const migrationPath = path.join(__dirname, 'migrations', '20261204_multi_equipment_requests.sql');
  const [createRequestItems, backfillRequestItems] = fs.readFileSync(migrationPath, 'utf8')
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);

  await connection.query(createRequestItems);
  await connection.query(backfillRequestItems);
}

async function resumeBorrowingMigration(connection) {
  let schema = await inspectSchema(connection);
  const escapeIdentifier = (identifier) => `\`${identifier.replace(/`/g, '``')}\``;

  if (schema.uniqueRequestIndex && schema.requestForeignKey) {
    await connection.query(
      `ALTER TABLE borrowings DROP FOREIGN KEY ${escapeIdentifier(schema.requestForeignKey.name)}`
    );
    schema = await inspectSchema(connection);
  }

  if (schema.uniqueRequestIndex) {
    if (schema.requestForeignKey) {
      await connection.query(
        `ALTER TABLE borrowings DROP FOREIGN KEY ${escapeIdentifier(schema.requestForeignKey.name)}`
      );
    }
    await connection.query(
      `ALTER TABLE borrowings DROP INDEX ${escapeIdentifier(schema.uniqueRequestIndex)}`
    );
    schema = await inspectSchema(connection);
  }

  if (!schema.hasRequestItemColumn) {
    await connection.query(
      'ALTER TABLE borrowings ADD COLUMN request_item_id INT NULL AFTER request_id'
    );
  }

  await connection.query(
    `UPDATE borrowings b
     JOIN request_items ri
       ON ri.request_id = b.request_id
      AND ri.equipment_id = b.equipment_id
     SET b.request_item_id = ri.id
     WHERE b.request_item_id IS NULL OR b.request_item_id <> ri.id`
  );

  schema = await inspectSchema(connection);
  if (!schema.requestItemColumnIsRequired) {
    await connection.query(
      'ALTER TABLE borrowings MODIFY COLUMN request_item_id INT NOT NULL'
    );
  }

  if (!schema.requestIndex) {
    await connection.query(
      'ALTER TABLE borrowings ADD INDEX idx_borrowings_request_id (request_id)'
    );
  }
  if (!schema.requestItemIndex) {
    await connection.query(
      'ALTER TABLE borrowings ADD UNIQUE INDEX uq_borrowings_request_item_id (request_item_id)'
    );
  }

  schema = await inspectSchema(connection);
  if (!schema.requestForeignKey) {
    await connection.query(
      `ALTER TABLE borrowings
       ADD CONSTRAINT fk_borrowings_request
       FOREIGN KEY (request_id) REFERENCES requests(id) ON DELETE CASCADE`
    );
  }
  if (!schema.requestItemForeignKey) {
    await connection.query(
      `ALTER TABLE borrowings
       ADD CONSTRAINT fk_borrowings_request_item
       FOREIGN KEY (request_item_id) REFERENCES request_items(id) ON DELETE CASCADE`
    );
  }
}

async function verifyData(connection) {
  const [[integrity]] = await connection.query(
    `SELECT
       (SELECT COUNT(*) FROM borrowings WHERE request_item_id IS NULL) AS unlinked_borrowings,
       (SELECT COUNT(*) FROM requests r
        WHERE NOT EXISTS (SELECT 1 FROM request_items ri WHERE ri.request_id = r.id)) AS requests_without_items`
  );

  if (Number(integrity.unlinked_borrowings) > 0 || Number(integrity.requests_without_items) > 0) {
    throw new Error('Multi-equipment migration integrity check failed.');
  }
}

async function runMigration() {
  const isProduction = process.env.NODE_ENV === 'production';
  const requiredVariables = ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'];
  const missingVariables = isProduction ? requiredVariables.filter((name) => !process.env[name]) : [];

  if (missingVariables.length) {
    throw new Error(`Missing production database environment variables: ${missingVariables.join(', ')}`);
  }
  if (isProduction && process.env.DB_USER.toLowerCase() === 'root') {
    throw new Error('Production database connections must use a non-root DB_USER.');
  }

  const connection = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: process.env.DB_PORT || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'cspc_ebs',
    connectTimeout: 15000,
    ssl: isProduction
      ? {
          rejectUnauthorized: false,
          ca: process.env.DB_SSL_CA || undefined
        }
      : undefined
  });

  try {
    const schema = await inspectSchema(connection);
    if (schema.hasRequestItems
      && schema.hasRequestItemColumn
      && schema.requestItemColumnIsRequired
      && schema.requestItemIndex
      && schema.requestItemForeignKey
      && !schema.uniqueRequestIndex) {
      await verifyData(connection);
      console.log('[DB migration] Multi-equipment schema is already up to date.');
      return;
    }

    await ensureRequestItems(connection);
    await resumeBorrowingMigration(connection);

    const migratedSchema = await inspectSchema(connection);
    if (!migratedSchema.hasRequestItems
      || !migratedSchema.hasRequestItemColumn
      || !migratedSchema.requestItemColumnIsRequired
      || !migratedSchema.requestItemIndex
      || !migratedSchema.requestItemForeignKey
      || migratedSchema.uniqueRequestIndex) {
      throw new Error('Multi-equipment migration did not produce the expected schema.');
    }

    await verifyData(connection);
    console.log('[DB migration] Multi-equipment schema migration completed successfully.');
  } finally {
    await connection.end();
  }
}

if (require.main === module) {
  runMigration().catch((error) => {
    console.error('[DB migration] Failed:', error.message);
    process.exitCode = 1;
  });
}

module.exports = runMigration;
