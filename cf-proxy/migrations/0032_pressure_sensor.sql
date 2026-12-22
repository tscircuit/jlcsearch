CREATE TABLE IF NOT EXISTS pressure_sensor (
  lcsc INTEGER PRIMARY KEY,
  mfr TEXT,
  description TEXT,
  stock INTEGER,
  price1 REAL,
  in_stock BOOLEAN,
  package TEXT,
  pressure_range TEXT,
  absolute_accuracy TEXT,
  operating_temperature TEXT,
  interface TEXT,
  supply_voltage TEXT,
  is_basic BOOLEAN,
  is_preferred BOOLEAN,
  attributes TEXT
);

CREATE INDEX IF NOT EXISTS idx_pressure_sensor_stock ON pressure_sensor (stock);
CREATE INDEX IF NOT EXISTS idx_pressure_sensor_package_stock ON pressure_sensor (package, stock);
CREATE INDEX IF NOT EXISTS idx_pressure_sensor_pressure_range_stock ON pressure_sensor (pressure_range, stock);
CREATE INDEX IF NOT EXISTS idx_pressure_sensor_interface_stock ON pressure_sensor (interface, stock);
CREATE INDEX IF NOT EXISTS idx_pressure_sensor_absolute_accuracy_stock ON pressure_sensor (absolute_accuracy, stock);
