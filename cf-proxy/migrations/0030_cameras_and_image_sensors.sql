CREATE TABLE IF NOT EXISTS camera (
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

CREATE INDEX IF NOT EXISTS idx_camera_stock ON camera (stock);
CREATE INDEX IF NOT EXISTS idx_camera_package_stock ON camera (package, stock);
CREATE INDEX IF NOT EXISTS idx_camera_type_stock ON camera (sensor_type, stock);
CREATE INDEX IF NOT EXISTS idx_camera_resolution_stock ON camera (resolution, stock);

CREATE TABLE IF NOT EXISTS image_sensor (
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

CREATE INDEX IF NOT EXISTS idx_image_sensor_stock ON image_sensor (stock);
CREATE INDEX IF NOT EXISTS idx_image_sensor_package_stock ON image_sensor (package, stock);
CREATE INDEX IF NOT EXISTS idx_image_sensor_type_stock ON image_sensor (sensor_type, stock);
CREATE INDEX IF NOT EXISTS idx_image_sensor_resolution_stock ON image_sensor (resolution, stock);
