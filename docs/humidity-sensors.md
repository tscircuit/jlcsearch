# Humidity Sensors

The [Humidity Sensors page](https://jlcsearch.tscircuit.com/humidity_sensors/list)
and [JSON endpoint](https://jlcsearch.tscircuit.com/humidity_sensors/list.json?humidity_tolerance=%C2%B12%25RH&stock_min=301)
share the same filters. Use `stock_min=301` for more than 300 units. The
unfiltered list includes sold-out parts and parts with unknown quantities.
Choosing **No** for **In Stock** returns only known zero quantities.

Range, humidity tolerance and interface filters match the supplier's text
exactly. For example, choose `±2%RH` in the form or use
`humidity_tolerance=%C2%B12%25RH` in a URL. A blank specification is unknown.

## Coverage

The archive includes humidity, moisture and combined temperature and humidity
categories. A derived sync for `humidity_sensor` also imports the complete
**Temperature and Humidity Sensor** category from JLCPCB. A live listing
updates its stock and first-tier price by LCSC number. Archive-only listings
remain in the table.

The combined category contains some thermometers. We exclude listings explicitly
described as temperature sensors and the documented temperature-only devices
[FT18B20](https://www.nyfea.com/products/temperature-humidity-sensor/ft18b20/),
[STTS22HTR](https://www.st.com/resource/en/datasheet/stts22h.pdf),
[STTS751-1DP3F](https://www.st.com/en/mems-and-sensors/stts751.html) and
[STTS75M2F](https://www.st.com/en/mems-and-sensors/stts75.html).

## Sources for missing specifications

Catalog attributes take precedence. These digital Sensirion models measure
0–100% relative humidity over I²C. Where the supplier omits tolerance, the
filter uses the manufacturer's typical accuracy. Check the data sheet for
accuracy limits at different temperatures and humidity levels.

| Model | Typical relative humidity accuracy |
| --- | --- |
| [SHT21 and SHT21-TR](https://sensirion.com/products/catalog/SHT21) | ±2% RH |
| [SHT31-DIS](https://sensirion.com/products/catalog/SHT31-DIS-F) | ±2% RH |
| [SHT35-DIS](https://sensirion.com/products/catalog/SHT35-DIS-F) | ±1.5% RH |

The [SHT3x-DIS data sheet](https://admin.sensirion.com/media/documents/213E6A3B/63A5A569/Datasheet_SHT3x_DIS.pdf#page=2)
describes the digital variants. These defaults do not apply to analog models.
