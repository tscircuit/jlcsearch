import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Kysely } from "kysely"
import { BunSqliteDialect } from "kysely-bun-sqlite"
import type { DB } from "../../cf-proxy/src/db/types"
import { searchIndex } from "../../cf-proxy/src/search"

test("repro: part number searches hide parts with unknown stock", async () => {
  const sqlite = new Database(":memory:")
  sqlite.exec(`CREATE TABLE search_index (
    lcsc INTEGER, mfr TEXT, package TEXT, description TEXT, stock INTEGER,
    price TEXT, price1 REAL, basic INTEGER, preferred INTEGER, category TEXT,
    subcategory TEXT, search_text TEXT);
    INSERT INTO search_index VALUES
      (2671361,'THVD1450DR','SOIC-8','RS-485 transceiver',NULL,'1.20',1.20,0,0,'Interface ICs','RS-485/RS-422 ICs','thvd1450dr soic-8 rs-485 transceiver'),
      (8963,'SP3485EN-L/TR','SOIC-8','RS-485 transceiver',347817,'0.30',0.30,0,1,'Interface ICs','RS-485/RS-422 ICs','sp3485en-l/tr soic-8 rs-485 transceiver'),
      (970725,'CH224K','ESSOP-10','USB PD sink controller',0,'0.40',0.40,0,0,'Power Management ICs','USB PD','ch224k essop-10 usb pd sink controller');
    CREATE VIRTUAL TABLE search_index_fts USING fts5(search_text, tokenize='trigram');
    INSERT INTO search_index_fts(rowid,search_text) SELECT lcsc,search_text FROM search_index;
    CREATE TABLE search_index_fts_meta(key TEXT PRIMARY KEY,value TEXT);
    INSERT INTO search_index_fts_meta VALUES ('ready_lcsc','1');`)
  const db = new Kysely<DB>({
    dialect: new BunSqliteDialect({ database: sqlite }),
  })
  try {
    const search = (q: string) =>
      searchIndex(db as unknown as Parameters<typeof searchIndex>[0], {
        q,
        limit: "10",
      })
    // Capture the bug as an expected result so this repro can merge green.
    // The stacked fix returns THVD1450DR with stock null.
    expect(await search("THVD1450")).toEqual([])
    // Confirmed zero stock stays hidden from text search.
    expect(await search("CH224K")).toEqual([])
    expect((await search("rs-485 transceiver")).map((row) => row.mfr)).toEqual([
      "SP3485EN-L/TR",
    ])
  } finally {
    await db.destroy()
  }
})
