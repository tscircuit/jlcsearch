import { expect, test } from "bun:test"
import { resistorTableSpec } from "lib/db/derivedtables/resistor"

test("resistor max_overload_voltage reads Voltage-Supply(Max)", () => {
  const [onlySupplyMax, dashOverload] = resistorTableSpec.mapToTable([
    // C173697 lists its 50V rating only as "Voltage-Supply(Max)"
    {
      lcsc: 173697,
      mfr: "RCT021KFLF",
      description:
        "-55℃~+155℃ 1kΩ 50V 62.5mW Thick Film Resistor ±1% ±200ppm/℃ 0402 Chip Resistor - Surface Mount ROHS",
      stock: 0,
      basic: 0,
      preferred: 0,
      price: "[]",
      package: "0402",
      extra: JSON.stringify({
        attributes: {
          "Operating Temperature": "-55℃~+155℃",
          "Power(Watts)": "62.5mW",
          Resistance: "1kΩ",
          "Temperature Coefficient": "±200ppm/℃",
          Tolerance: "±1%",
          Type: "Thick Film Resistor",
          "Voltage-Supply(Max)": "50V",
        },
      }),
    },
    // C427210 lists "Overload Voltage (Max)" as "-" and the rating as "Voltage-Supply(Max)"
    {
      lcsc: 427210,
      mfr: "ERJPA2J102X",
      description:
        "-55℃~+155℃ 1kΩ 200mW 50V Thick Film Resistor ±200ppm/℃ ±5% 0402 Chip Resistor - Surface Mount ROHS",
      stock: 0,
      basic: 0,
      preferred: 0,
      price: "[]",
      package: "0402",
      extra: JSON.stringify({
        attributes: {
          "Operating Temperature": "-55℃~+155℃",
          "Power(Watts)": "200mW",
          Resistance: "1kΩ",
          "Temperature Coefficient": "±200ppm/℃",
          Tolerance: "±5%",
          Type: "Thick Film Resistors",
          "Voltage-Supply(Max)": "50V",
          "Operating Temperature Range": "-55℃~+155℃",
          "Overload Voltage (Max)": "-",
        },
      }),
    },
  ] as any)

  expect(onlySupplyMax?.max_overload_voltage).toBe(50)
  expect(dashOverload?.max_overload_voltage).toBe(50)
})
