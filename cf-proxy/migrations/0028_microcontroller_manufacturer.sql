ALTER TABLE microcontroller ADD COLUMN manufacturer TEXT;

UPDATE microcontroller
SET manufacturer = (
  SELECT NULLIF(TRIM(json_extract(extra, '$.manufacturer.name')), '')
  FROM component_catalog
  WHERE lcsc = microcontroller.lcsc AND json_valid(extra)
);

CREATE INDEX idx_microcontroller_manufacturer_stock
  ON microcontroller (manufacturer, stock);
