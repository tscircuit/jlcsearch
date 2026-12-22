CREATE TABLE IF NOT EXISTS humidity_sensor (
  lcsc INTEGER PRIMARY KEY,
  mfr TEXT,
  description TEXT,
  stock INTEGER,
  price1 REAL,
  in_stock BOOLEAN,
  package TEXT,
  humidity_range TEXT,
  humidity_tolerance TEXT,
  temperature_range TEXT,
  interface TEXT,
  supply_voltage TEXT,
  is_basic BOOLEAN,
  is_preferred BOOLEAN,
  attributes TEXT
);

CREATE INDEX IF NOT EXISTS idx_humidity_sensor_stock ON humidity_sensor (stock);
CREATE INDEX IF NOT EXISTS idx_humidity_sensor_package_stock ON humidity_sensor (package, stock);
CREATE INDEX IF NOT EXISTS idx_humidity_sensor_humidity_range_stock ON humidity_sensor (humidity_range, stock);
CREATE INDEX IF NOT EXISTS idx_humidity_sensor_interface_stock ON humidity_sensor (interface, stock);
CREATE INDEX IF NOT EXISTS idx_humidity_sensor_humidity_tolerance_stock ON humidity_sensor (humidity_tolerance, stock);
