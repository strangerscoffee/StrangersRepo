import type { Env } from "../http";
import type { Row } from "../wholesaleStore";

export const CATALOGUE_READ_LIMIT = 1000;
const refs = "wholesale_catalogue_photo_refs";
const countKey = "wholesaleCatalogueCount";
const count = `SELECT COUNT(*) FROM (SELECT 1 FROM wholesale_preview WHERE kind = 'catalogue' LIMIT ${CATALOGUE_READ_LIMIT + 1})`;

function indexReferences(rows: string) {
  return `INSERT OR IGNORE INTO ${refs} (ref, catalogue_id)
    SELECT 'product:' || json_extract(data, '$.product.id'), id FROM (${rows})
      WHERE json_type(data, '$.product.id') = 'text' AND json_extract(data, '$.product.id') <> id
    UNION ALL
    SELECT 'source:' || json_extract(data, '$.product.image'), id FROM (${rows})
      WHERE json_type(data, '$.product.image') = 'text'
        AND COALESCE(json_type(data, '$.images'), 'null') = 'null'
    UNION ALL
    SELECT image.value, row.id FROM (${rows}) row, json_each(row.data, '$.images') image
      WHERE json_type(row.data, '$.images') = 'array' AND image.type = 'text' AND substr(image.value, 1, 7) = 'source:'`;
}

// Keep imported references in step with the catalogue even if an older Worker or a restore writes the rows.
export async function migrateCataloguePhotoLookup(env: Env) {
  const recount = `UPDATE meta SET v = (${count}) WHERE k = '${countKey}'`;
  const forget = `DELETE FROM ${refs} WHERE catalogue_id = OLD.id AND OLD.kind = 'catalogue';`;
  const remember = indexReferences("SELECT NEW.id AS id, CASE WHEN json_valid(NEW.data) THEN NEW.data END AS data WHERE NEW.kind = 'catalogue'");
  await env.DB.batch([
    `CREATE TABLE IF NOT EXISTS ${refs} (ref TEXT NOT NULL, catalogue_id TEXT NOT NULL, PRIMARY KEY (ref, catalogue_id))`,
    `CREATE INDEX IF NOT EXISTS ${refs}_by_id ON ${refs} (catalogue_id)`,
    `DELETE FROM ${refs}`,
    indexReferences("SELECT id, CASE WHEN json_valid(data) THEN data END AS data FROM wholesale_preview WHERE kind = 'catalogue'"),
    `INSERT INTO meta (k, v) VALUES ('${countKey}', (${count})) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
    `CREATE TRIGGER IF NOT EXISTS ${refs}_insert AFTER INSERT ON wholesale_preview
      WHEN NEW.kind = 'catalogue' BEGIN DELETE FROM ${refs} WHERE catalogue_id = NEW.id; ${remember}; ${recount}; END`,
    `CREATE TRIGGER IF NOT EXISTS ${refs}_update AFTER UPDATE OF kind, id, data ON wholesale_preview
      WHEN OLD.kind = 'catalogue' OR NEW.kind = 'catalogue'
      BEGIN ${forget} ${remember}; ${recount} AND OLD.kind <> NEW.kind; END`,
    `CREATE TRIGGER IF NOT EXISTS ${refs}_delete AFTER DELETE ON wholesale_preview
      WHEN OLD.kind = 'catalogue' BEGIN ${forget} ${recount}; END`,
  ].map(sql => env.DB.prepare(sql)));
}

/** Null delegates legacy aliases and unusually large imports to the existing catalogue ordering and limit. */
export async function cataloguePhotoRows(env: Env, ref: string, ids: string[]): Promise<Row[] | null> {
  const keys = JSON.stringify(ids);
  const { results } = await env.DB.prepare(`SELECT id, data, version, updated_at FROM wholesale_preview
    WHERE kind = 'catalogue' AND id IN (SELECT value FROM json_each(?))
    UNION ALL SELECT NULL, NULL, NULL, NULL
    WHERE COALESCE((SELECT v FROM meta WHERE k = '${countKey}'), ${CATALOGUE_READ_LIMIT + 1}) > ${CATALOGUE_READ_LIMIT}
      OR EXISTS (SELECT 1 FROM ${refs} WHERE ref = ? AND catalogue_id NOT IN (SELECT value FROM json_each(?)))`)
    .bind(keys, ref, keys).all<Row | { id: null }>();
  return results.every((row): row is Row => row.id !== null) ? results : null;
}
