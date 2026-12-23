CREATE TABLE IF NOT EXISTS camera_sensor (
  lcsc INTEGER PRIMARY KEY,
  mfr TEXT,
  description TEXT,
  stock INTEGER,
  price1 REAL,
  in_stock BOOLEAN,
  package TEXT,
  sensor_type TEXT,
  array_type TEXT,
  resolution TEXT,
  shutter TEXT,
  is_basic BOOLEAN,
  is_preferred BOOLEAN,
  attributes TEXT
);

CREATE INDEX IF NOT EXISTS idx_camera_sensor_stock ON camera_sensor (stock);
CREATE INDEX IF NOT EXISTS idx_camera_sensor_package_stock ON camera_sensor (package, stock);
CREATE INDEX IF NOT EXISTS idx_camera_sensor_type_stock ON camera_sensor (sensor_type, stock);
CREATE INDEX IF NOT EXISTS idx_camera_sensor_resolution_stock ON camera_sensor (resolution, stock);
