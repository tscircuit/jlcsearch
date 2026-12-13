-- Populate single-polarity BJT transistor_type ('npn' | 'pnp') and MOSFET
-- channel_type ('n' | 'p') from catalog attributes and descriptions.
-- Complementary pairs (e.g. NPN+PNP, N-Channel + P-Channel), conflicting
-- upstream fields, and non-transistor rows remain NULL.

ALTER TABLE bjt_transistor ADD COLUMN transistor_type TEXT;

UPDATE bjt_transistor
SET transistor_type = (
  SELECT CASE
    WHEN has_npn = 1 AND has_pnp = 0 THEN 'npn'
    WHEN has_pnp = 1 AND has_npn = 0 THEN 'pnp'
    ELSE NULL
  END
  FROM (
    SELECT
      (normalized_text GLOB '*[^a-z]npn[^a-z]*') AS has_npn,
      (normalized_text GLOB '*[^a-z]pnp[^a-z]*') AS has_pnp
    FROM (
      SELECT ' ' || replace(
        replace(
          replace(
            replace(
              replace(
                lower(
                  coalesce(CASE WHEN json_valid(attributes) AND json_type(attributes, '$."Transistor Type"') = 'text' THEN json_extract(attributes, '$."Transistor Type"') END, '') || ' ' ||
                  coalesce(CASE WHEN json_valid(attributes) AND json_type(attributes, '$.type') = 'text' THEN json_extract(attributes, '$.type') END, '') || ' ' ||
                  coalesce(CASE WHEN json_valid(attributes) AND json_type(attributes, '$."Type"') = 'text' THEN json_extract(attributes, '$."Type"') END, '') || ' ' ||
                  coalesce(CASE WHEN json_valid(attributes) AND json_type(attributes, '$.Number') = 'text' THEN json_extract(attributes, '$.Number') END, '') || ' ' ||
                  coalesce(description, '')
                ),
                char(9), ' '
              ),
              char(10), ' '
            ),
            char(13), ' '
          ),
          'pcsnpn', 'pcs npn'
        ),
        'pcspnp', 'pcs pnp'
      ) || ' ' AS normalized_text
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_bjt_transistor_type_stock
  ON bjt_transistor (transistor_type, stock);

CREATE INDEX IF NOT EXISTS idx_bjt_transistor_package_type_stock
  ON bjt_transistor (package, transistor_type, stock);

ALTER TABLE mosfet ADD COLUMN channel_type TEXT;

UPDATE mosfet
SET channel_type = (
  SELECT CASE
    WHEN has_n = 1 AND has_p = 0 THEN 'n'
    WHEN has_p = 1 AND has_n = 0 THEN 'p'
    ELSE NULL
  END
  FROM (
    SELECT
      (
        normalized_text GLOB '*[^a-z]n-channel[^a-z]*'
        OR normalized_text GLOB '*[^a-z]n-channels[^a-z]*'
        OR normalized_text GLOB '*[^a-z]n channel[^a-z]*'
        OR normalized_text GLOB '*[^a-z]n channels[^a-z]*'
        OR normalized_text GLOB '*[^a-z]nchannel[^a-z]*'
        OR normalized_text GLOB '*[^a-z]nchannels[^a-z]*'
        OR normalized_text GLOB '*[^a-z]n-ch[^a-z]*'
      ) AS has_n,
      (
        normalized_text GLOB '*[^a-z]p-channel[^a-z]*'
        OR normalized_text GLOB '*[^a-z]p-channels[^a-z]*'
        OR normalized_text GLOB '*[^a-z]p channel[^a-z]*'
        OR normalized_text GLOB '*[^a-z]p channels[^a-z]*'
        OR normalized_text GLOB '*[^a-z]pchannel[^a-z]*'
        OR normalized_text GLOB '*[^a-z]pchannels[^a-z]*'
        OR normalized_text GLOB '*[^a-z]p-ch[^a-z]*'
      ) AS has_p
    FROM (
      SELECT ' ' || replace(
        replace(
          replace(
            replace(
              replace(
                lower(
                  coalesce(CASE WHEN json_valid(attributes) AND json_type(attributes, '$."Type"') = 'text' THEN json_extract(attributes, '$."Type"') END, '') || ' ' ||
                  coalesce(CASE WHEN json_valid(attributes) AND json_type(attributes, '$."FET Type"') = 'text' THEN json_extract(attributes, '$."FET Type"') END, '') || ' ' ||
                  coalesce(CASE WHEN json_valid(attributes) AND json_type(attributes, '$.type') = 'text' THEN json_extract(attributes, '$.type') END, '') || ' ' ||
                  coalesce(CASE WHEN json_valid(attributes) AND json_type(attributes, '$.Number') = 'text' THEN json_extract(attributes, '$.Number') END, '') || ' ' ||
                  coalesce(description, '')
                ),
                char(9), ' '
              ),
              char(10), ' '
            ),
            char(13), ' '
          ),
          'pcsn', 'pcs n'
        ),
        'pcsp', 'pcs p'
      ) || ' ' AS normalized_text
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_mosfet_channel_type_stock
  ON mosfet (channel_type, stock);

CREATE INDEX IF NOT EXISTS idx_mosfet_package_channel_type_stock
  ON mosfet (package, channel_type, stock);
