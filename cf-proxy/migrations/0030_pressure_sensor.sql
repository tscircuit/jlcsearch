-- Read the existing catalog so stock changes and unknown quantities propagate
-- without a second inventory table or a category-specific refresh job.
CREATE VIEW IF NOT EXISTS pressure_sensor AS
WITH parts AS (
  SELECT lcsc, mfr, package, description, stock, price, basic, preferred,
    CASE WHEN json_type(CASE WHEN json_valid(extra) THEN extra END, '$.attributes') = 'object'
      THEN json_extract(extra, '$.attributes')
      ELSE '{}'
    END AS attributes
  FROM component_catalog
  WHERE category = 'Sensors'
    AND (
      subcategory IN ('Pressure Sensors', 'Pressure Sensor',
                      'Differential Pressure Sensor', 'Differential Pressure Sensors',
                      'Pressure Sensors, Transducers')
      -- Some parts such as SPL06-001 and BMP280 are filed under Force or Gas.
      OR description LIKE '%Pressure Sensors ROHS'
      OR description LIKE '%Pressure Sensor ROHS'
    )
)
SELECT
  lcsc, mfr, package, stock, stock > 0 AS in_stock,
  CASE
    WHEN json_valid(price) THEN CAST(json_extract(price, '$[0].price') AS REAL)
    WHEN price GLOB '[0-9]*:[0-9]*' THEN CAST(substr(price, instr(price, ':') + 1) AS REAL)
  END AS price1,
  COALESCE(
    NULLIF(NULLIF(trim(json_extract(attributes, '$."Pressure range"')), ''), '-'),
    NULLIF(NULLIF(trim(json_extract(attributes, '$."Pressure Range"')), ''), '-')
  ) AS pressure_range,
  NULLIF(NULLIF(trim(json_extract(attributes, '$."Absolute Accuracy"')), ''), '-') AS absolute_accuracy,
  NULLIF(NULLIF(trim(json_extract(attributes, '$."Operating Temperature"')), ''), '-') AS operating_temperature,
  COALESCE(
    NULLIF(NULLIF(trim(json_extract(attributes, '$."Interface"')), ''), '-'),
    NULLIF(NULLIF(trim(json_extract(attributes, '$."Interface Type"')), ''), '-'),
    NULLIF(NULLIF(trim(json_extract(attributes, '$."The interface type"')), ''), '-')
  ) AS interface,
  COALESCE(
    NULLIF(NULLIF(trim(json_extract(attributes, '$."Voltage - Supply"')), ''), '-'),
    NULLIF(NULLIF(trim(json_extract(attributes, '$."Supply Voltage"')), ''), '-'),
    NULLIF(NULLIF(trim(json_extract(attributes, '$."The Power Supply Voltage"')), ''), '-')
  ) AS supply_voltage,
  basic AS is_basic, preferred AS is_preferred, description, attributes
FROM parts;
