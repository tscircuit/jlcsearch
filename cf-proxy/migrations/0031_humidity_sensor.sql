-- Read the existing catalog so stock changes and unknown quantities propagate
-- without a second inventory table or a category-specific refresh job.
CREATE VIEW IF NOT EXISTS humidity_sensor AS
WITH parts AS (
  SELECT lcsc, mfr, package, description, stock, price, basic, preferred,
    CASE WHEN json_type(CASE WHEN json_valid(extra) THEN extra END, '$.attributes') = 'object'
      THEN json_extract(extra, '$.attributes')
      ELSE '{}'
    END AS attributes
  FROM component_catalog
  WHERE category = 'Sensors'
    AND subcategory IN (
      'Humidity, Moisture Sensors', 'Humidity Sensors',
      'Humidity Sensors/Temperature and Humidity Sensors',
      'Temperature and Humidity Sensor', 'Temperature And Humidity Sensor',
      'Temperature and Humidity Sensors', 'Temperature And Humidity Sensors'
    )
    -- Older combined categories also contain temperature-only parts like STTS75M2F.
    AND COALESCE(description, '') NOT LIKE '% Temperature Sensors ROHS'
)
SELECT
  lcsc, mfr, package, stock, stock > 0 AS in_stock,
  CASE
    WHEN json_valid(price) THEN CAST(json_extract(price, '$[0].price') AS REAL)
    WHEN price GLOB '[0-9]*:[0-9]*' THEN CAST(substr(price, instr(price, ':') + 1) AS REAL)
  END AS price1,
  COALESCE(
    NULLIF(NULLIF(trim(json_extract(attributes, '$."Humidity"')), ''), '-'),
    NULLIF(NULLIF(trim(json_extract(attributes, '$."Humidity Range"')), ''), '-')
  ) AS humidity_range,
  COALESCE(
    NULLIF(NULLIF(trim(json_extract(attributes, '$."Humidity Tolerance"')), ''), '-'),
    NULLIF(NULLIF(trim(json_extract(attributes, '$."Humidity Accuracy"')), ''), '-')
  ) AS humidity_tolerance,
  COALESCE(
    NULLIF(NULLIF(trim(json_extract(attributes, '$."Temperature Range"')), ''), '-'),
    NULLIF(NULLIF(trim(json_extract(attributes, '$."Temperature"')), ''), '-')
  ) AS temperature_range,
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
