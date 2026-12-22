# Pressure Sensors

The [Pressure Sensors page](https://jlcsearch.tscircuit.com/pressure_sensors/list)
and [JSON endpoint](https://jlcsearch.tscircuit.com/pressure_sensors/list.json?pressure_range=30Kpa~1.25bar&stock_min=301)
share the same filters. Use `stock_min=301` for more than 300 units. The
unfiltered list includes sold-out parts and parts with unknown quantities.
Choosing **No** for **In Stock** returns only known zero quantities.

Range, absolute accuracy and interface filters match the supplier's text
exactly. Use the suggestions in the form to pick a value. For example,
`30Kpa~1.25bar` means 30 to 125 kPa. A blank specification is unknown.

## Coverage

The archive includes pressure transducers and differential pressure sensors.
Some older records, including SPL06-001 and BMP280, appear under Force or Gas
Sensors. We include them when the description explicitly identifies the part
as a pressure sensor.

A derived sync for `pressure_sensor` also imports the complete **Pressure Sensors**
and **Differential Pressure Sensor** categories from JLCPCB. A live listing
updates its stock and first-tier price by LCSC number. Archive-only listings
remain in the table.

## Sources for missing specifications

Catalog attributes take precedence. These manufacturer specifications fill
missing range and interface fields for matching models.

| Model | Pressure range | Digital interfaces |
| --- | --- | --- |
| [Bosch BMP280](https://www.bosch-sensortec.com/media/boschsensortec/downloads/datasheets/bst-bmp280-ds001.pdf#page=2) | 300–1100 hPa | I²C, SPI |
| [Bosch BMP388](https://www.bosch-sensortec.com/media/boschsensortec/downloads/product_flyer/bst-bmp388-fl000.pdf#page=1) | 300–1250 hPa | I²C, SPI |
| [ST ILPS28QSWTR](https://www.st.com/resource/en/datasheet/ilps28qsw.pdf) | 260–1260 or 260–4060 hPa | I²C, I3C |

For ILPS28QSWTR the filter uses the wider selectable range.

We exclude the NOVOSENSE [NSC9260X](https://www.novosns.com/files/2023NOVOSENSEProductSelectionGuide_202303.pdf#page=60),
[NSA9260X](https://www.novosns.com/datasheet/NSA9260X-QQNR/NSA9260X.pdf) and
[NSA2860X](https://www.novosns.com/Public/Uploads/uploadfile/files/20240115/NSA2860X_Datasheet_Rev1.4_EN-843.pdf).
These chips condition the output of an external sensor.
