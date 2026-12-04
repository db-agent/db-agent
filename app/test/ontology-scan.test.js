import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanMetadata, readMetadata, renderScanMarkdown } from "../ontology/scan.js";
import { validateKnowledge } from "../ontology/knowledgeFile.js";
import { SQLiteEngine } from "../sqlEngines/sqlite.js";

const col = (name, extra = {}) => ({ name, type: "text", comment: null, primaryKey: false, ...extra });
const meta = {
  tables: {
    "sales.orders": {
      comment: "One row per order.", foreignKeys: [{ column: "customerid", refTable: "sales.customer", refColumn: "customerid" }],
      columns: [col("orderid", { primaryKey: true, comment: "Order id." }), col("customerid", { comment: "Buyer." }), col("status", { comment: null }), col("onlineorderflag")],
    },
    "sales.customer": { comment: null, foreignKeys: [], columns: [col("customerid", { primaryKey: true }), col("email"), col("col1")] },
    "person.address": { comment: null, foreignKeys: [], columns: [col("addressid"), col("city")] },
  },
};

test("scores tables and the overall score, worst first", () => {
  const scan = scanMetadata(meta);
  assert.equal(scan.summary.tables, 3);
  assert.equal(scan.tables[0].score <= scan.tables[2].score, true);
  assert.ok(scan.summary.overall > 0 && scan.summary.overall < 100);
  const orders = scan.tables.find((t) => t.name === "sales.orders");
  const address = scan.tables.find((t) => t.name === "person.address");
  assert.ok(orders.score > address.score, "documented table with a key scores higher");
  assert.ok(address.issues.includes("no primary key declared"));
});

test("flags code columns and sensitive columns for a person to answer", () => {
  const scan = scanMetadata(meta);
  const asks = scan.todo.map((x) => `${x.kind}:${x.table}.${x.column}`);
  assert.ok(asks.includes("code-meaning:orders.status"));
  assert.ok(asks.includes("code-meaning:orders.onlineorderflag"));
  assert.ok(asks.includes("sensitive:customer.email"));
  assert.ok(!asks.includes("code-meaning:orders.orderid"));
});

test("draft knowledge carries comments and where keys point", () => {
  const { draft } = scanMetadata(meta);
  assert.equal(draft.descriptions.orders, "One row per order.");
  assert.equal(draft.descriptions["orders.customerid"], "Buyer. Joins to sales.customer.customerid.");
  assert.equal(draft.descriptions["orders.status"], undefined, "nothing invented for undocumented columns");
  assert.deepEqual(draft.examples, []);
});

test("same table name in two schemas keeps the schema prefix", () => {
  const m = { tables: { "a.item": { comment: "A items", foreignKeys: [], columns: [col("id", { primaryKey: true })] }, "b.item": { comment: "B items", foreignKeys: [], columns: [col("id", { primaryKey: true })] } } };
  const { draft } = scanMetadata(m);
  assert.deepEqual(Object.keys(draft.descriptions).sort(), ["a.item", "b.item"]);
});

test("reads real SQLite metadata without touching rows", async (t) => {
  const engine = new SQLiteEngine({ dbPath: ":memory:" });
  t.after(() => engine.db.close());
  engine.db.exec("CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT); CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id), status TEXT); INSERT INTO customers VALUES (1, 'a@b.c'); INSERT INTO orders VALUES (1, 1, 'x');");
  // Record both SQLite entry points after the fixture's CREATE and INSERT statements.
  const prepare = t.mock.method(engine.db, "prepare");
  const exec = t.mock.method(engine.db, "exec");
  const m = await readMetadata(engine);
  const queries = [...prepare.mock.calls, ...exec.mock.calls].map((call) => call.arguments[0].trim());
  assert.ok(queries.length > 0);
  const catalogQuery = "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name";
  for (const sql of queries) {
    if (sql.replace(/\s+/g, " ") === catalogQuery) continue;
    assert.match(sql, /^PRAGMA (?:table_info|foreign_key_list)\("(?:customers|orders)"\)$/i);
  }
  assert.equal(m.tables.orders.foreignKeys[0].refTable, "customers");
  assert.equal(m.tables.orders.columns.find((c) => c.name === "id").primaryKey, true);
  const scan = scanMetadata(m);
  assert.ok(scan.todo.some((x) => x.column === "status"));
  assert.match(renderScanMarkdown(scan), /No table rows were read/);
});

test("the bundled SQLite demo scores 55 and produces a valid knowledge draft", async (t) => {
  // SQLiteEngine opens files writable. Exercise its normal entry point on a private copy.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "db-agent-scan-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "demo.db");
  fs.copyFileSync(new URL("../data/demo.db", import.meta.url), dbPath);
  const engine = new SQLiteEngine({ dbPath });
  let scan;
  try {
    scan = scanMetadata(await readMetadata(engine));
  } finally {
    engine.db.close();
  }

  assert.equal(scan.summary.overall, 55);
  assert.deepEqual(Object.fromEntries(scan.tables.map((table) => [table.name, table.score])), {
    customers: 55, orders: 55, products: 55,
  });
  const checked = validateKnowledge(scan.draft);
  assert.ok(checked.ok, checked.error);
  assert.deepEqual(scan.draft, {
    descriptions: {
      "orders.customer_id": "Joins to customers.id.",
      "orders.product_id": "Joins to products.id.",
    },
    expressions: {}, examples: [], instructions: [],
  });
});
